import * as Schema from "effect/Schema";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Document = Schema.Struct({
  CTAAlerts: Schema.Struct({ ErrorCode: Schema.String, Alert: Schema.optional(Schema.Unknown) }),
});
const Service = Schema.Struct({ ServiceType: Schema.String, ServiceId: Schema.String });
const Row = Schema.Struct({
  AlertId: Schema.String,
  Headline: Schema.String,
  ShortDescription: Text,
  FullDescription: Schema.optional(
    Schema.NullOr(Schema.Struct({ "#cdata-section": Schema.optional(Schema.String) })),
  ),
  SeverityScore: Schema.String,
  Impact: Schema.String,
  EventStart: Text,
  EventEnd: Text,
  TBD: Text,
  ImpactedService: Schema.Struct({ Service: Schema.Unknown }),
});
const decodeRow = Schema.decodeUnknownOption(Row);
const decodeService = Schema.decodeUnknownOption(Service);

/** The publisher's code for a board with nothing on it. */
const NO_ALERTS = "25";
const DATE_TIME = /^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:T([0-9]{2}:[0-9]{2}:[0-9]{2}))?$/;

const list = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];

/** The five published bands of the 1 to 99 score, undefined for a score outside them. */
function band(score: string): string | undefined {
  const value = /^[0-9]{1,2}$/.test(score) ? Number(score) : 0;
  if (value < 1) return undefined;
  return ["informational", "planned", "minor", "significant", "major"][Math.floor(value / 20)];
}

/** A local bound, covering the whole day where only a date is given. Null when unreadable. */
function bound(value: string | null | undefined, dayClock: string): string | null | undefined {
  if (!value?.trim()) return undefined;
  const [, date, clock] = DATE_TIME.exec(value.trim()) ?? [];
  return date ? `${date}T${clock ?? dayClock}` : null;
}

/**
 * Reads the Chicago Transit Authority's alerts API. Each alert carries a severity score, whose band
 * is kept for interpretation rules, and the routes and stations it affects. An alert about
 * equipment also lists the lines at its station, which it does not affect.
 */
export function normalizeScoredServiceAlerts(payload: unknown) {
  const { ErrorCode: code, Alert } = Schema.decodeUnknownSync(Document)(payload).CTAAlerts;
  if (code === NO_ALERTS) return { alerts: [], partial: false };
  const rows = list(Alert);
  if (code !== "0" || rows.length === 0) throw new Error("Alert board did not answer");
  let partial = false;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeRow(value);
    const row = decoded._tag === "Some" ? decoded.value : undefined;
    const id = row?.AlertId.trim();
    const title = row?.Headline.trim();
    if (!row || !id || !title) {
      partial = true;
      return [];
    }
    const targets: { routeId?: string; stopId?: string }[] = [];
    let isNetworkWide = false;
    const services = list(row.ImpactedService.Service);
    for (const entry of services) {
      const service = decodeService(entry);
      const serviceId = service._tag === "Some" ? service.value.ServiceId.trim() : "";
      const type = service._tag === "Some" ? service.value.ServiceType : "";
      if (serviceId && (type === "R" || type === "B")) targets.push({ routeId: serviceId });
      else if (serviceId && type === "T") targets.push({ stopId: serviceId });
      else {
        isNetworkWide = true;
        if (type !== "X") partial = true;
      }
    }
    if (services.length === 0) partial = true;
    const isEquipment = /^(?:elevator|escalator|accessibility)\b/i.test(row.Impact.trim());
    const stations = targets.filter(({ stopId }) => stopId);
    const kept = isNetworkWide ? [] : isEquipment && stations.length ? stations : targets;
    const start = bound(row.EventStart, "00:00:00");
    const end = row.TBD === "1" ? undefined : bound(row.EventEnd, "23:59:59");
    const severity = band(row.SeverityScore);
    if (start === null || end === null || !severity) partial = true;
    return [
      {
        id,
        title,
        description:
          row.FullDescription?.["#cdata-section"]?.trim() || row.ShortDescription?.trim() || title,
        category: row.Impact.trim(),
        ...(severity ? { severity } : {}),
        effect: isEquipment ? "ACCESSIBILITY_ISSUE" : "UNKNOWN_EFFECT",
        routes: [...new Set(kept.flatMap(({ routeId }) => routeId ?? []))],
        targets: kept,
        ...(kept.some(({ stopId }) => !stopId) ? { stopScoped: false } : {}),
        activePeriod: { ...(start ? { start } : {}), ...(end ? { end } : {}) },
      },
    ];
  });
  if (alerts.length === 0) throw new Error("No readable alert on the board");
  return { alerts, partial };
}
