import { HelpAssistantContext } from "../types";
import type { EntityDef, LoadContext } from "./entities/types";
import { Row } from "./queryEngine";

/**
 * Cache em memória de curta duração para as cargas do assistente (somente leitura).
 * - Compartilha a mesma carga entre consultas simultâneas (ex.: várias regras de anomalia) e perguntas seguidas.
 * - TTL padrão 60 s: os números podem ficar até 1 minuto atrasados em relação ao app.
 * - Desligado em testes (NODE_ENV=test) a menos que o teste ligue com setCacheTtl.
 * - A chave inclui empresa e recorte de acesso do usuário: nunca mistura dados entre empresas ou perfis.
 */

const DEFAULT_TTL_MS = 60_000;
const MAX_ENTRIES = 200;

let ttlMs = process.env.ASSISTANT_DATA_CACHE_TTL_MS !== undefined ? Number(process.env.ASSISTANT_DATA_CACHE_TTL_MS) : process.env.NODE_ENV === "test" ? 0 : DEFAULT_TTL_MS;

interface Entry {
  at: number;
  value: Promise<unknown>;
}
const store = new Map<string, Entry>();

export function setCacheTtl(ms: number) {
  ttlMs = ms;
  if (ms <= 0) store.clear();
}

export function clearDataCache() {
  store.clear();
}

export async function cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  if (!(ttlMs > 0)) return loader();
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = loader();
  store.set(key, { at: now, value });
  // Falha não fica em cache.
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
  if (store.size > MAX_ENTRIES) {
    for (const [oldKey, entry] of store) {
      if (now - entry.at >= ttlMs || store.size > MAX_ENTRIES) store.delete(oldKey);
      if (store.size <= MAX_ENTRIES / 2) break;
    }
  }
  return value;
}

/** Promessa em cache ainda válida, se houver (permite que chamadas simultâneas esperem a mesma carga). */
export function peekCache<T>(key: string): Promise<T> | undefined {
  if (!(ttlMs > 0)) return undefined;
  const hit = store.get(key);
  return hit && Date.now() - hit.at < ttlMs ? (hit.value as Promise<T>) : undefined;
}

export function putCache<T>(key: string, value: Promise<T>) {
  if (!(ttlMs > 0)) return;
  store.set(key, { at: Date.now(), value });
  value.catch(() => {
    if (store.get(key)?.value === value) store.delete(key);
  });
}

function hash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** Identifica o recorte de acesso: perfis iguais compartilham cache; perfis restritos ficam isolados por usuário. */
export function scopeKey(ctx: HelpAssistantContext): string {
  const projects = ctx.visibleProjectIds === null ? "all" : `p${ctx.visibleProjectIds.length}:${hash(ctx.visibleProjectIds.join(","))}`;
  const invoices = ctx.invoiceAccessAll ? "all" : `u:${ctx.userId}`;
  return `${projects}|${invoices}`;
}

/** Carga base de uma entidade, em cache; devolve cópias das linhas (quem chama pode alterá-las à vontade). */
export async function loadBaseCached(entity: EntityDef, lc: LoadContext): Promise<Row[]> {
  const hints = JSON.stringify(lc.hints.map((hint) => [hint.field, hint.op, hint.value]));
  const key = `base|${lc.companyId}|${scopeKey(lc.ctx)}|${entity.name}|${hints}`;
  const rows = await cached(key, () => entity.loadBase(lc));
  return rows.map((row) => ({ ...row }));
}
