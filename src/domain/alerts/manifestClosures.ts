import type { AgencyManifest, AlertInterpretationConfig } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { type DatedPart, dayPeriod, partId } from "./datedSentences";
import { periodsForAlert } from "./periods";
import { addedClosures } from "./statedClosures";

type StatedClosure = NonNullable<AlertInterpretationConfig["statedClosures"]>[number];

export interface ManifestClosure {
  readonly day: number;
  readonly alert: DatedPart & { readonly startsAt: number; readonly endsAt: number };
}

const RECORDED_CLOSURE = "stated-closure";

/**
 * The day and any routes name the incident, so its push is the same whether or not its page loads.
 */
export const recordedClosureIdentity = (date: string, routeIds?: readonly string[]) => ({
  namespace: RECORDED_CLOSURE,
  value: [date, ...(routeIds ?? [])].join(" "),
});

/** A closure a manifest records, whose end the clock alone proves. */
export const isRecordedClosure = (alert: Pick<GenericAlert, "incidentIdentity">) =>
  alert.incidentIdentity?.namespace === RECORDED_CLOSURE;

/** The full-day closures a manifest records from the operator's own page, until each day ends. */
export function manifestClosures(
  closures: readonly StatedClosure[] | undefined,
  timeZone: string,
  now: number,
): readonly ManifestClosure[] {
  return (closures ?? []).flatMap(({ date, text, url, routeIds }) => {
    const day = Date.parse(`${date}T00:00:00Z`);
    const id = partId(["stated-closure", ...(routeIds ?? [])].join("-"), day);
    const base: GenericAlert = { id, title: text, startsAt: 0, updatedAt: now };
    const period = dayPeriod(base, day, timeZone);
    if (!period || now >= period.endsAt) return [];
    const named = new Date(day).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
    return [
      {
        day,
        alert: {
          ...base,
          incidentIdentity: recordedClosureIdentity(date, routeIds),
          // The operator's words name the routes, which a manifest knows only by id.
          title: routeIds ? `${named}: ${text}` : `No service on ${named}.`,
          description: `${text}\n\n[Details](${url})`,
          statedClosure: true,
          effect: "NO_SERVICE",
          ...(routeIds ? { routeIds: [...routeIds], routesFixed: true } : { agencyWide: true }),
          partialSourceOnly: true,
          startsAt: period.startsAt,
          endsAt: period.endsAt,
          activePeriods: [period],
          impactPeriods: [period],
        },
      },
    ];
  });
}

/** Whether an alert is about this day alone and plainly says the whole agency is closed on it. */
export function statesClosure(
  alert: DatedPart,
  { day, alert: closure }: ManifestClosure,
  timeZone: string,
  agency: Partial<AgencyManifest> | undefined,
): boolean {
  const periods = periodsForAlert(alert);
  const isDayAlone =
    periods.length > 0 &&
    periods.every(
      ({ startsAt, endsAt }) =>
        startsAt !== undefined &&
        startsAt >= closure.startsAt &&
        startsAt < closure.endsAt &&
        endsAt === closure.endsAt,
    );
  if (!isDayAlone) return false;
  if (alert.statedClosure) return alert.agencyWide === true;
  // A part of a longer notice is titled for all its days, so its own sentence speaks for it.
  const title = (alert.noticeText && alert.description) || alert.title;
  const stated = { ...alert, title, impactPeriods: undefined };
  return addedClosures(stated, timeZone, agency ?? {}, closure.startsAt).added.some(
    (part) => part.statedClosure && part.agencyWide && part.id === partId(alert.id, day),
  );
}
