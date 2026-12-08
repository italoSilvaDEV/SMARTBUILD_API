/** Funções puras da tabela cruzada de projetos (compare_projects). Sem Prisma, para testar isoladamente. */

export type CompareEntry = { raw: Record<string, number> };

/** Abaixo disto o valor vendido é ruído (ex.: projeto de teste) e o percentual da margem não tem sentido. */
export const MIN_SOLD_FOR_PERCENT = 1;

export function marginPctLabel(soldValue: number, percentage: number): string {
  if (!Number.isFinite(soldValue) || soldValue < MIN_SOLD_FOR_PERCENT || !Number.isFinite(percentage)) return "n/a";
  return `${(percentage * 100).toFixed(1)}%`;
}

/** Ordena pela coluna; quem não tem o valor fica sempre no fim, em qualquer direção. */
export function sortEntries<T extends CompareEntry>(entries: T[], sortKey: string, ascending: boolean): T[] {
  const missing = ascending ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  const value = (entry: T) => entry.raw[sortKey] ?? missing;
  return [...entries].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === vb) return 0;
    if (va === missing) return 1;
    if (vb === missing) return -1;
    return ascending ? va - vb : vb - va;
  });
}

export function onlyNegativeMargin<T extends CompareEntry>(entries: T[]): T[] {
  return entries.filter((entry) => (entry.raw.margin ?? 0) < 0);
}
