import { findUngroundedNumbers } from "./grounding";
import { detectLanguage } from "./language";
import { openai } from "./openaiClient";
import { compactForModel } from "./compact";
import { buildSystemPrompt } from "./prompts";
import { Effort, planForQuestion } from "./routing";
import { contextFromRoute, describeContext, extractContext, pickFinalReport } from "./reportAssembly";
import { getActiveSkills, isToolAllowed } from "./skills";
import { AUTO_REPORT_KEY, HelpAssistantContext, HelpAssistantReply, HelpChatMessage, HelpReport, HelpSource, HelpThreadContext, HelpTool } from "./types";

const MODEL = "gpt-6-luna";
const REQUEST_TIMEOUT_MS = 90000;
/** O proxy da API corta em 120 s: o orçamento total de uma resposta fica abaixo disso. */
const TOTAL_BUDGET_MS = 105000;
/** Sem tempo para mais uma rodada de ferramentas + resposta: fecha com o que já tem. */
const MIN_ROUND_MS = 15000;
const MIN_CALL_MS = 8000;
const FALLBACK_CALL_MS = 40000;

/** Se o modelo recusar um nível de esforço (400), o processo passa a usar "low" e segue funcionando. */
let effortUnsupported = false;

async function callModel(params: { instructions: string; input: any[]; tools: any[]; effort: Effort; timeoutMs: number }): Promise<any> {
  const effort: Effort = effortUnsupported ? "low" : params.effort;
  try {
    return await withTimeout(
      openai!.responses.create({
        model: MODEL,
        instructions: params.instructions,
        input: params.input,
        reasoning: { effort },
        text: { verbosity: "low" },
        ...(params.tools.length ? { tools: params.tools } : {}),
      } as any),
      params.timeoutMs
    );
  } catch (error: any) {
    if (effort !== "low" && error?.status === 400) {
      effortUnsupported = true;
      console.warn(`[HelpAssistant] reasoning effort "${effort}" was rejected (400); using "low" from now on in this process`);
      return callModel({ ...params, effort: "low" });
    }
    throw error;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`help assistant timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function extractText(response: any): string {
  if (typeof response?.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }
  const output = Array.isArray(response?.output) ? response.output : [];
  return output
    .filter((item: any) => item?.type === "message")
    .flatMap((item: any) => (Array.isArray(item.content) ? item.content : []))
    .filter((part: any) => part?.type === "output_text" && typeof part.text === "string")
    .map((part: any) => part.text)
    .join("\n")
    .trim();
}

/** Grupo correto de cada item do menu lateral. */
const MENU_GROUP: Record<string, string> = {
  Dashboard: "Platform",
  Reports: "Platform",
  "Job Schedule": "Schedule",
  "Job Dispatch": "Schedule",
  Projects: "Workflow",
  Clients: "Workflow",
  Subcontractors: "Workflow",
  "Work Orders": "Workflow",
  Activities: "Workflow",
  Estimates: "Financials",
  "Bid Requests": "Financials",
  Contracts: "Financials",
  Invoice: "Financials",
  "Accounts Payable": "Financials",
  "Time Cards": "Financials",
  Catalog: "Management",
  Services: "Management",
  "User Management": "Management",
  Settings: "Management",
};
const MENU_ITEMS = Object.keys(MENU_GROUP)
  .sort((a, b) => b.length - a.length)
  .join("|");
const MENU_PATH = new RegExp(String.raw`\b(Platform|Schedule|Workflow|Financials|Management)(\s*>\s*\**)(` + MENU_ITEMS + String.raw`)\b`, "g");
// "Workflow > Financials > Estimates": dois grupos seguidos; fica só o último.
const STACKED_GROUPS = /\b(?:Platform|Schedule|Workflow|Financials|Management)\s*>\s*\**(?=(?:Platform|Schedule|Workflow|Financials|Management)\b)/g;
// "Settings > Settings": o item repetido no lugar do grupo.
const REPEATED_ITEM = /\*{0,2}Settings\*{0,2}\s*>\s*(\*{0,2})Settings\b/g;

/** O modelo às vezes troca o grupo do menu (ex.: "Workflow > Estimates"); corrige pelo mapa oficial. */
export function fixMenuPaths(text: string): string {
  return text
    .replace(STACKED_GROUPS, "")
    .replace(REPEATED_ITEM, "Management > $1Settings")
    .replace(MENU_PATH, (_match, _group: string, separator: string, item: string) => `${MENU_GROUP[item]}${separator}${item}`);
}

/**
 * Limpa marcas técnicas que às vezes escapam do modelo: links malformados
 * como [texto](/rota]), links com marcador (<projectId>), linhas "Rota: ..."
 * e rotas cruas entre parênteses fora de um link. Também remove qualquer linha
 * que indique o IA Assistant antigo (/ai-assistant), desativado do menu.
 */
export function sanitizeAnswer(text: string): string {
  return text
    .replace(/^.*\/ai-assistant.*(\r?\n|$)/gim, "")
    .replace(/\[([^\]]+)\]\((\/[^)\]\s]*)\]/g, "[$1]($2)")
    .replace(/\[([^\]]+)\]\(\/[^)\s]*<[^>]+>[^)\s]*\)/g, "$1")
    .replace(/^\s*Rota:.*$/gim, "")
    .replace(/\s*\[\/[^\]\s]*\](?!\()/g, "")
    .replace(/(^|[^\]])\s*\((\/[A-Za-z0-9\-/:<>]*)\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Pergunta usada na busca: a última do usuário, com a anterior para dar contexto a follow-ups curtos. */
function buildRetrievalQuery(history: HelpChatMessage[]): string {
  const userMessages = history.filter((message) => message.role === "user").map((message) => message.content);
  const last = userMessages[userMessages.length - 1] ?? "";
  const previous = userMessages[userMessages.length - 2];
  return previous && last.length < 80 ? `${previous}\n${last}` : last;
}

/** O usuário pediu relatório, tabela, lista, ranking, gráfico, comparação ou exportação? */
const REPORT_INTENT =
  /\b(relatorio|report|informe|tabela|tabla|table|grafico|grafica|chart|graph|lista|listar|list|ranking|top\s*\d+|pdf|excel|csv|planilha|spreadsheet|exportar|export|compar\w*|completo|full|todos|todas|all)\b/;

export function asksForReport(question: string): boolean {
  const normalized = question.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  return REPORT_INTENT.test(normalized);
}

function safeBuildReport(tool: HelpTool, args: Record<string, unknown>, output: unknown): HelpReport | null {
  if (!tool.buildReport) return null;
  try {
    const report = tool.buildReport(args, output);
    return report && (report.table?.rows?.length || report.chartData?.length || report.metrics?.length) ? report : null;
  } catch (error) {
    console.error(`[HelpAssistant] buildReport failed for ${tool.name}:`, error);
    return null;
  }
}

export class HelpAssistantService {
  isConfigured() {
    return Boolean(openai);
  }

  async reply(
    history: HelpChatMessage[],
    requestCtx: HelpAssistantContext,
    threadContext: HelpThreadContext | null = null
  ): Promise<HelpAssistantReply> {
    if (!openai) {
      throw new Error("OPENAI_KEY is not configured");
    }

    // O idioma da resposta segue a mensagem; o da interface é só o padrão.
    const lastQuestion = [...history].reverse().find((message) => message.role === "user")?.content ?? "";
    // Mensagem curta ("all", "sim") não revela o idioma: vale o da última mensagem em que ele ficou claro.
    const userMessages = history.filter((message) => message.role === "user").map((message) => message.content);
    const detected = [...userMessages].reverse().map((text) => detectLanguage(text)).find(Boolean);
    const ctx: HelpAssistantContext = { ...requestCtx, language: detected ?? requestCtx.language };

    const wantsReport = asksForReport(lastQuestion);
    const skills = getActiveSkills(ctx);
    const query = buildRetrievalQuery(history);

    const contexts = await Promise.all(
      skills.map((skill) =>
        skill.buildContext
          ? skill.buildContext(query, ctx).catch((error) => {
              console.error(`[HelpAssistant] skill ${skill.id} context failed:`, error);
              return null;
            })
          : null
      )
    );
    const dynamicContext = contexts.flatMap((context) => (context ? [context.text] : []));
    const sources: HelpSource[] = contexts.flatMap((context) => context?.sources ?? []);

    const tools: HelpTool[] = skills.flatMap((skill) => skill.tools ?? []).filter((tool) => isToolAllowed(tool, ctx));
    const toolsByName = new Map(tools.map((tool) => [tool.name, tool]));
    const toolDefs = tools.map((tool) => ({
      type: "function" as const,
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }));

    // Na tela de um projeto/subcontractor, esse é o foco padrão da conversa.
    const focus: HelpThreadContext = { ...(threadContext ?? {}), ...contextFromRoute(ctx.route) };
    const instructions = buildSystemPrompt(ctx, skills, dynamicContext, describeContext(Object.keys(focus).length ? focus : null));
    const input: any[] = history.map((message) => ({ role: message.role, content: message.content }));
    const toolsUsed: string[] = [];
    const toolOutputs: string[] = [];
    let customReport: HelpReport | null = null;
    const autoReports: HelpReport[] = [];
    let touched: HelpThreadContext = {};
    const plan = planForQuestion(userMessages);
    const startedAt = Date.now();
    const finish = (content: string): HelpAssistantReply => {
      const merged = { ...(threadContext ?? {}), ...touched };
      if (content && toolOutputs.length) {
        // Só mede: números da resposta que não aparecem nos dados das ferramentas (não altera a resposta).
        try {
          const ungrounded = findUngroundedNumbers(content, toolOutputs);
          if (ungrounded.money.length || ungrounded.percent.length) {
            console.warn("[HelpAssistant] answer cites numbers not found in tool data", { tools: toolsUsed, money: ungrounded.money.slice(0, 8), percent: ungrounded.percent.slice(0, 8) });
          }
        } catch (error) {
          console.error("[HelpAssistant] grounding check failed:", error);
        }
      }
      return {
        content,
        toolsUsed,
        sources,
        report: pickFinalReport({ custom: customReport, auto: autoReports, language: ctx.language }),
        context: Object.keys(merged).length ? merged : null,
      };
    };

    // Executa uma chamada de ferramenta (sem efeitos no estado compartilhado: o pós-processamento é feito em ordem).
    const runCall = async (call: any) => {
      const tool = toolsByName.get(call.name);
      try {
        const args = call.arguments ? JSON.parse(call.arguments) : {};
        const output = tool ? await tool.run(args, ctx) : { error: "unknown tool" };
        return { call, tool, args, output, failed: false };
      } catch (error) {
        console.error(`[HelpAssistant] tool ${call.name} failed:`, error);
        return { call, tool, args: {} as Record<string, unknown>, output: { error: "tool failed" } as unknown, failed: true };
      }
    };

    for (let round = 0; round <= plan.maxRounds; round += 1) {
      const remaining = TOTAL_BUDGET_MS - (Date.now() - startedAt);
      const isLastRound = round === plan.maxRounds || (round > 0 && remaining < MIN_ROUND_MS);
      const timeoutMs = Math.max(Math.min(REQUEST_TIMEOUT_MS, remaining), MIN_CALL_MS);
      const callTools = toolDefs.length && !isLastRound ? toolDefs : [];

      let response: any;
      try {
        response = await callModel({ instructions, input, tools: callTools, effort: plan.effort, timeoutMs });
      } catch (error) {
        const left = TOTAL_BUDGET_MS - (Date.now() - startedAt);
        if (round > 0 && toolsUsed.length && left > 10000) {
          // Estourou o tempo/erro no meio da investigação: responde com os dados já levantados, sem novas ferramentas.
          console.error("[HelpAssistant] round failed, answering with the data already gathered:", error);
          response = await callModel({ instructions, input, tools: [], effort: "low", timeoutMs: Math.min(FALLBACK_CALL_MS, left) });
        } else {
          throw error;
        }
      }

      const calls = (Array.isArray(response?.output) ? response.output : []).filter((item: any) => item?.type === "function_call");

      if (!calls.length) {
        return finish(sanitizeAnswer(fixMenuPaths(extractText(response))));
      }

      input.push(...response.output);
      // Chamadas pedidas na mesma rodada são independentes: rodam em paralelo; o resultado é tratado na ordem original.
      const results = await Promise.all(calls.map(runCall));
      for (const { call, tool, args, output: rawOutput, failed } of results) {
        let output: unknown = rawOutput;
        if (!failed) {
          try {
            if (tool) toolsUsed.push(tool.name);
            if (tool?.producesReport && (output as any)?.report) {
              customReport = (output as any).report as HelpReport;
              output = { ok: true, shownToUser: true };
            } else if (tool) {
              const embedded = (output as any)?.[AUTO_REPORT_KEY] as HelpReport | undefined;
              if (embedded) {
                autoReports.push(embedded);
                output = (output as any).output;
              } else {
                // Tabela/gráfico padrão só quando o usuário pediu; resposta simples não leva cartão de relatório.
                const auto = wantsReport ? safeBuildReport(tool, args, output) : null;
                if (auto) autoReports.push(auto);
              }
              touched = { ...touched, ...extractContext(args, output, tool.name) };
              output = compactForModel(output);
            }
          } catch (error) {
            console.error(`[HelpAssistant] tool ${call.name} failed:`, error);
            output = { error: "tool failed" };
          }
        }
        const serialized = JSON.stringify(output);
        toolOutputs.push(serialized);
        input.push({ type: "function_call_output", call_id: call.call_id, output: serialized });
      }
    }

    return finish("");
  }
}
