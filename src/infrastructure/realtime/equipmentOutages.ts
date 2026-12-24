import type { EquipmentList } from "~/agencies/types";
import { stripHtml } from "./stripHtml";

type Fields = Readonly<Record<string, unknown>>;

const CATEGORY = "equipment-outages";
const MONTHS =
  "January February March April May June July August September October November December".split(
    " ",
  );

const KINDS: Readonly<Record<string, string>> = { el: "elevator", es: "escalator" };

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const at = (value: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((node, key) => (isFields(node) ? node[key] : undefined), value);
const token = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";

const flag = (value: unknown): boolean | undefined =>
  value === true || value === "Y" ? true : value === false || value === "N" ? false : undefined;

/** A field's lines as sentences without their last full stop, so parts can be joined. */
const sentences = (value: unknown): string =>
  typeof value === "string"
    ? stripHtml(value)
        .split("\n")
        .map((line) => line.replace(/\.+$/, "").trim())
        .filter(Boolean)
        .join(". ")
    : "";

const LOCAL_STAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$/;
const US_STAMP =
  /^([0-9]{2})\/([0-9]{2})\/([0-9]{4}) (0[1-9]|1[0-2]):([0-9]{2}):([0-9]{2}) ([AP])M$/;

/** A local time as `YYYY-MM-DDTHH:MM:SS`, or nothing in another format. */
function localStamp(value: unknown): string {
  const text = token(value);
  const us = US_STAMP.exec(text);
  if (!us) return LOCAL_STAMP.test(text) ? text : "";
  const hour = (Number(us[4]) % 12) + (us[7] === "P" ? 12 : 0);
  return `${us[3]}-${us[1]}-${us[2]}T${String(hour).padStart(2, "0")}:${us[5]}:${us[6]}`;
}

/** The day of a local stamp in words. */
function dayInWords(value: unknown): string | undefined {
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T/.exec(localStamp(value));
  const month = MONTHS[Number(match?.[2]) - 1];
  const day = Number(match?.[3]);
  return month && day >= 1 && day <= 31 ? `${month} ${day}, ${match![1]}` : undefined;
}

/** `undefined` for a unit another agency shows, from a list several of them share. */
function stationIds(value: unknown, list: EquipmentList): readonly string[] | undefined {
  const published = [
    ...new Set((Array.isArray(value) ? value : [value]).map(token).filter(Boolean)),
  ];
  if (list.share) {
    const { prefix, keep } = list.share;
    const matching = published.filter((id) => id.startsWith(prefix));
    const isKept =
      keep === "matching"
        ? matching.length > 0
        : published.length === 0 || matching.length < published.length;
    if (!isKept) return undefined;
  }
  return published.map((id) => list.stationIds?.[id] ?? `${list.stationIdPrefix ?? ""}${id}`);
}

/**
 * Reads an operator's list of elevators and escalators, or of only those out of service. The
 * publisher's own type and station decide what an outage is and where, never its wording.
 */
export function normalizeEquipmentOutages(payload: unknown, list: EquipmentList | undefined) {
  if (!list) throw new Error("Equipment outages need their field names");
  const records = list.items ? at(payload, list.items) : payload;
  // Every operator always has a unit to list, so an empty answer is a broken one.
  if (!Array.isArray(records) || records.length === 0) throw new Error("No equipment list");
  let isPartial = false;
  let readable = 0;
  const uses = new Map<string, number>();
  const alerts: Record<string, unknown>[] = [];
  for (const record of records as readonly unknown[]) {
    const isOut = list.outWhen === undefined || at(record, list.outWhen);
    const planned = list.plannedWhen ? flag(at(record, list.plannedWhen)) : false;
    // One bad record must not hide the others.
    if (!isFields(record) || typeof isOut !== "boolean" || planned === undefined) {
      isPartial = true;
      continue;
    }
    if (planned) {
      readable += 1;
      continue;
    }
    const published = list.type ? token(at(record, list.type)) : "Elevator";
    const kind = KINDS[published.toLowerCase()] ?? published.toLowerCase();
    const type = kind === "elevator" || kind === "escalator" ? kind : "other";
    const where = sentences(at(record, list.location));
    const lines = list.stationLines ? token(at(record, list.stationLines)) : "";
    const withLines = (name: string) => (name && lines ? `${name} (${lines})` : name);
    const station = withLines(sentences(at(record, list.stationName)));
    const code = at(record, list.station);
    const listed = Array.isArray(code) ? code : withLines(token(code));
    if (!published || (!where && !station && listed.length === 0)) {
      isPartial = true;
      continue;
    }
    readable += 1;
    if (!isOut) continue;
    const stations = stationIds(listed, list);
    if (!stations) continue;
    const label = type === "other" ? published : kind[0]!.toUpperCase() + kind.slice(1);
    const reason = list.reason ? sentences(at(record, list.reason)) : "";
    const returns = list.returns ? dayInWords(at(record, list.returns)) : undefined;
    const parts = [
      where && !where.toLowerCase().includes(label.toLowerCase()) ? `${label}: ${where}` : where,
      list.details ? sentences(at(record, list.details)) : "",
      reason && reason.toLowerCase() !== "other" ? `Reason: ${reason}` : "",
      returns ? `Estimated return to service: ${returns}` : "",
    ].filter(Boolean);
    const title = `${station ? `${station}: ` : ""}${label} out of service`;
    const description = parts.length ? `${parts.join(". ")}.` : undefined;
    const unit = token(at(record, list.id));
    // One unit number can name both an elevator and an escalator.
    const key = `${CATEGORY}:${kind}:${unit}`;
    const use = (uses.get(key) ?? 0) + 1;
    uses.set(key, use);
    const since = list.since ? localStamp(at(record, list.since)) : "";
    alerts.push({
      ...(unit ? { id: use > 1 ? `${key}:${use}` : key } : {}),
      title,
      ...(description ? { description } : {}),
      effect: "ACCESSIBILITY_ISSUE",
      category: CATEGORY,
      targets: stations.map((stopId) => ({ stopId })),
      equipmentOutages: [
        {
          id: unit || label,
          type,
          equipment: label,
          location: station,
          rawText: description ? `${title}. ${description}` : title,
        },
      ],
      ...(since ? { start_time: `${since}Z` } : {}),
    });
  }
  if (readable === 0) throw new Error("No readable equipment");
  return { alerts, partial: isPartial };
}
