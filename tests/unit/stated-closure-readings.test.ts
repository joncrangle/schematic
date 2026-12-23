import { expect, it } from "vitest";
import type { AgencyManifest } from "~/agencies/types";
import { besideLaterLosses } from "~/domain/alerts/laterLosses";
import { datedNotices } from "~/domain/alerts/statedClosures";
import type { GenericAlert } from "~/infrastructure/realtime/gtfsRealtimeDecoder";
import laterLosses from "../fixtures/stated-closures/later-losses.json";
import fixture from "../fixtures/stated-closures/notices.json";

/**
 * Notices as agencies word them, each with everything read from it: first the notice itself, then
 * each day it is dated to. "closed" is a day nothing runs; "read" is a notice whose every closed
 * day was understood. A notice in doubt closes nothing.
 *
 * Add one here when a wording reaches a rule no other notice does.
 */
const TIME_ZONE = "America/New_York";
const local = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TIME_ZONE,
  dateStyle: "short",
  timeStyle: "short",
});
const at = (wall: string) => {
  const utc = Date.parse(`${wall}:00Z`);
  const offset = (time: number) => Date.parse(`${local.format(time).replace(" ", "T")}:00Z`) - time;
  return utc - offset(utc - offset(utc));
};
type Reading = ReturnType<typeof datedNotices>[number];
const hours = ({ startsAt, endsAt }: Reading) =>
  [startsAt, endsAt].map((time) => (time ? local.format(time) : "")).join(" to ");

function describePart(part: Reading) {
  const day = part.id.split("#date-")[1];
  const wholeDay = day && `${day} 00:00 to ${local.format(at(`${day}T00:00`) + 86_400_000)}`;
  return [
    day ?? "notice",
    part.statedClosure && "closed",
    part.agencyWide && "everywhere",
    part.routeIds && `routes ${part.routeIds.join(",")}`,
    part.effect,
    part.sourceFields?.closedDaysRead && "read",
    day && hours(part) !== wholeDay && `from ${hours(part)}`,
  ]
    .filter(Boolean)
    .join(" ");
}

it("reads the closed days of every notice, and none that is in doubt", () => {
  const agencies = fixture.agencies as Record<string, Partial<AgencyManifest>>;
  const readings = fixture.notices.map(({ agency, now, starts, ends, reads: _, ...notice }) => {
    const time = at(now);
    const alert = {
      id: "notice",
      updatedAt: time,
      startsAt: starts ? at(starts) : 0,
      ...(ends ? { endsAt: at(ends) } : {}),
      ...notice,
    } as GenericAlert;
    return datedNotices(alert, TIME_ZONE, agencies[agency], time).map(describePart);
  });

  expect(fixture.notices.map((notice, index) => ({ ...notice, reads: readings[index] }))).toEqual(
    fixture.notices,
  );
}, 30_000);

// A null is a loss that may be in force now, so its notice stays severe. Otherwise it is what the
// notice says beside losses that are all still ahead.
it("tells a loss on later days from one that may be in force", () => {
  const readings = laterLosses.map(({ now, country, beside: _, ...notice }) => {
    const alert = { id: "notice", startsAt: 0, updatedAt: 0, ...notice } as GenericAlert;
    return besideLaterLosses(alert, TIME_ZONE, at(`${now}T12:00`), country) ?? null;
  });

  expect(laterLosses.map((notice, index) => ({ ...notice, beside: readings[index] }))).toEqual(
    laterLosses,
  );
});
