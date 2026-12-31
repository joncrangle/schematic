import { ALL_DAY, openScheduler, type Send } from "../helpers/scheduler-harness";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import type { AgencyAlert, AgencySnapshot } from "~/agencies/types";
import type { PushSubscriptionRecord } from "~/domain/notifications/types";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
  type SubscriptionRepositoryService,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  ALERT_EVALUATION_CRON,
  runEvaluationCycle,
} from "~/services/notifications/ProductionScheduler";
import {
  closedDayClock,
  endedClosureIdentities,
  recordedClosureSnapshot,
} from "~/services/notifications/recordedClosures";
import { makeTestManifest } from "../helpers/agency-fixtures";

/**
 * Runs riders through weeks of changing notices, broken reads and failing push services, and
 * holds every read to what a rider is promised:
 *
 * - each severe notice on a favourite is pushed, once, however often it is read;
 * - an all-clear goes out only for a target the rider was told about, on a complete read, while
 *   nothing severe still stops it;
 * - once everything has ended, nothing the rider was told about is left without an all-clear.
 *
 * Each seed is one repeatable season. The evaluator alone answers every read at once. The
 * Workers scheduler has one query budget for every agency, so it may take a few ticks.
 */

const MINUTE = 60_000;
const START = Date.parse("2026-03-02T00:01:00Z");
/** The last one's source never reads complete, so nothing there can be proved over. */
const AGENCIES = ["north", "south", "patchy"] as const;
type Agency = (typeof AGENCIES)[number];
const LOCALES = ["en-CA", "fr-CA"] as const;
type Locale = (typeof LOCALES)[number];

/** A small repeatable generator, so a failing season fails again. */
function dice(seed: number) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fff_ffff;
    return (state >>> 8) / 0x80_0000;
  };
  return {
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}

interface Follows {
  readonly lines?: readonly Agency[];
  readonly routes?: readonly (readonly [Agency, string])[];
  readonly stations?: readonly Agency[];
}
const favourites = ({ lines = [], routes = [], stations = [] }: Follows) => ({
  favouriteLines: lines.map((agencyId) => ({ agencyId, lineId: "R1" })),
  favouriteSurfaceRoutes: routes.map(([agencyId, routeId]) => ({ agencyId, routeId })),
  favouriteStations: stations.map((agencyId) => ({ agencyId, stationName: "Alder" })),
});
const rider = (
  id: string,
  follows: Follows,
  overrides: Partial<PushSubscriptionRecord> = {},
): PushSubscriptionRecord => ({
  id,
  endpoint: `https://push.example.test/${id}`,
  p256dh: "fictional-key",
  auth: "fictional-auth",
  locale: "en-CA",
  timezone: "UTC",
  ...favourites(follows),
  commuteSchedules: [ALL_DAY],
  createdAt: START,
  updatedAt: START,
  policyRevision: 1,
  ...overrides,
});

/** What the rider whose favourites change moves between. */
const FICKLE: readonly Follows[] = [
  { lines: ["north"] },
  { routes: [["north", "15"]] },
  { stations: ["north"] },
  { lines: ["south"], routes: [["north", "15"]] },
  // The same route and line numbers, at an agency whose notices the rider was never sent.
  { lines: ["south"], routes: [["south", "15"]], stations: ["south"] },
  {
    lines: ["south", "north"],
    routes: [
      ["south", "15"],
      ["north", "99"],
    ],
  },
];
const RIDERS = [
  rider("line", { lines: ["north"] }),
  rider("route", { routes: [["north", "15"]] }),
  rider("both", {
    lines: ["north"],
    routes: [
      ["north", "15"],
      ["north", "99"],
    ],
  }),
  rider("station", { stations: ["north"] }),
  rider("french", { lines: ["north"], routes: [["north", "15"]] }, { locale: "fr-CA" }),
  rider(
    "mornings",
    { routes: [["north", "15"]] },
    { commuteSchedules: [{ ...ALL_DAY, end: "09:00" }] },
  ),
  rider(
    "nights",
    { lines: ["north"] },
    {
      commuteSchedules: [
        { ...ALL_DAY, start: "20:00", end: "06:00" },
        { ...ALL_DAY, id: "off", enabled: false },
        { ...ALL_DAY, id: "never", days: [] },
      ],
    },
  ),
  rider("abroad", { lines: ["south", "patchy"], routes: [["north", "99"]] }),
  rider("patchy", { lines: ["patchy"], stations: ["patchy"] }),
  rider("fickle", FICKLE[0]!),
  rider("switcher", { lines: ["north"], routes: [["south", "15"]] }),
];

type Target = Pick<
  AgencyAlert,
  "scope" | "affectedLineIds" | "affectedRouteIds" | "affectedStations"
>;
const alder = [{ stationId: "alder", stationName: "Alder" }];
const NETWORK: Target = { scope: "network" };
const TARGETS: readonly Target[] = [
  { scope: "line", affectedLineIds: ["R1"] },
  { scope: "line", affectedLineIds: ["R1"] },
  { scope: "route", affectedRouteIds: ["15"] },
  { scope: "route", affectedRouteIds: ["15"] },
  { scope: "route", affectedRouteIds: ["99"] },
  { scope: "route", affectedRouteIds: ["7", "99", "15"] },
  { scope: "line", affectedLineIds: ["R2", "R1"] },
  { scope: "station", affectedLineIds: ["R1"], affectedStations: alder },
  { scope: "station", affectedStations: alder },
  NETWORK,
];
const TRIPS: readonly Target[] = [
  { scope: "trip", affectedRouteIds: ["15"] },
  { scope: "trip", affectedLineIds: ["R1"] },
];

/** Stated notices, ones only a rule rates severe, and ones about single trips push apart. */
type Kind = "stated" | "raised" | "trip";

interface Notice {
  readonly agency: Agency;
  /** The published ID, which an operator may change while the notice stands. */
  readonly id: string;
  /** What the notice is, whatever its ID, wording or target become. */
  readonly root: number;
  readonly kind: Kind;
  /** Whether the source declares which incident this is. */
  readonly isDeclared: boolean;
  /** Whether it comes from the source that rates every notice severe for display. */
  readonly isPartialSource: boolean;
  readonly target: Target;
  readonly wording: number;
  readonly severe: boolean;
  /** A closed day the manifest records, which the clock alone starts and ends. */
  readonly recorded?: AgencyAlert;
  /** The published ID of the notice this one is folded into. */
  readonly mergedInto?: string;
}

/** An agency whose manifest records these days of March as closed. */
const manifestOf = (id: Agency, days: readonly number[]) => ({
  ...makeTestManifest(),
  id,
  timezone: "UTC",
  ...(days.length > 0
    ? {
        alertInterpretation: {
          statedClosures: days.map((day) => ({
            date: `2026-03-0${day}`,
            text: "No buses run.",
            url: "https://example.test/closed",
          })),
        },
      }
    : {}),
});
type Manifests = ReadonlyMap<Agency, ReturnType<typeof manifestOf>>;

/** The closed days under way, whatever else can be read. */
const closuresAt = (manifests: Manifests, now: number) =>
  [...manifests.values()].flatMap((manifest) =>
    (recordedClosureSnapshot(manifest, undefined, now)?.alerts ?? []).flatMap(
      (recorded): Notice[] =>
        recorded.lifecycle === "active"
          ? [
              {
                agency: manifest.id,
                id: recorded.id,
                root: recorded.startsAt,
                kind: "stated",
                isDeclared: true,
                isPartialSource: false,
                target: NETWORK,
                wording: 0,
                severe: true,
                recorded,
              },
            ]
          : [],
    ),
  );

const alertOf = (
  { agency, id, root, kind, isDeclared, isPartialSource, target, wording, severe }: Notice,
  mergedAlertIds: readonly string[],
  locale: Locale,
  isPartialRead: boolean,
  now: number,
): AgencyAlert => ({
  id,
  kind: severe ? "suspension" : "delay",
  severity: severe ? "severe" : "degraded",
  lifecycle: "active",
  title: `${locale === "fr-CA" ? "Avis" : "Notice"} worded ${wording}.`,
  startsAt: START,
  updatedAt: now,
  ...target,
  ...(kind === "raised" && severe ? { raisedFrom: "degraded" as const } : {}),
  ...(isDeclared ? { incidentIdentity: { namespace: agency, value: `${root}` } } : {}),
  ...(mergedAlertIds.length > 0 ? { mergedAlertIds } : {}),
  ...(isPartialRead && isPartialSource ? { partialSourceOnly: true } : {}),
});

/** The incident a push is about: declared ones outlive their wording. */
const incidentOf = ({ isDeclared, root, wording }: Notice) =>
  isDeclared ? `root ${root}` : `wording ${wording}`;

const follows = (sub: PushSubscriptionRecord, agency: Agency) =>
  [...sub.favouriteLines, ...sub.favouriteSurfaceRoutes, ...sub.favouriteStations].some(
    ({ agencyId }) => agencyId === agency,
  );

/** What an all-clear for this rider's copy of a notice names, or nothing if it isn't theirs. */
function reached(sub: PushSubscriptionRecord, { agency, target }: Notice): string | undefined {
  const here = <T extends { readonly agencyId: string }>(list: readonly T[]) =>
    list.filter((favourite) => favourite.agencyId === agency);
  const [lines, routes, stations] = [
    here(sub.favouriteLines),
    here(sub.favouriteSurfaceRoutes),
    here(sub.favouriteStations),
  ];
  if (target.scope === "network")
    return lines.length + routes.length + stations.length > 0 ? "generic" : undefined;
  if (lines.some((line) => target.affectedLineIds?.includes(line.lineId))) return "line R1";
  if (target.affectedStations && stations.length > 0)
    return target.affectedLineIds ? "line R1" : "generic";
  const route = routes.find(({ routeId }) => target.affectedRouteIds?.includes(routeId));
  return route && `route ${route.routeId}`;
}

/** Whether a severe notice makes an all-clear for this target false. */
function contradicts(sub: PushSubscriptionRecord, notice: Notice, target: string, kind: Kind) {
  // Extra pushes never wait on each other's notices.
  if (kind === "raised" ? notice.kind === "trip" : kind === "trip" && notice.kind === "raised")
    return false;
  const its = reached(sub, notice);
  return its !== undefined && (its === target || its === "generic" || target === "generic");
}

/** Whether the rider's one commute window is open at this hour of the day. */
function isAwake(sub: PushSubscriptionRecord, now: number) {
  const time = new Date(now).toISOString().slice(11, 16);
  const { start, end } = sub.commuteSchedules[0]!;
  return start <= end ? time >= start && time <= end : time >= start || time <= end;
}

type ReadKind = "complete" | "partial" | "stale" | "empty";

interface Push {
  readonly rider: string;
  readonly isAlert: boolean;
  readonly agency: Agency;
  readonly target: string;
  readonly alertId: string;
  readonly title: string;
}

/** What one rider has been told about one agency, and is still owed. */
class Told {
  /** Incidents that must not push again. "maybe" ones may, since the run may have missed a change. */
  readonly seen = new Map<string, "told" | "maybe">();
  /** Targets still owed an all-clear, or for which one may or may not come. */
  readonly open = new Map<string, "owed" | "maybe">();
  /** The notices pushed for each target since its last all-clear. */
  readonly roots = new Map<string, Set<number>>();
  /** All-clears a target may still repeat when a query budget sends its notices' ones apart. */
  readonly spare = new Map<string, number>();
  /** How many reads in a row have listed an incident without its push. */
  readonly waiting = new Map<string, number>();
  readonly missingSince = new Map<string, number>();

  loosen() {
    for (const incident of this.seen.keys()) this.seen.set(incident, "maybe");
    for (const target of this.open.keys()) this.open.set(target, "maybe");
  }
}

/** A rider who comes back after losing a subscription has a new one, numbered after the name. */
const nameOf = ({ id }: { readonly id: string }) => id.split("~")[0]!;

interface Driver {
  readonly repository: SubscriptionRepositoryService;
  /** Reads every agency once, as published now. */
  readonly tick: (now: number) => Promise<void>;
  /** Reads a severe notice may be listed before its push is late. */
  readonly patience: number;
}
type Read = (agency: Agency, locale: Locale) => AgencySnapshot;
type OpenDriver = (read: Read, send: Send, manifests: Manifests) => Promise<Driver>;

/** The evaluator alone, over the in-memory ledger. */
const direct: OpenDriver = async (read, send, manifests) => {
  const { repository, evaluator } = await openScheduler({
    agencies: [],
    read: () => ({}),
    send,
    repository: await Effect.runPromise(
      SubscriptionRepository.pipe(
        Effect.provide(createMemorySubscriptionRepository({ now: () => Date.now() })),
      ),
    ),
  });
  return {
    repository,
    patience: 0,
    tick: async (now) => {
      for (const agency of AGENCIES)
        for (const locale of LOCALES)
          await Effect.runPromise(
            evaluator.evaluateAndDispatch(
              recordedClosureSnapshot(manifests.get(agency)!, read(agency, locale), now)!,
              now,
              {
                locale,
                endedClosures: endedClosureIdentities(manifests.get(agency)!, now),
                closedDayToday: closedDayClock(manifests.get(agency)!, now),
              },
            ),
          );
    },
  };
};

/** The Workers scheduler over the SQL ledger, with its lease and query budget. */
const workers: OpenDriver = async (read, send, manifests) => {
  const { repository } = await openScheduler({
    agencies: AGENCIES,
    manifests: Object.fromEntries(manifests),
    read: (agency, locale) => read(agency as Agency, locale as Locale),
    send,
  });
  return {
    repository,
    patience: 3,
    tick: (now) =>
      runEvaluationCycle({
        cron: ALERT_EVALUATION_CRON,
        scheduledTime: now,
        onAggregate: "swallow+debug",
      }),
  };
};

async function season(seed: number, reads: number, openDriver: OpenDriver) {
  const { chance, pick } = dice(seed);
  const manifests: Manifests = new Map([
    ["north", manifestOf("north", pick([[], [3], [3, 4], [3, 5], [4, 5]]))],
    ["south", manifestOf("south", [])],
    ["patchy", manifestOf("patchy", pick([[3], [3, 4], [4]]))],
  ]);
  const broken: string[] = [];
  /** Every read so far, which a failing season prints the end of. */
  const timeline: string[] = [];
  let accepted: Push[] = [];
  let outage:
    | { readonly rider: string; readonly statusCode: number; readonly until: number }
    | undefined;
  let notices: readonly Notice[] = [];
  const kinds = new Map<Agency, ReadKind>();
  // Above every route number, so no wording names a route by accident.
  let count = 1000;
  const everPublished = new Map<string, Notice>();
  const targetsOf = new Map<number, Set<Target>>();
  const riders = new Map(RIDERS.map((sub) => [sub.id, sub]));
  const told = new Map(
    RIDERS.map(({ id }) => [id, new Map(AGENCIES.map((agency) => [agency, new Told()]))]),
  );
  const toldOf = (id: string, agency: Agency) => told.get(id)!.get(agency)!;

  const send: Send = (sub, { title, data }) => {
    const id = nameOf(sub);
    if (outage?.rider === id)
      return {
        success: false,
        statusCode: outage.statusCode,
        expired: outage.statusCode === 410,
      };
    accepted.push({
      rider: id,
      isAlert: title.startsWith("🚨"),
      agency: data!.agencyId as Agency,
      target: data?.lineId
        ? `line ${data.lineId}`
        : data?.routeId
          ? `route ${data.routeId}`
          : "generic",
      alertId: data?.alertId ?? "",
      title,
    });
  };

  const read: Read = (agency, locale) => {
    const kind = kinds.get(agency)!;
    const isPartial = kind === "partial";
    const closed = notices.flatMap((notice) =>
      notice.agency === agency && notice.recorded ? [notice.recorded] : [],
    );
    const listed =
      kind === "empty"
        ? []
        : notices.filter((notice) => notice.agency === agency && !notice.recorded);
    return {
      agencyId: agency,
      generatedAt: Date.now(),
      freshness: kind === "complete" ? "live" : "stale",
      ...(isPartial ? { partialRead: true } : {}),
      ...(isPartial && agency === "patchy" ? { partialCoverage: true } : {}),
      ...(kind === "empty" ? { emptyBoard: true } : {}),
      alerts: listed
        .filter((notice) => !notice.mergedInto)
        .map((notice) =>
          alertOf(
            notice,
            listed.filter(({ mergedInto }) => mergedInto === notice.id).map(({ id }) => id),
            locale,
            isPartial,
            Date.now(),
          ),
        )
        .concat(closed),
    };
  };
  const { repository, tick, patience } = await openDriver(read, send, manifests);
  const run = <T>(effect: Effect.Effect<T, unknown>) => Effect.runPromise(effect);
  for (const sub of RIDERS) await run(repository.upsertSubscription(sub));

  /** The operator's next edition: notices end, ease, worsen, merge, change wording, target or ID. */
  const publish = () => {
    const next = notices.flatMap((notice): Notice[] => {
      const { kind, recorded } = notice;
      if (recorded) return [];
      if (chance(0.15)) return [];
      if (chance(0.12)) return [{ ...notice, severe: !notice.severe }];
      if (chance(0.08)) return [{ ...notice, wording: (count += 1) }];
      if (chance(0.08))
        return [
          { ...notice, target: pick(kind === "trip" ? TRIPS : TARGETS), wording: (count += 1) },
        ];
      if (chance(0.08)) return [{ ...notice, id: `n${(count += 1)}` }];
      return [notice];
    });
    if (chance(0.5) && next.length < 6) {
      count += 1;
      const kind = pick<Kind>(["stated", "stated", "stated", "raised", "trip"]);
      next.push({
        agency: pick(["north", "north", "south", "patchy"]),
        id: `n${count}`,
        root: count,
        kind,
        isDeclared: chance(0.3),
        isPartialSource: chance(0.15),
        target: pick(kind === "trip" ? TRIPS : TARGETS),
        wording: count,
        severe: chance(0.8),
      });
    }
    // A feed folds alike notices into one, until their targets or ratings part.
    const canFold = (into: Notice | undefined, notice: Notice) =>
      into !== undefined &&
      into.mergedInto === undefined &&
      into.agency === notice.agency &&
      into.target === notice.target &&
      into.kind === "stated" &&
      notice.kind === "stated" &&
      into.severe === notice.severe &&
      into.isPartialSource === notice.isPartialSource;
    const folded = next.map((notice): Notice => {
      const current = next.find(({ id }) => id === notice.mergedInto);
      if (canFold(current, notice) && chance(0.9)) return notice;
      const isHost = next.some(({ mergedInto }) => mergedInto === notice.id);
      const into = next.find((other) => other !== notice && canFold(other, notice));
      return {
        ...notice,
        mergedInto: into && !isHost && into.root < notice.root && chance(0.5) ? into.id : undefined,
      };
    });
    const hosts = new Set(folded.filter(({ mergedInto }) => !mergedInto).map(({ id }) => id));
    return folded.map((notice) =>
      notice.mergedInto && !hosts.has(notice.mergedInto)
        ? { ...notice, mergedInto: undefined }
        : notice,
    );
  };

  /** Checks one tick's pushes, then what they leave each rider owed. */
  const check = (tickNumber: number, now: number, unreachable: ReadonlySet<string>) => {
    const severeIn = (agency: Agency) =>
      notices.filter((notice) => notice.agency === agency && notice.severe);
    for (const { rider: id, isAlert, agency, target, alertId, title } of accepted) {
      const fail = (rule: string) =>
        broken.push(
          `tick ${tickNumber}, ${id}: ${rule} (${agency} ${target}, ${alertId}, ${title})`,
        );
      const sub = riders.get(id)!;
      const notice = everPublished.get(alertId)!;
      const rows = toldOf(id, agency);
      const key = `${notice.kind} ${target}`;
      if (isAlert) {
        const wording = Number(/worded (\d+)/.exec(title)?.[1]);
        const incident = incidentOf({ ...notice, wording });
        if (rows.seen.get(incident) === "told") fail("repeated alert");
        const current = severeIn(agency).find((one) => incidentOf(one) === incident);
        if (kinds.get(agency) === "partial" && notice.isPartialSource)
          fail("alert from a source that cannot push");
        // A late push for a notice that has eased or moved elsewhere leaves it free to return.
        if (current && reached(sub, current)) rows.seen.set(incident, "told");
        // Only a stated notice's all-clear is promised.
        rows.open.set(key, notice.kind === "stated" ? "owed" : "maybe");
        rows.roots.set(key, (rows.roots.get(key) ?? new Set()).add(notice.root));
        continue;
      }
      if (kinds.get(agency) !== "complete") {
        if (!notice.recorded) fail("all-clear on an incomplete read");
        else if (/Resumed|rétabli/u.test(title)) fail("all-clear that vouches for unread sources");
        // A long absence retires patchy's other pushes.
        if (
          agency !== "patchy" &&
          [...rows.open].some(([other, state]) => other !== key && state === "owed")
        )
          fail("closed day's all-clear before an earlier push's");
      }
      // An empty board hides every notice but a closed day.
      const shown = severeIn(agency).filter((one) => kinds.get(agency) !== "empty" || one.recorded);
      if (shown.some((one) => contradicts(sub, one, target, notice.kind)))
        fail("all-clear while severe");
      const pushed = rows.roots.get(key)?.size ?? 0;
      const spare = rows.spare.get(key) ?? 0;
      if (pushed === 0) {
        // Also fails on an accepted repeat: a rider who changes language between two notices on one
        // route can get its all-clear twice. Closing the older row early could lose an all-clear.
        if (spare === 0) fail("all-clear for nothing told");
        rows.spare.set(key, spare - 1);
        continue;
      }
      if (patience > 0) rows.spare.set(key, spare + pushed - 1);
      rows.open.delete(key);
      // A closed day clears by the clock, ahead of network notices still waiting on delays.
      if (notice.recorded) {
        const others = [...rows.roots.get(key)!].filter((root) => root < START);
        rows.roots.set(key, new Set(others));
        if (others.length > 0) rows.open.set(key, "maybe");
        continue;
      }
      // An incident told under two targets is over at both.
      for (const [other, roots] of rows.roots)
        if (notice.isDeclared && roots.has(notice.root) && rows.open.has(other))
          rows.open.set(other, "maybe");
      // A notice that moved between targets waits out delays here, then clears this one itself.
      rows.roots.set(
        key,
        new Set([...rows.roots.get(key)!].filter((root) => targetsOf.get(root)!.size > 1)),
      );
      // One all-clear answers every push about its target, a trip's included.
      if (notice.kind !== "raised")
        for (const kind of ["stated", "trip"]) rows.open.delete(`${kind} ${target}`);
    }
    for (const [id, sub] of riders)
      for (const agency of AGENCIES) {
        const kind = kinds.get(agency)!;
        const rows = toldOf(id, agency);
        const closed = new Set(
          severeIn(agency).flatMap((one) => (one.recorded ? incidentOf(one) : [])),
        );
        // A returning notice is new after a board that is never empty read empty.
        if (kind === "empty") {
          if (patience > 0) rows.loosen();
          else
            for (const incident of rows.seen.keys())
              if (!closed.has(incident)) rows.seen.delete(incident);
        }
        // A closed day needs no feed.
        const severe = severeIn(agency).filter(
          (notice) =>
            !notice.mergedInto && (kind === "complete" || kind === "partial" || notice.recorded),
        );
        const listed = new Set(severe.map(incidentOf));
        for (const incident of rows.seen.keys()) {
          if (listed.has(incident)) rows.missingSince.delete(incident);
          else if (kind === "complete") {
            if (patience === 0) rows.seen.delete(incident);
            else rows.seen.set(incident, "maybe");
          } else if (agency === "patchy" && kind === "partial") rows.seen.set(incident, "maybe");
        }
        if (kind === "complete") {
          // An incident that ends while the window is shut closes without a push.
          for (const key of rows.open.keys())
            if (
              !isAwake(sub, now) &&
              // A closed day's all-clear waits for the window.
              ![...(rows.roots.get(key) ?? [])].some((root) => root > START) &&
              !severe.some((notice) => `${notice.kind} ${reached(sub, notice)}` === key)
            )
              rows.open.set(key, "maybe");
        }
        for (const incident of rows.waiting.keys())
          if (!listed.has(incident)) rows.waiting.delete(incident);
        if (!isAwake(sub, now) || unreachable.has(id)) continue;
        for (const notice of severe) {
          const incident = incidentOf(notice);
          if (!reached(sub, notice) || rows.seen.has(incident)) continue;
          if (kind === "partial" && notice.isPartialSource) continue;
          const waited = (rows.waiting.get(incident) ?? 0) + 1;
          rows.waiting.set(incident, waited);
          // A budget serves raised and trip notices last, and a refused one waits two minutes.
          const slack = notice.kind === "stated" ? 0 : Math.max(1, patience * 2);
          if (waited > patience + slack) {
            broken.push(
              `tick ${tickNumber}, ${id}: severe ${notice.kind} notice not pushed (${agency} ${notice.id})`,
            );
            rows.seen.set(incident, "maybe");
          }
        }
      }
  };

  // The last ticks are quiet: everything has ended and every push service answers.
  const QUIET_TICKS = patience === 0 ? 6 : 40;
  for (let tickNumber = 0; tickNumber < reads + QUIET_TICKS; tickNumber += 1) {
    const isQuiet = tickNumber >= reads;
    const gap = isQuiet ? (patience === 0 ? 300 : 61) : pick([1, 2, 10, 45, 180]);
    const now = Date.now() + gap * MINUTE;
    vi.setSystemTime(now);
    if (outage && (isQuiet || outage.until <= now)) outage = undefined;
    if (!isQuiet && !outage && chance(0.12))
      outage = {
        rider: pick(RIDERS).id,
        statusCode: pick([503, 0, 429, 403, 410]),
        until: now + pick([5, 60, 300]) * MINUTE,
      };
    if (chance(0.06)) {
      const changed =
        pick(["fickle", "switcher"]) === "fickle"
          ? { ...riders.get("fickle")!, ...favourites(pick(FICKLE)) }
          : { ...riders.get("switcher")!, locale: pick(LOCALES) };
      const next = { ...changed, policyRevision: changed.policyRevision! + 1, updatedAt: now };
      riders.set(nameOf(next), next);
      for (const rows of told.get(nameOf(next))!.values()) rows.loosen();
      await run(repository.upsertSubscription(next));
    }
    notices = [...(isQuiet ? [] : publish()), ...closuresAt(manifests, now)];
    for (const notice of notices) {
      everPublished.set(notice.id, notice);
      targetsOf.set(
        notice.root,
        (targetsOf.get(notice.root) ?? new Set<Target>()).add(notice.target),
      );
    }
    for (const agency of AGENCIES)
      kinds.set(
        agency,
        agency === "patchy"
          ? "partial"
          : isQuiet
            ? "complete"
            : pick(["complete", "complete", "complete", "partial", "stale", "empty"]),
      );
    const stored = new Map(
      (await run(repository.getActiveSubscriptions())).map((sub) => [nameOf(sub), sub]),
    );
    // A push service that disowned a rider's endpoint ends the subscription, until they return.
    for (const [id, sub] of riders)
      if (!stored.has(id)) {
        for (const agency of AGENCIES) told.get(id)!.set(agency, new Told());
        const back = { ...sub, id: `${id}~${now}`, endpoint: `${sub.endpoint}~`, updatedAt: now };
        riders.set(id, back);
        await run(repository.upsertSubscription(back));
      }
    const unreachable = new Set(
      [...riders.keys()].filter(
        (id) => outage?.rider === id || (stored.get(id)?.pushRetryAt ?? 0) > now,
      ),
    );
    accepted = [];
    await tick(now);
    timeline.push(
      `read ${tickNumber}, ${new Date(now).toISOString()}`,
      `  agencies: ${[...kinds].map((entry) => entry.join(" ")).join(", ")}`,
      ...(outage ? [`  refusing: ${outage.rider} with ${outage.statusCode}`] : []),
      ...notices.map((notice) => `  listed: ${JSON.stringify(notice)}`),
      ...accepted.map((push) => `  sent: ${JSON.stringify(push)}`),
    );
    check(tickNumber, now, unreachable);
    if (broken.length > 0) return { broken, timeline };
  }
  for (const [id, sub] of riders)
    for (const agency of AGENCIES) {
      if (agency !== "patchy")
        for (const [target, state] of toldOf(id, agency).open)
          if (state === "owed") broken.push(`end, ${id}: ${agency} ${target} never cleared`);
      const rows = (await run(repository.getDeliveriesForSubscriptions(agency, [sub.id]))).filter(
        // Only the daily cleanup ends an unsent push whose source is never proved over, or
        // whose agency the rider has left.
        ({ status }) => status !== "push_owed" || (agency !== "patchy" && follows(sub, agency)),
      );
      if (rows.length > 0)
        broken.push(`end, ${id}: ${agency} rows left open ${JSON.stringify(rows)}`);
    }
  return { broken, timeline };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
});
/** A few fixed seasons on every run. For a long search, SEASONS sets how many and SEASON_FROM the first. */
const from = Number(process.env.SEASON_FROM ?? 1);
const seedsOf = (few: number) =>
  Array.from({ length: Number(process.env.SEASONS ?? few) }, (_, index) => from + index);

async function expectKept(played: ReturnType<typeof season>) {
  const { broken, timeline } = await played;
  expect(broken, timeline.slice(-60).join("\n")).toEqual([]);
}

describe("a season of notices", { timeout: 60_000 }, () => {
  it.each(seedsOf(2))("keeps every promise to riders in season %i", (seed) =>
    expectKept(season(seed, 200, direct)),
  );

  it.each(seedsOf(1))("keeps every promise within a Workers query budget in season %i", (seed) =>
    expectKept(season(seed, 150, workers)),
  );
});
