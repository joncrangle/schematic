/**
 * Follows the hash in the incident key of a notice that only a `raisesOnly` rule rates
 * severe. Such pushes and their rows give way to every other incident's, and a stored
 * key is all a row keeps.
 */
export const RAISED_INCIDENT_SUFFIX = "-w";

// Read by position, so later suffixes can follow and an ID inside a key cannot match.
const RAISED_INCIDENT_KEY = new RegExp(`^v[12]-[0-9a-f]+${RAISED_INCIDENT_SUFFIX}`);

export function isRaisedIncidentKey(incidentKey: string): boolean {
  return RAISED_INCIDENT_KEY.test(incidentKey);
}

/**
 * How long a recipient's rule-raised sends wait after one got no answer or was rate
 * limited without a stated wait. It stays flat, so a short outage never grows long.
 */
export const RAISED_HOLD_MS = 2 * 60 * 1000;

/** The claim that records that wait; no incident key is ever this. */
export const RAISED_HOLD_CLAIM_KEY = "raised-hold";
