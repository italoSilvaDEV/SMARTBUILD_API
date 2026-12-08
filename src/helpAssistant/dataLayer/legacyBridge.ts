import { AIAssistantController } from "../../controllers/aiAssistant/AIAssistantController";

/**
 * Acesso ao cálculo financeiro oficial do assistente antigo (mesma conta de project_cost_breakdown e
 * project_margin_analysis), para a camada de dados não reinventar custo/margem e os números não divergirem.
 */
export interface ProjectFinancialSnapshot {
  materialCost: number;
  employeeCost: number;
  subcontractorCost: number;
  laborCost: number;
  totalCost: number;
  totalHoursWorked: number;
  soldValue: number;
  amountPaid: number;
  balanceDue: number;
  byMaterial: Record<string, number>;
  byLaborContributor: Record<string, number>;
}

const legacy = new AIAssistantController() as unknown as {
  calculateProjectFinancials(project: unknown, rangeStart?: Date | null, rangeEnd?: Date | null): ProjectFinancialSnapshot;
};

export function calculateProjectFinancials(project: unknown, rangeStart: Date | null = null, rangeEnd: Date | null = null): ProjectFinancialSnapshot {
  return legacy.calculateProjectFinancials(project, rangeStart, rangeEnd);
}
