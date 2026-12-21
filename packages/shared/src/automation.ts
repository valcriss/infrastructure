export const AUTOMATION_MODES = ["manual", "assisted", "semi", "automatic"] as const;
export type AutomationMode = typeof AUTOMATION_MODES[number];
export interface AutomationPause { reason: string; until: string | null }
export interface AutomationPolicy {
  global: AutomationMode;
  override: AutomationMode | null;
  effective: AutomationMode;
  globalPause: AutomationPause | null;
  localPause: AutomationPause | null;
}
export function effectiveMode(global: AutomationMode, override: AutomationMode | null): AutomationMode {
  return override && AUTOMATION_MODES.indexOf(override) < AUTOMATION_MODES.indexOf(global) ? override : global;
}
