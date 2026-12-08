import { HelpAssistantContext } from "../../types";
import { FieldDef } from "../queryEngine";
import { invoiceEntity } from "./invoices";
import { changeOrderEntity, clientEntity, costEntryEntity, estimateEntity, payableEntity } from "./moreEntities";
import { projectEntity } from "./projects";
import { EntityDef } from "./types";

export const ENTITIES: EntityDef[] = [projectEntity, invoiceEntity, clientEntity, estimateEntity, changeOrderEntity, costEntryEntity, payableEntity];

export function getEntity(name: unknown): EntityDef | undefined {
  const wanted = typeof name === "string" ? name.trim().toLowerCase() : "";
  return ENTITIES.find((entity) => entity.name.toLowerCase() === wanted);
}

export function entityAccessible(entity: EntityDef, ctx: HelpAssistantContext): boolean {
  if (!ctx.companyId) return false;
  if (!entity.permissions.every((permission) => ctx.permissions.includes(permission))) return false;
  return entity.extraAccess ? entity.extraAccess(ctx) : true;
}

export function fieldAccessible(field: FieldDef, ctx: HelpAssistantContext): boolean {
  return (field.requires ?? []).every((permission) => ctx.permissions.includes(permission));
}

export function entitiesFor(ctx: HelpAssistantContext): EntityDef[] {
  return ENTITIES.filter((entity) => entityAccessible(entity, ctx));
}
