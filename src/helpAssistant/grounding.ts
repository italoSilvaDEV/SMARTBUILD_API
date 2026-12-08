/**
 * Verificador de números da resposta final: confere se valores em dólar e percentuais citados no texto
 * aparecem nos dados devolvidos pelas ferramentas nesta conversa. Só detecta e registra (não altera a resposta):
 * serve para medir alucinação de números e alimentar a suíte de avaliação.
 */

export interface UngroundedNumbers {
  money: string[];
  percent: string[];
}

const MULTIPLIER: Record<string, number> = { k: 1_000, thousand: 1_000, m: 1_000_000, million: 1_000_000, mm: 1_000_000 };

/** Todos os números de um texto de saída de ferramenta ("$1,234.56", "25.3%", 12, -3.5). */
export function collectNumbers(text: string): number[] {
  const out: number[] = [];
  const re = /-?\$?\s?\d[\d,]*(?:\.\d+)?/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const negative = match[0].trim().startsWith("-");
    const value = Number(match[0].replace(/[-$,\s]/g, ""));
    if (Number.isFinite(value)) out.push(negative ? -value : value);
  }
  return out;
}

export function extractMoney(answer: string): { raw: string; value: number; approx: boolean }[] {
  const out: { raw: string; value: number; approx: boolean }[] = [];
  const re = /(-?)\$\s?(\d[\d,]*(?:\.\d+)?)(?:\s?(thousand|million|mm|k|m)\b)?/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(answer))) {
    const unit = match[3]?.toLowerCase();
    const base = Number(match[2].replace(/,/g, ""));
    if (!Number.isFinite(base)) continue;
    out.push({ raw: match[0], value: (match[1] ? -1 : 1) * base * (unit ? MULTIPLIER[unit] : 1), approx: Boolean(unit) });
  }
  return out;
}

export function extractPercents(answer: string): { raw: string; value: number }[] {
  const out: { raw: string; value: number }[] = [];
  const re = /(-?\d+(?:\.\d+)?)\s?%/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(answer))) out.push({ raw: match[0], value: Number(match[1]) });
  return out;
}

export function findUngroundedNumbers(answer: string, toolOutputs: string[]): UngroundedNumbers {
  const known = toolOutputs.flatMap(collectNumbers);
  const has = (target: number, abs: number, rel: number) => known.some((n) => Math.abs(n - target) <= Math.max(abs, Math.abs(target) * rel) || Math.abs(Math.abs(n) - Math.abs(target)) <= Math.max(abs, Math.abs(target) * rel));
  const money = extractMoney(answer)
    .filter((item) => Math.abs(item.value) >= 100) // ruído: trocados e exemplos
    .filter((item) => !has(item.value, 0.5, item.approx ? 0.06 : 0.001))
    .map((item) => item.raw.trim());
  const percent = extractPercents(answer)
    .filter((item) => !has(item.value, 0.051, 0))
    .filter((item) => ![0, 100, 50].includes(Math.abs(item.value))) // percentuais redondos costumam ser expressões, não dados
    .map((item) => item.raw.trim());
  return { money: [...new Set(money)], percent: [...new Set(percent)] };
}
