import { isTargetDebtKey } from "~/domain/notifications/targetDebt";

/**
 * Ends the incident key of a notice that names only trips. Such pushes and their
 * rows give way to every other incident's, and a stored key is all a row keeps.
 */
export const TRIP_INCIDENT_SUFFIX = "-t";

/** A debt row's key ends with the incident it replaced, so only a row's own key counts. */
export function isTripIncidentKey(incidentKey: string): boolean {
  return incidentKey.endsWith(TRIP_INCIDENT_SUFFIX) && !isTargetDebtKey(incidentKey);
}

/**
 * How long a recipient held only by trips-only rows gives up page places to others.
 * After it they take turns like anyone, so those rows are still closed.
 */
export const TRIP_ONLY_DEFERRAL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a recipient's trips-only sends wait after one got no answer. It stays
 * flat, so a short outage never grows into a long silence.
 */
export const TRIP_UNANSWERED_HOLD_MS = 2 * 60 * 1000;

/** The claim that records that wait; no incident key is ever this. */
export const TRIP_HOLD_CLAIM_KEY = "trip-hold";
