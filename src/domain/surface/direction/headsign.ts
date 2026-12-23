import { directionLabelFor } from "./compass";
import type { ParsedHeadsign } from "./types";

/**
 * Live-headsign parsing for Surface Transit. Pure domain logic.
 */

/**
 * The compass word an operator stated, in any of the headsign grammars feeds
 * actually use, or "" when they stated none.
 *
 * `parseHeadsign` only reads a label across a " - " separator, so a headsign
 * like "North to Steeles Ave" or a bare "Westbound to Brampton" yields no
 * label even though the operator plainly named the direction. That is safe
 * while a canonical literal fills the gap and unsafe once a stated headsign
 * outranks it: dropping the label there would discard a true direction the
 * operator gave us. So the leading segment before the first separator is read
 * as a compass word here, and only here.
 *
 * "Fairway Station", "301 Conestoga" and "51 HEREFORD EAST" state no leading
 * compass and return ""; their terminal is the rider-facing fact, and a
 * destination that merely contains a compass word ("East Mall") is not a
 * bearing, so only a leading segment is read.
 */
export function statedCompassLabel(headsign: string): string {
  const trimmed = headsign.trim();
  if (!trimmed) return "";
  const leading = trimmed.split(/ - | — | → | to | towards |, /i)[0] ?? "";
  return directionLabelFor(leading);
}

/**
 * Parses a live headsign string into label + destination.
 * Examples:
 *   "North, 97 Yonge to Steeles Ave"  → { label: "Northbound", destination: "Steeles Ave" }
 *   "East - 504 King to Dundas West Station" → { label: "Eastbound", destination: "Dundas West Station" }
 * Falls back to generic direction when parsing fails.
 *
 * The resulting label feeds Directional Scope interpretation for advisories
 * (see GLOSSARY.md SurfaceAlert "Directional Scope").
 */
export function parseHeadsign(headsign: string): ParsedHeadsign {
  if (!headsign) return { label: "", destination: "" };

  // Extract direction prefix before " - " or ", "
  const dashIdx = headsign.indexOf(" - ");
  const emDashIdx = headsign.indexOf(" — ");
  const sepIdx = dashIdx !== -1 ? dashIdx : emDashIdx;

  // Arrow grammar ("North → North Terminal", produced by
  // inferRouteHeadsign's live-config fallback): the arrow splits direction
  // from destination verbatim, so the terminal text survives parsing.
  if (sepIdx === -1) {
    const arrowIdx = headsign.indexOf(" → ");
    if (arrowIdx !== -1) {
      return {
        label: directionLabelFor(headsign.slice(0, arrowIdx)),
        destination: headsign.slice(arrowIdx + 3).trim(),
      };
    }
  }

  // Separator-required grammar (behavior freeze): a direction
  // label is only inferred across a " - "/", " separator (or the " → "
  // fallback above). Without a separator the whole string participates only
  // in destination extraction, no label is inferred from a leading compass
  // word, so "North to Steeles Ave" yields no label.
  let label = "";
  let rest: string;
  if (sepIdx !== -1) {
    label = directionLabelFor(headsign.slice(0, sepIdx));
    rest = headsign.slice(sepIdx + 3);
  } else {
    rest = headsign;
  }

  // Extract destination after "to" or "towards", one lowercase pass.
  let destination = "";

  const lowerRest = rest.toLowerCase();
  const toIdx = lowerRest.lastIndexOf(" to ");
  const towardsIdx = lowerRest.lastIndexOf(" towards ");
  const splitIdx = Math.max(toIdx, towardsIdx);

  if (splitIdx !== -1) {
    // " towards " = 9 chars, " to " = 4 chars
    const skipLen = splitIdx === towardsIdx ? 9 : 4;
    destination = rest.slice(splitIdx + skipLen).trim();
  }

  return { label, destination };
}

/** Whole English or French words only, so "Torrance" and "Versailles" stay whole. */
const LEADING_PREPOSITION = /^(?:to|towards?|vers)\s+(?=[\p{L}\p{N}])/iu;

/** A destination without the "to" its sign opens with, which the arrow already says. */
export function destinationName(text: string): string {
  return text.trim().replace(LEADING_PREPOSITION, "");
}

/** A sign that is only a direction, after at most a route number, as in "Rt 4 Inbound". */
const BARE_DIRECTION =
  /^(?:(?:(?:route|rte?)\.?\s*)?\d+[a-z]?(?:\s*[-\u2013\u2014:]\s*|\s+))?((?:north|south|east|west|nord|sud|est|ouest)(?:bound)?|(?:in|out)bound|(?:anti|counter)?[ -]?clockwise)$/i;
const NOT_IN_SERVICE = /^(?:fin de service|hors service|not in service|out of service)$/i;

const FRENCH_COMPASS: Readonly<Record<string, string>> = {
  nord: "north",
  sud: "south",
  est: "east",
  ouest: "west",
};

/** Whether a loop's sign is only "Inbound" or its own route, as in "Route_4". */
export function isUninformativeLoopSign(headsign: string): boolean {
  return /^(?:(?:in|out)bound|route[ _]\w{1,4})$/iu.test(headsign.trim());
}

/** The compass label of a static headsign that states only a direction, else "". */
export function scheduledHeadsignDirection(
  headsign: string | undefined,
  routeId: string | undefined,
  routeShortName?: string,
): string {
  const word = withoutRoutePrefix(headsign, routeId, routeShortName);
  return bareDirection(word) || directionLabelFor(word);
}

function withoutRoutePrefix(
  headsign: string | undefined,
  routeId: string | undefined,
  routeShortName: string | undefined,
): string {
  const full = headsign?.trim() ?? "";
  // The number riders see is the short name's; a feed's route ID can be an unrelated key.
  const text = withoutRouteNumber(
    full,
    routeShortName && /\d/.test(routeShortName) ? routeShortName : routeId,
  );
  const rest =
    routeId && !/^\d+$/.test(routeId) && text.toLowerCase().startsWith(`${routeId.toLowerCase()} `)
      ? text.slice(routeId.length).trim()
      : text;
  // "M1 - Merced West" separates the route from its destination.
  return rest === full ? full : rest.replace(/^[-\u2013\u2014:]\s*(?=\S)/, "");
}

/** The place a static headsign names, or undefined for a route number, bare direction or placeholder. */
export function scheduledHeadsignDestination(
  headsign: string | undefined,
  routeId: string | undefined,
  routeShortName?: string,
): string | undefined {
  let text = withoutRoutePrefix(headsign, routeId, routeShortName);
  text = parseHeadsign(text).destination || text;
  if (!text || /^\d+$/.test(text) || BARE_DIRECTION.test(text) || NOT_IN_SERVICE.test(text))
    return undefined;
  if (routeId && text.toLowerCase() === routeId.toLowerCase()) return undefined;
  // What "Orange Route" leaves once the route's own name is taken off it.
  if (isTripLabel(text, [routeId])) return undefined;
  return destinationName(text);
}
