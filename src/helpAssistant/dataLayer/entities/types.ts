import { Condition, FieldDef, Row } from "../queryEngine";
import { HelpAssistantContext } from "../../types";

export interface LoadContext {
  ctx: HelpAssistantContext;
  companyId: string;
  /** Condições de nível raiz (AND) sobre campos base: a entidade pode usá-las para carregar menos linhas. O motor reaplica todos os filtros. */
  hints: Condition[];
}

export interface EntityDef {
  name: string;
  label: string;
  description: string;
  /** Todas exigidas para consultar a entidade. */
  permissions: string[];
  fields: FieldDef[];
  /** Teto de linhas carregadas; se atingido, o resultado avisa que pode estar incompleto. */
  maxRows: number;
  loadBase(lc: LoadContext): Promise<Row[]>;
  /** Preenche campos de camadas caras (por nome de camada) nas linhas, sem recarregar o resto. */
  enrich?: Record<string, (rows: Row[], lc: LoadContext) => Promise<void>>;
  /** Avisos de qualidade de dados sobre o que casou com o filtro. */
  notes?(matched: Row[], usedFields: string[]): string[];
  /** Valores válidos de campos de texto (ex.: status), para o modelo não adivinhar. */
  enumValues?(lc: LoadContext): Promise<Record<string, string[]>>;
  /** Regra extra de acesso além de `permissions` (ex.: tela só para quem vê tudo). */
  extraAccess?(ctx: HelpAssistantContext): boolean;
}
