/**
 * A push for a card an equipment title closes is additive. Its row and incident key are
 * its own, and all its work waits for every other agency's, so it spends only leftovers.
 */
export const TITLE_ROW_PREFIX = "title:";
export const TITLE_KEY_SUFFIX = "-title";
/** Every station row's alert ID lies in this range, which an index on alert IDs can seek. */
export const TITLE_ROW_RANGE = [
  TITLE_ROW_PREFIX,
  `${TITLE_ROW_PREFIX.slice(0, -1)}${String.fromCharCode(TITLE_ROW_PREFIX.charCodeAt(TITLE_ROW_PREFIX.length - 1) + 1)}`,
] as const;

/** A rejected station send holds that recipient's station sends this long, and no longer. */
export const TITLE_SEND_HOLD_MS = 2 * 60_000;

/** The claim key under which a recipient's hold on station sends is stored. */
export const TITLE_HOLD_CLAIM_KEY = "\u001fstation-hold";

export const titleIncidentKey = (incidentKey: string) => `${incidentKey}${TITLE_KEY_SUFFIX}`;

// The key marks the row: an upstream ID could start with the prefix, a hash key never ends so.
export const isTitleIncidentKey = (incidentKey: string) => incidentKey.endsWith(TITLE_KEY_SUFFIX);
