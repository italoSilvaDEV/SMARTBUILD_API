const mockCreate = jest.fn();
let mockTools: any[] = [];

jest.mock("../../src/helpAssistant/openaiClient", () => ({ openai: { responses: { create: (...a: unknown[]) => mockCreate(...a) } }, knowledgeBase: null }));
jest.mock("../../src/helpAssistant/skills", () => ({
  getActiveSkills: () => [{ id: "query-data", description: "t", instructions: "x", tools: mockTools }],
  isToolAllowed: () => true,
}));
jest.mock("../../src/controllers/aiAssistant/reportBuilder", () => ({ buildReportFromTool: () => null }));

import { AUTO_REPORT_KEY, HelpAssistantContext } from "../../src/helpAssistant/types";

const ctx: HelpAssistantContext = { userId: "u1", userName: "U", officeName: "Owner", companyId: "co1", companyName: "Co", permissions: ["Projects", "Invoice"], fullProjectAccess: true, visibleProjectIds: null, invoiceAccessAll: true, route: null, language: "en" };

/** Módulo novo por teste: a flag "effortUnsupported" vive no módulo. */
function loadService(): { reply: (h: any[], c: HelpAssistantContext, t?: any) => Promise<any> } {
  let svc: any;
  jest.isolateModules(() => {
    const { HelpAssistantService } = require("../../src/helpAssistant/HelpAssistantService");
    svc = new HelpAssistantService();
  });
  return svc;
}

const text = (t: string) => ({ output: [{ type: "message", content: [{ type: "output_text", text: t }] }], output_text: t });
const calls = (...items: { name: string; args?: any; id: string }[]) => ({ output: items.map((i) => ({ type: "function_call", name: i.name, arguments: JSON.stringify(i.args ?? {}), call_id: i.id })) });
const tool = (name: string, run: (args: any) => Promise<unknown> | unknown) => ({ name, description: name, readOnly: true as const, parameters: { type: "object", properties: {} }, run: async (args: any) => run(args) });
const user = (content: string) => [{ role: "user", content }];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  jest.restoreAllMocks();
  mockCreate.mockReset();
  mockTools = [];
});

describe("effort routing", () => {
  it.each([
    ["Como faço para criar um projeto?", "low"],
    ["liste os projetos com menor margem", "medium"],
    ["por que a margem do projeto 25 Main St está negativa?", "high"],
  ])("%s → %s", async (question, effort) => {
    mockCreate.mockResolvedValue(text("ok"));
    await loadService().reply(user(question), ctx);
    expect(mockCreate.mock.calls[0][0].reasoning).toEqual({ effort });
  });

  it("falls back to low when the model rejects the effort (400) and remembers it", async () => {
    mockCreate.mockRejectedValueOnce(Object.assign(new Error("bad effort"), { status: 400 })).mockResolvedValue(text("ok"));
    const svc = loadService();
    const reply = await svc.reply(user("por que a margem caiu nos projetos?"), ctx);
    expect(reply.content).toBe("ok");
    expect(mockCreate.mock.calls.map((c) => c[0].reasoning.effort)).toEqual(["high", "low"]);
    await svc.reply(user("por que a margem caiu nos projetos?"), ctx);
    expect(mockCreate.mock.calls[2][0].reasoning.effort).toBe("low"); // não tenta "high" de novo
  });
});

describe("tool execution", () => {
  it("runs the calls of one round in parallel, answers in the original order and keeps reports and context", async () => {
    const order: string[] = [];
    mockTools = [
      tool("slow", async () => { await sleep(120); order.push("slow"); return { value: "$1,000.00" }; }),
      tool("query_data", async () => { await sleep(10); order.push("query"); return { [AUTO_REPORT_KEY]: { title: "T", table: { columns: [], rows: [{ a: 1 }] } }, output: { matched: 3, total: "$2,500.00" } }; }),
    ];
    mockCreate.mockResolvedValueOnce(calls({ name: "slow", id: "c1" }, { name: "query_data", id: "c2", args: { entity: "project", filters: [{ field: "status", op: "eq", value: "Done" }], showTable: true } })).mockResolvedValueOnce(text("The total is $2,500.00 and $1,000.00."));
    const started = Date.now();
    const reply = await loadService().reply(user("liste os projetos"), ctx);
    expect(Date.now() - started).toBeLessThan(200); // ~120 ms em paralelo, não 130+ em série com folga
    expect(order).toEqual(["query", "slow"]); // terminou em ordem de conclusão...
    const second = mockCreate.mock.calls[1][0].input;
    const outputs = second.filter((i: any) => i.type === "function_call_output");
    expect(outputs.map((o: any) => o.call_id)).toEqual(["c1", "c2"]); // ...mas respondido na ordem pedida
    expect(JSON.parse(outputs[1].output)).toEqual({ matched: 3, total: "$2,500.00" }); // o modelo não vê o relatório embutido
    expect(reply.report?.title).toBe("T");
    expect(reply.toolsUsed).toEqual(["slow", "query_data"]);
    expect(reply.context?.lastQuery).toEqual({ tool: "query_data", entity: "project", spec: JSON.stringify({ filters: [{ field: "status", op: "eq", value: "Done" }] }) });
  });

  it("an unknown or failing tool does not break the answer", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockTools = [tool("boom", () => { throw new Error("db"); })];
    mockCreate.mockResolvedValueOnce(calls({ name: "boom", id: "c1" }, { name: "ghost", id: "c2" })).mockResolvedValueOnce(text("sorry"));
    const reply = await loadService().reply(user("quantas faturas?"), ctx);
    const outs = mockCreate.mock.calls[1][0].input.filter((i: any) => i.type === "function_call_output").map((o: any) => JSON.parse(o.output));
    expect(outs).toEqual([{ error: "tool failed" }, { error: "unknown tool" }]);
    expect(reply.content).toBe("sorry");
    expect(reply.toolsUsed).toEqual([]);
  });
});

describe("time budget and failures", () => {
  it("stops offering tools when there is no time for another round", async () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    mockTools = [tool("t", () => { now += 95_000; return { ok: true }; })]; // a ferramenta "gasta" 95 s
    mockCreate.mockResolvedValueOnce(calls({ name: "t", id: "c1" })).mockResolvedValueOnce(text("final"));
    const reply = await loadService().reply(user("liste os projetos"), ctx);
    expect(reply.content).toBe("final");
    expect(mockCreate.mock.calls[0][0].tools).toHaveLength(1);
    expect(mockCreate.mock.calls[1][0].tools).toBeUndefined(); // sobrou < 15 s: fecha com o que tem
  });

  it("answers with the data already gathered if a later round fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    mockTools = [tool("t", () => ({ ok: true }))];
    mockCreate.mockResolvedValueOnce(calls({ name: "t", id: "c1" })).mockRejectedValueOnce(new Error("help assistant timed out")).mockResolvedValueOnce(text("partial answer"));
    const reply = await loadService().reply(user("por que a margem caiu?"), ctx);
    expect(reply.content).toBe("partial answer");
    expect(mockCreate.mock.calls[2][0].tools).toBeUndefined();
    expect(mockCreate.mock.calls[2][0].reasoning.effort).toBe("low");
  });

  it("a failure on the very first round still surfaces", async () => {
    mockCreate.mockRejectedValue(new Error("down"));
    await expect(loadService().reply(user("oi"), ctx)).rejects.toThrow("down");
  });

  it("caps the number of rounds by question type", async () => {
    mockTools = [tool("t", () => ({ ok: true }))];
    mockCreate.mockImplementation(async () => calls({ name: "t", id: `c${mockCreate.mock.calls.length}` }));
    const reply = await loadService().reply(user("como faço para criar um projeto?"), ctx);
    expect(reply.content).toBe("");
    expect(mockCreate).toHaveBeenCalledTimes(9); // 8 rodadas com ferramenta + a final sem ferramenta
    expect(mockCreate.mock.calls[8][0].tools).toBeUndefined();
  });
});

describe("number grounding log", () => {
  it("warns about numbers not present in the tool data, stays quiet when grounded", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    mockTools = [tool("t", () => ({ margin: "-$5,500.00", marginPct: "-110.0%" }))];
    mockCreate.mockResolvedValueOnce(calls({ name: "t", id: "c1" })).mockResolvedValueOnce(text("Lost $5,500 (-110%)."));
    await loadService().reply(user("liste os projetos"), ctx);
    expect(warn).not.toHaveBeenCalled();

    mockCreate.mockReset();
    mockCreate.mockResolvedValueOnce(calls({ name: "t", id: "c1" })).mockResolvedValueOnce(text("Lost $9,900 (-64.2%)."));
    const reply = await loadService().reply(user("liste os projetos"), ctx);
    expect(reply.content).toContain("$9,900"); // não altera a resposta
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("not found in tool data"), expect.objectContaining({ money: ["$9,900"], percent: ["-64.2%"] }));
  });
});
