jest.mock("../../src/controllers/aiAssistant/reportBuilder", () => ({ buildReportFromTool: () => null }));
import { describeContext, extractContext } from "../../src/helpAssistant/reportAssembly";
import { buildSystemPrompt } from "../../src/helpAssistant/prompts";
import { HelpAssistantContext } from "../../src/helpAssistant/types";

describe("lastQuery thread memory", () => {
  it("keeps a compact spec of query_data / analyze, without showTable or empty lists", () => {
    const context = extractContext({ entity: "project", filters: [{ field: "status", op: "eq", value: "In Progress" }], select: [], sort: [{ field: "marginPct", dir: "asc" }], showTable: true }, {}, "query_data");
    expect(context.lastQuery).toEqual({ tool: "query_data", entity: "project", spec: JSON.stringify({ filters: [{ field: "status", op: "eq", value: "In Progress" }], sort: [{ field: "marginPct", dir: "asc" }] }) });
    expect(extractContext({ entity: "invoice", analysis: { type: "trend" } }, {}, "analyze").lastQuery?.tool).toBe("analyze");
  });
  it("ignores other tools and oversized specs", () => {
    expect(extractContext({ entity: "project" }, {}, "list_projects").lastQuery).toBeUndefined();
    expect(extractContext({ entity: "project", filters: [{ field: "client", op: "in", value: Array(400).fill("abcdefghij") }] }, {}, "query_data").lastQuery).toBeUndefined();
  });
  it("is described for the model so follow-ups reuse the filters", () => {
    const text = describeContext({ lastQuery: { tool: "query_data", entity: "project", spec: '{"filters":[]}' } })!;
    expect(text).toContain("Última consulta de dados (query_data, entidade project)");
    expect(text).toContain("refaça a consulta com ESTES filtros");
    expect(describeContext({})).toBeNull();
  });
});

describe("system prompt", () => {
  const ctx: HelpAssistantContext = { userId: "u", userName: "U", officeName: "Owner", companyId: "c", companyName: "Co", permissions: [], fullProjectAccess: true, visibleProjectIds: null, invoiceAccessAll: true, route: null, language: "en" };
  it("includes the business glossary only when the data skills are active", () => {
    const withData = buildSystemPrompt(ctx, [{ id: "query-data", description: "", instructions: "i" }], []);
    expect(withData).toContain("GLOSSÁRIO DE NEGÓCIO");
    expect(withData).toContain('"Menor margem"');
    expect(buildSystemPrompt(ctx, [{ id: "platform-guide", description: "", instructions: "i" }], [])).not.toContain("GLOSSÁRIO DE NEGÓCIO");
  });
});
