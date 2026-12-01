/** A control character no feed ID carries keeps debt rows clear of real notices. */
export const TARGET_DEBT_PREFIX = "\u001fdebt:";

/** A debt row keeps the all-clear of a target whose notice was re-sent under another. */
export function isTargetDebtKey(incidentKey: string): boolean {
  return incidentKey.startsWith(TARGET_DEBT_PREFIX);
}
