/**
 * Roteamento da pergunta: decide quanto raciocínio e quantas rodadas de ferramentas dar.
 * Pergunta de "como faço" fica barata; consulta de dados ganha mais raciocínio; investigação
 * ("por que", tendência, anomalias) ganha o máximo, sempre dentro do orçamento de tempo do serviço.
 */

export type QuestionKind = "simple" | "data" | "investigative";
export type Effort = "low" | "medium" | "high";

export interface RoutePlan {
  kind: QuestionKind;
  effort: Effort;
  maxRounds: number;
}

const normalize = (text: string) => text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

const INVESTIGATIVE =
  /\b(por ?que|porque|por qu[eé]|why|investig\w*|diagnost\w*|analis\w*|analyz\w*|analyse|causa\w*|cause\w*|raiz|root cause|o que (esta|ta|anda) (errado|acontecendo|pesando)|what('?s| is) (wrong|going on)|anomali\w*|riscos?|risks?|tendencia\w*|trend\w*|previs\w*|forecast\w*|correlac\w*|correlat\w*|outliers?|fora do (normal|padrao)|concentra\w*|pareto|explic\w*|explain|o que mudou|what changed|que cambio|piorou|melhorou|evolu\w*|panorama|visao geral|overview|insights?|recomend\w*|detect\w*|descubra|find out)\b/;

const DATA =
  /\b(margem|margen|margin\w*|lucro|profit\w*|prejuizo|loss\w*|custo\w*|costo\w*|cost\w*|gasto\w*|spend\w*|fatur\w*|factura\w*|invoice\w*|recebiv\w*|receivable\w*|vencid\w*|overdue|atrasad\w*|projeto\w*|proyecto\w*|project\w*|cliente\w*|client\w*|estimate\w*|orcamento\w*|change orders?|quantos|quantas|cuantos|how many|total\w*|soma|media|average|maior\w*|menor\w*|lowest|highest|top|ranking|liste|listar|list|mostre|muestre|show|quais|cuales|which|filtre|filter|horas|hours|subcontract\w*|saldo|balance|aberto|pending|pendente\w*)\b/;

const HOWTO =
  /\b(como (faco|fazer|crio|criar|posso|adiciono|edito|configuro|usar|uso|cadastro|cadastrar)|how (do i|can i|to)|where (do i|can i|is the)|onde (fica|encontro|vejo|esta o botao)|passo a passo|step by step|como (se )?(cria|edita)|donde (esta|encuentro))\b/;

const ORDER: Record<QuestionKind, number> = { simple: 0, data: 1, investigative: 2 };

function kindOf(text: string): QuestionKind {
  const t = normalize(text);
  if (INVESTIGATIVE.test(t) && DATA.test(t)) return "investigative";
  if (INVESTIGATIVE.test(t) && !HOWTO.test(t)) return t.length > 12 ? "investigative" : "data";
  if (HOWTO.test(t)) return "simple";
  return DATA.test(t) ? "data" : "simple";
}

const PLANS: Record<QuestionKind, RoutePlan> = {
  simple: { kind: "simple", effort: "low", maxRounds: 8 },
  data: { kind: "data", effort: "medium", maxRounds: 10 },
  investigative: { kind: "investigative", effort: "high", maxRounds: 14 },
};

/** `userMessages` em ordem; mensagem curta de continuação ("só os de NH") herda o tipo da anterior. */
export function planForQuestion(userMessages: string[]): RoutePlan {
  const last = userMessages[userMessages.length - 1] ?? "";
  const previous = userMessages[userMessages.length - 2];
  let kind = kindOf(last);
  const clearHowTo = HOWTO.test(normalize(last));
  if (previous && !clearHowTo && last.trim().length < 60 && ORDER[kindOf(previous)] > ORDER[kind]) kind = kindOf(previous);
  return PLANS[kind];
}
