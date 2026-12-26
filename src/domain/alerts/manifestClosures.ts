import type { AgencyManifest, AlertInterpretationConfig } from "~/agencies/types";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import { DEFAULT_UI_LOCALE, type UiLocale } from "~/domain/locale";
import { formatLocaleMessage, getLocaleMessages } from "~/domain/localeMessages";
import { closedDayName } from "./closureEnd";
import { type DatedPart, dayPeriod, localDate, partId } from "./datedSentences";
import { periodsForAlert } from "./periods";
import { addedClosures } from "./statedClosures";

type StatedClosure = NonNullable<AlertInterpretationConfig["statedClosures"]>[number];

export interface ManifestClosure {
  readonly day: number;
  /** Its title as riders of a language read it. The alert keeps the English one, for the rules. */
  readonly titleIn: (locale: UiLocale) => string;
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

/** The day an identity names, ahead of any routes. */
export const recordedClosureDate = ({ value }: { readonly value: string }) => value.slice(0, 10);

/** A closure a manifest records, or a closed day read as one, whose end the clock alone proves. */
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
    const titleIn = (locale: UiLocale) => {
      const { network, routes } = getLocaleMessages(locale).recordedClosure;
      // The operator's words name the routes, which a manifest knows only by id.
      return formatLocaleMessage(routeIds ? routes : network, {
        date: closedDayName(date, locale, "numeric"),
        text,
      });
    };
    return [
      {
        day,
        titleIn,
        alert: {
          ...base,
          incidentIdentity: recordedClosureIdentity(date, routeIds),
          title: titleIn(DEFAULT_UI_LOCALE),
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
  return readsClosed(alert, day, timeZone, agency, closure.startsAt);
}

const isoDate = (day: number) => new Date(day).toISOString().slice(0, 10);

/** The agency's calendar date, as closed days are named. */
export const agencyDate = (now: number, timeZone: string) => isoDate(localDate(now, timeZone));

/** Names a closed day in a delivery row that waits for it. */
export const closedDayId = (date: string) => partId(RECORDED_CLOSURE, Date.parse(date));

/** Whether the date reader, not a rule or an effect, says the whole agency is closed that day. */
function readsClosed(
  alert: DatedPart,
  day: number,
  timeZone: string,
  agency: Partial<AgencyManifest> | undefined,
  now: number,
  isUndeclared = false,
): boolean {
  if (alert.statedClosure) return alert.agencyWide === true;
  // A part of a longer notice is titled for all its days, so its own sentence speaks for it.
  const title = (alert.noticeText && alert.description) || alert.title;
  const stated = { ...alert, title, impactPeriods: undefined };
  return addedClosures(stated, timeZone, agency ?? {}, now, isUndeclared).added.some(
    (part) => part.statedClosure && part.agencyWide && part.id === partId(alert.id, day),
  );
}

/** The date of the one local day an alert is about, undefined when it reaches past it. */
export function onlyDate(
  alert: Pick<GenericAlert, "startsAt" | "endsAt" | "activePeriods">,
  timeZone: string,
): string | undefined {
  const periods = periodsForAlert(alert);
  const first = periods[0]?.startsAt;
  if (!first) return undefined;
  const day = localDate(first, timeZone);
  const whole = dayPeriod({ id: "day", title: "day", startsAt: 0, updatedAt: 0 }, day, timeZone);
  return whole &&
    periods.every(
      ({ startsAt = 0, endsAt = Infinity }) => startsAt >= whole.startsAt && endsAt <= whole.endsAt,
    )
    ? isoDate(day)
    : undefined;
}

/** A service calendar's own row for one date, as in "No Service (12/25/2026)". */
const CALENDAR_CLOSURE = /^no service \((\d{1,2})\/(\d{1,2})\/(\d{4})\)$/iu;

/** The one local day an alert is about, when its words say the whole agency is closed on it. */
export function statedClosedDate(
  alert: DatedPart,
  timeZone: string,
  agency: Partial<AgencyManifest> | undefined,
  isUndeclared: boolean,
): string | undefined {
  const date = onlyDate(alert, timeZone);
  if (date === undefined) return undefined;
  const [, month, dayOfMonth, year] = CALENDAR_CLOSURE.exec(alert.title) ?? [];
  const day = Date.parse(date);
  return (month && day === Date.UTC(+year!, +month - 1, +dayOfMonth!)) ||
    readsClosed(alert, day, timeZone, agency, day, isUndeclared)
    ? date
    : undefined;
}
