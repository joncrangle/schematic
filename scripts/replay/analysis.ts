import { listedAt, snapshotAt } from "./fixtures";
import {
  DAY,
  HOUR,
  MINUTE,
  type Cadence,
  type Listing,
  type Locale,
  type Outcome,
  type Send,
  type Sequence,
} from "./model";

/** An accepted push: the push service took it. */
export const accepted = (send: Send) => send.status >= 200 && send.status < 300;

export interface Spell {
  agencyId: string;
  notice: number;
  from: number;
  to: number;
}

/** The stretches when a notice is listed severe and active, by notice, copies merged. */
export function spellsOf(seq: Sequence): Spell[] {
  const spells: Spell[] = [];
  const byNotice = new Map<string, Listing[]>();
  for (const listing of seq.listings) {
    if (listing.severity !== "severe" || listing.lifecycle !== "active") continue;
    const key = `${listing.agencyId}|${listing.notice}`;
    byNotice.set(key, [...(byNotice.get(key) ?? []), listing]);
  }
  for (const [key, listings] of byNotice) {
    const [agencyId, notice] = key.split("|") as [string, string];
    const sorted = [...listings].sort((a, b) => a.from - b.from);
    let current: Spell | undefined;
    for (const listing of sorted) {
      if (current && listing.from <= current.to) current.to = Math.max(current.to, listing.to);
      else {
        current = { agencyId, notice: Number(notice), from: listing.from, to: listing.to };
        spells.push(current);
      }
    }
  }
  return spells;
}

/** How long after a stretch ends a push still belongs to it. */
export const STRETCH_GRACE = 20 * MINUTE;

/** The spell a push belongs to: the one it falls in, else the last one before it. */
export function spellFor(spells: readonly Spell[], agencyId: string, notice: number, t: number) {
  const mine = spells.filter((s) => s.agencyId === agencyId && s.notice === notice);
  return (
    mine.find((s) => s.from <= t && t < s.to) ??
    mine.find(
      (s) =>
        s.from <= t &&
        t < s.to + STRETCH_GRACE &&
        !mine.some((n) => n.from <= t && n.from > s.from),
    ) ??
    [...mine].reverse().find((s) => s.from <= t) ??
    mine[0]
  );
}

/** Where a stretch's own events end: its grace, or the next stretch of the notice. */
export function stretchEnd(spells: readonly Spell[], spell: Spell): number {
  const next = spells
    .filter(
      (s) => s.agencyId === spell.agencyId && s.notice === spell.notice && s.from > spell.from,
    )
    .reduce((soonest, s) => Math.min(soonest, s.from), Infinity);
  return Math.min(spell.to + STRETCH_GRACE, next);
}

/** Whether a run of this cron polls an agency whose sources have this cadence. */
const polls = (cron: string, cadence: Cadence) =>
  cron === "cycle" || cadence === "mixed" || cron === (cadence === "fast" ? "fast" : "slow");

/** What one side did, indexed for the questions the metrics ask. */
export class SideFacts {
  readonly byRider = new Map<string, Send[]>();
  readonly active: Send[];
  readonly recovery: Send[];

  constructor(
    readonly seq: Sequence,
    readonly outcome: Outcome,
  ) {
    for (const send of outcome.sends)
      this.byRider.set(send.rider, [...(this.byRider.get(send.rider) ?? []), send]);
    this.active = outcome.sends.filter((s) => s.phase === "active" && accepted(s));
    this.recovery = outcome.sends.filter((s) => s.phase === "recovery" && accepted(s));
  }

  failed(rider: string, from: number, to: number, only?: (send: Send) => boolean) {
    return (this.byRider.get(rider) ?? []).some(
      (s) => !accepted(s) && s.t >= from && s.t <= to && (only?.(s) ?? true),
    );
  }

  readsIn(agencyId: string, from: number, to: number): number {
    return this.outcome.reads.filter((r) => r.agencyId === agencyId && r.t >= from && r.t < to)
      .length;
  }

  /** A run that polls an agency of this cadence was live at `t`. */
  private runPolling(t: number, cadence: Cadence) {
    return this.outcome.runs.filter(
      (run) => run.t <= t && t <= run.t + run.durationMs && polls(run.cron, cadence),
    );
  }

  /** A run polling this agency spent its whole query budget in the window. */
  cutIn(from: number, to: number, cadence: Cadence): boolean {
    return this.outcome.budgetCuts.some(
      (t) => t >= from && t <= to && this.runPolling(t, cadence).length > 0,
    );
  }

  /** A tick that would have polled this agency lost the lease in the window. */
  skippedIn(from: number, to: number, cadence: Cadence): boolean {
    return this.outcome.runs.some(
      (run) => run.skipped && run.t >= from && run.t <= to && polls(run.cron, cadence),
    );
  }

  /** The latest read of an agency's feed in a language at or before `t`. */
  readBefore(agencyId: string, locale: Locale, t: number) {
    let found: Outcome["reads"][number] | undefined;
    for (const read of this.outcome.reads)
      if (
        read.agencyId === agencyId &&
        read.locale === locale &&
        read.t <= t &&
        (!found || read.t >= found.t)
      )
        found = read;
    return found;
  }
}

/** Where a rider's language stood at a time, with the script's changes applied. */
export function localeAt(seq: Sequence, rider: string, t: number): Locale {
  let locale = seq.riders.find((r) => r.id === rider)?.locale ?? "en-CA";
  for (const event of seq.events)
    if (event.kind === "rider" && event.rider === rider && event.t <= t && event.patch.locale)
      locale = event.patch.locale;
  return locale;
}

/** The rider's favourites at a time. */
export function riderAt(seq: Sequence, rider: string, t: number) {
  let spec = seq.riders.find((r) => r.id === rider)!;
  for (const event of seq.events)
    if (event.kind === "rider" && event.rider === rider && event.t <= t)
      spec = { ...spec, ...event.patch };
  return spec;
}

/** Whether a line or route notice, which no stop bounds, covers one of the rider's followed stations. */
function closesFollowedStation(
  seq: Sequence,
  listing: Pick<Listing, "agencyId" | "scope" | "lines" | "routes">,
  rider: string,
  t: number,
): boolean {
  if (listing.scope !== "line" && listing.scope !== "route") return false;
  const agency = seq.agencies.find((a) => a.id === listing.agencyId);
  if (!agency) return false;
  const ids = [...(listing.lines ?? []), ...(listing.routes ?? [])];
  const followed = riderAt(seq, rider, t).stations.filter((f) => f.agencyId === agency.id);
  return agency.stations.some((station) => {
    if (!followed.some((f) => f.stationName === station.name)) return false;
    const served = [
      ...station.lines,
      ...station.boardingRoutes,
      ...station.boardingRoutes.map((route) => agency.routeLineMap[route]),
    ];
    return ids.some(
      (id) => served.includes(id) || station.lines.includes(agency.routeLineMap[id] ?? ""),
    );
  });
}

/** Whether a listed notice reaches what an all-clear speaks for. Own definitions, not the code under test's. */
export function reaches(
  seq: Sequence,
  listing: Listing,
  target: string,
  rider: string,
  t: number,
): boolean {
  const agency = seq.agencies.find((a) => a.id === listing.agencyId);
  if (!agency) return false;
  const stationsOn = (kind: string, id: string) =>
    agency.stations.filter((station) =>
      kind === "line"
        ? station.lines.includes(id) ||
          station.boardingRoutes.some((r) => agency.routeLineMap[r] === id)
        : station.boardingRoutes.includes(id),
    );
  // A network-wide notice reaches every line, route and station.
  if (listing.scope === "network") return true;
  const at = new Set(listing.stations ?? []);
  const hit = (kind: string, id: string) =>
    (kind === "line" ? listing.lines?.includes(id) : listing.routes?.includes(id)) ||
    stationsOn(kind, id).some((station) => at.has(station.id));
  if (target !== "-") {
    const [kind, id] = target.split(":") as [string, string];
    return Boolean(hit(kind, id));
  }
  const favourites = riderAt(seq, rider, t);
  return (
    closesFollowedStation(seq, listing, rider, t) ||
    favourites.lines.some((f) => f.agencyId === agency.id && hit("line", f.lineId)) ||
    favourites.routes.some((f) => f.agencyId === agency.id && hit("route", f.routeId)) ||
    favourites.stations.some(
      (f) =>
        f.agencyId === agency.id &&
        agency.stations.some((s) => s.name === f.stationName && at.has(s.id)),
    )
  );
}

/** An all-clear that went out while the read it came from still listed a severe notice on its target. */
export function isFalseAllClear(seq: Sequence, facts: SideFacts, send: Send): boolean {
  // The product's hold speaks only for what the rider still follows.
  if (!targetFollowed(seq, send, send.t)) return false;
  const read = facts.readBefore(send.agencyId, localeAt(seq, send.rider, send.t), send.t);
  if (!read) return false;
  // An empty-source read omits what the standing feed still publishes, so judge the timeline.
  const published =
    read.mode === "empty-source"
      ? listedAt(seq, send.agencyId, read.t)
      : snapshotAt(seq, send.agencyId, read.locale, read.t).listed;
  return published.some(
    (l) =>
      l.severity === "severe" &&
      l.lifecycle === "active" &&
      reaches(seq, l, send.target, send.rider, read.t),
  );
}

/** Why a push never arrived or arrived late: the first cause that fits, in a fixed order. */
export type Cause =
  | "wording"
  | "backoff"
  | "rateLimit"
  | "budget"
  | "skipped"
  | "left"
  | "sameKey"
  | "hold"
  | "unexplained";

export const CAUSES: readonly Cause[] = [
  "wording",
  "backoff",
  "rateLimit",
  "budget",
  "skipped",
  "left",
  "sameKey",
  "hold",
  "unexplained",
];

/** How far either side of its opportunity a run's own events can fall: feeds and sends take time. */
const SLACK = 5 * MINUTE;
/** A refusal backs a rider off for up to an hour. */
const BACKOFF_LOOKBACK = HOUR + 10 * MINUTE;

/** One lost or late push: its rider and agency, its stretch, and when main sent it. */
export interface Window {
  rider: string;
  agencyId: string;
  cadence: Cadence;
  notice: number;
  /** The stretch's bounds: reads and newer wordings are judged across all of it. */
  from: number;
  to: number;
  /** When main sent the push. */
  due: number;
  /** When head finally sent it, for a late push. */
  until?: number;
}

/**
 * The span in which something could have stopped head sending: from just before main's push
 * to head's next read of the agency (or head's late push) and the time that run takes.
 * Anything outside it, in a long stretch, cannot excuse the loss.
 */
export function opportunity(head: SideFacts, w: Window): { from: number; to: number } {
  if (w.until !== undefined) return { from: w.due - SLACK, to: w.until };
  const next = head.outcome.reads
    .filter((r) => r.agencyId === w.agencyId && r.t >= w.due - MINUTE && r.t <= w.to)
    .reduce((soonest, r) => Math.min(soonest, r.t), Infinity);
  return { from: w.due - SLACK, to: Math.min(w.to, next + SLACK) };
}

/**
 * Why a push never arrived or arrived late: the first cause that fits, in a fixed order.
 * Each looks only at head's own rider, agency and opportunity, so an unrelated event
 * elsewhere in the stretch or the sequence never excuses a loss.
 */
export function explain(
  head: SideFacts,
  w: Window,
  extra: {
    newerWording?: boolean;
    /** Another notice already held this incident key, before head's opportunity ended. */
    sameKey?: (opportunityEnd: number) => boolean;
    held?: boolean;
  },
): Cause {
  const opp = opportunity(head, w);
  // Retry state is the rider's, so a refusal for any agency can back this one off.
  const refused = (only: (send: Send) => boolean) =>
    head.failed(w.rider, opp.from - BACKOFF_LOOKBACK, opp.to, only);
  if (extra.newerWording) return "wording";
  if (refused((s) => s.status !== 429)) return "backoff";
  if (refused((s) => s.status === 429)) return "rateLimit";
  if (head.cutIn(opp.from, opp.to, w.cadence)) return "budget";
  if (head.skippedIn(opp.from, opp.to, w.cadence)) return "skipped";
  if (head.readsIn(w.agencyId, w.from, w.to) === 0) return "left";
  if (extra.sameKey?.(opp.to)) return "sameKey";
  if (extra.held) return "hold";
  return "unexplained";
}

/** Whether the rider still follows what an all-clear speaks for, as of `t`. */
export function targetFollowed(seq: Sequence, send: Send, t: number): boolean {
  if (send.target === "-") return true;
  const [kind, id] = send.target.split(":") as [string, string];
  const favourites = riderAt(seq, send.rider, t);
  const named =
    kind === "line"
      ? favourites.lines.some((f) => f.agencyId === send.agencyId && f.lineId === id)
      : favourites.routes.some((f) => f.agencyId === send.agencyId && f.routeId === id);
  const target =
    kind === "line"
      ? { scope: "line" as const, lines: [id] }
      : { scope: "route" as const, routes: [id] };
  return named || closesFollowedStation(seq, { agencyId: send.agencyId, ...target }, send.rider, t);
}

export const DAYS = (ms: number) => ms / DAY;
export { listedAt };
