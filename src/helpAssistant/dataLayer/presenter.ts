import { HelpReport } from "../types";
import { ColumnDef, formatCell, formatRow, Row } from "./queryEngine";
import { RunOutcome } from "./runner";

const MODEL_ROWS_ALL = 25;
const MODEL_ROWS_HEAD = 15;
const MODEL_ROWS_TAIL = 5;

export function buildReport(outcome: RunOutcome): HelpReport {
  const { entity, result, appliedFilters } = outcome;
  const first = result.columns[0];
  const rows: Row[] = result.rows.map((row) => formatRow(row, result.columns));
  if (result.totals) {
    const totalRow = formatRow(result.totals, result.columns);
    totalRow[first.key] = `TOTAL (${result.matched})`;
    rows.push(totalRow);
  }

  const metrics = result.totals
    ? result.columns
        .filter((column) => column.type === "money" && result.totals![column.key] !== null)
        .slice(0, 4)
        .map((column) => ({ label: column.label, value: String(formatCell(result.totals![column.key], column.type)) }))
    : [];

  const numeric = result.columns.find((column, index) => index > 0 && (column.type === "money" || column.type === "number" || column.type === "percent"));
  const chartable = result.grouped && numeric;

  return {
    title: entity.label,
    description: [`${result.rows.length} of ${result.matched}`, appliedFilters.length ? `filters: ${appliedFilters.join("; ")}` : null].filter(Boolean).join(" · "),
    metrics,
    chartMode: chartable ? "bar" : undefined,
    chartData: chartable
      ? result.rows.slice(0, 8).map((row) => ({ label: String(row[first.key] ?? "—").slice(0, 26), value: Number(row[numeric!.key] ?? 0) }))
      : undefined,
    table: { columns: result.columns.map((column) => ({ key: column.key, label: column.label })), rows },
  };
}

/** O que o modelo vê: destaques e totais formatados; a tabela completa vai anexada ao relatório, fora do modelo. */
export function buildModelOutput(outcome: RunOutcome, tableAttached: boolean) {
  const { entity, result, appliedFilters, notes, query } = outcome;
  const formatted = result.rows.map((row) => formatRow(row, result.columns));
  const rows =
    formatted.length <= MODEL_ROWS_ALL ? formatted : [...formatted.slice(0, MODEL_ROWS_HEAD), ...formatted.slice(-MODEL_ROWS_TAIL)];
  const out: Record<string, unknown> = {
    entity: entity.name,
    appliedFilters,
    matched: result.matched,
    returned: result.rows.length,
    sortedBy: (query.sort ?? []).map((spec) => `${spec.field} ${spec.dir ?? "desc"}`),
    totals: result.totals ? formatRow(result.totals, result.columns) : null,
    columns: result.columns.map((column) => ({ key: column.key, label: column.label })),
    rows,
    reconciliation: reconcile(outcome),
  };
  if (formatted.length > MODEL_ROWS_ALL) out.rowsNote = `Showing the first ${MODEL_ROWS_HEAD} and last ${MODEL_ROWS_TAIL} of ${formatted.length} returned rows.`;
  if (result.matched > result.rows.length) out.moreRowsNote = `${result.matched - result.rows.length} more rows matched but were not returned (raise limit, max 500, if the user wants them all).`;
  if (notes.length) out.notes = notes;
  if (tableAttached) out.tableNote = "The full table (all returned rows, with totals) is attached to the answer automatically: give only the highlights, do not list every row.";
  return out;
}

/** Confere que o total informado bate com a soma das linhas devolvidas quando elas são todas as que casaram. */
export function reconcile(outcome: RunOutcome): { checked: boolean; ok: boolean; detail?: string } {
  const { result } = outcome;
  if (result.grouped || !result.totals || result.rows.length !== result.matched) return { checked: false, ok: true };
  for (const column of result.columns) {
    if (column.type !== "money") continue;
    const sum = result.rows.reduce((acc, row) => acc + (typeof row[column.key] === "number" ? (row[column.key] as number) : 0), 0);
    const total = result.totals[column.key];
    if (typeof total === "number" && Math.abs(sum - total) > 0.02) return { checked: true, ok: false, detail: `${column.key}: rows sum ${sum.toFixed(2)} vs total ${total.toFixed(2)}` };
  }
  return { checked: true, ok: true };
}

export function shouldAttachTable(outcome: RunOutcome, showTable: unknown): boolean {
  if (showTable === true) return true;
  if (showTable === false) return false;
  return outcome.result.rows.length >= 4;
}

export type { ColumnDef };
