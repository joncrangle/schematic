import { makeAgencySpec } from "./fixtures";
import {
  DAY,
  EPOCH,
  HOUR,
  MINUTE,
  SECOND,
  type Cadence,
  type Hosting,
  type Listing,
  type Locale,
  type NetFaultKind,
  type ReadMode,
  type RiderSpec,
  type ScheduleSpec,
  type Sequence,
  type TickCron,
} from "./model";

export const ALL_DAY: ScheduleSpec = { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59" };

export interface NoticeOptions {
  agency: string;
  /** Minutes after the sequence starts. */
  from: number;
  to: number;
  scope?: Listing["scope"];
  lines?: string[];
  routes?: string[];
  stations?: string[];
  severity?: "severe" | "degraded";
  /** Minutes at which the same notice eases to a delay. */
  easeAt?: number;
  /** Minutes at which its wording changes. */
  reviseAt?: number[];
  /** Minutes at which the feed relists it under a new ID. */
  churnAt?: number[];
  /** Re-sent under another target; keeps its ID unless `newId`. */
  retarget?: {
    at: number;
    lines?: string[];
    routes?: string[];
    stations?: string[];
    newId?: boolean;
  };
  /** Extra copies listed at the same time under other IDs. */
  copies?: { from: number; to: number }[];
  /** One copy per date, each with its date in the title. */
  titleDates?: string[];
  /** Other IDs merged into the notice, listed on it for a while. */
  merge?: { id: string; from: number; to: number }[];
  partialOnly?: boolean;
  /** Listed as an upcoming notice instead of an active one. */
  upcoming?: boolean;
}

/** Assembles a sequence. Random generators and hand-written scenarios share it. */
export class SequenceBuilder {
  readonly seq: Sequence;
  private notices = 0;

  constructor(id: string, profile: string, seed: number, index: number) {
    this.seq = {
      id,
      profile,
      seed,
      index,
      hosting: "cloudflare",
      separateIsolates: false,
      feedMs: 500,
      sendMs: 200,
      agencies: [],
      riders: [],
      listings: [],
      netFaults: [],
      readFaults: [],
      slowFeeds: [],
      events: [],
      liveEnd: EPOCH,
    };
  }

  at(minute: number): number {
    return EPOCH + Math.round(minute * MINUTE);
  }

  host(hosting: Hosting, separateIsolates = false): this {
    this.seq.hosting = hosting;
    this.seq.separateIsolates = separateIsolates;
    return this;
  }

  agency(id: string, cadence: Cadence = "fast"): this {
    this.seq.agencies.push(makeAgencySpec(id, cadence));
    return this;
  }

  rider(id: string, options: Partial<Omit<RiderSpec, "id">> = {}): this {
    this.seq.riders.push({
      id,
      locale: "en-CA" as Locale,
      lines: [],
      routes: [],
      stations: [],
      schedules: [ALL_DAY],
      ...options,
    });
    return this;
  }

  /** Lists a notice and returns its number. */
  notice(o: NoticeOptions): number {
    const n = ++this.notices;
    const severity = o.severity ?? "severe";
    const cuts = [
      o.from,
      o.easeAt,
      ...(o.reviseAt ?? []),
      ...(o.churnAt ?? []),
      o.retarget?.at,
      o.to,
    ]
      .filter((m): m is number => m !== undefined && m >= o.from && m <= o.to)
      .sort((a, b) => a - b);
    const bounds = [...new Set(cuts)];
    let id = `N${n}`;
    let rev = 1;
    let target = { lines: o.lines, routes: o.routes, stations: o.stations };
    let churns = 0;
    const scopeOf = (t: typeof target): Listing["scope"] =>
      o.scope ?? (t.stations ? "station" : t.routes ? "route" : t.lines ? "line" : "network");
    for (let i = 0; i + 1 < bounds.length; i++) {
      const start = bounds[i]!;
      if (i > 0) {
        if (o.reviseAt?.includes(start)) rev++;
        if (o.churnAt?.includes(start)) id = `N${n}~${++churns}`;
        if (o.retarget?.at === start) {
          target = {
            lines: o.retarget.lines,
            routes: o.retarget.routes,
            stations: o.retarget.stations,
          };
          if (o.retarget.newId) id = `N${n}~${++churns}`;
        }
      }
      const eased = o.easeAt !== undefined && start >= o.easeAt;
      const listing: Listing = {
        agencyId: o.agency,
        id,
        notice: n,
        from: this.at(start),
        to: this.at(bounds[i + 1]!),
        severity: eased ? "degraded" : severity,
        lifecycle: o.upcoming ? "upcoming" : "active",
        scope: scopeOf(target),
        ...(target.lines ? { lines: target.lines } : {}),
        ...(target.routes ? { routes: target.routes } : {}),
        ...(target.stations ? { stations: target.stations } : {}),
        rev,
        ...(o.partialOnly ? { partialOnly: true } : {}),
      };
      const merged = (o.merge ?? [])
        .filter((m) => m.from <= start && start < m.to)
        .map((m) => m.id);
      if (merged.length > 0) listing.merged = merged;
      this.seq.listings.push(listing);
    }
    (o.copies ?? []).forEach((copy, index) => {
      this.seq.listings.push({
        agencyId: o.agency,
        id: `N${n}.c${index + 1}`,
        notice: n,
        from: this.at(copy.from),
        to: this.at(copy.to),
        severity,
        lifecycle: "active",
        scope: scopeOf({ lines: o.lines, routes: o.routes, stations: o.stations }),
        ...(o.lines ? { lines: o.lines } : {}),
        ...(o.routes ? { routes: o.routes } : {}),
        ...(o.stations ? { stations: o.stations } : {}),
        rev: 1,
      });
    });
    (o.titleDates ?? []).forEach((date, index) => {
      this.seq.listings.push({
        agencyId: o.agency,
        id: `N${n}.d${index + 1}`,
        notice: n,
        from: this.at(o.from),
        to: this.at(o.to),
        severity,
        lifecycle: "active",
        scope: scopeOf({ lines: o.lines, routes: o.routes, stations: o.stations }),
        ...(o.lines ? { lines: o.lines } : {}),
        ...(o.routes ? { routes: o.routes } : {}),
        ...(o.stations ? { stations: o.stations } : {}),
        rev: 1,
        titleDate: date,
      });
    });
    return n;
  }

  /** The rider's push service answers `kind` between two minutes. */
  netFault(
    rider: string,
    from: number,
    to: number,
    kind: NetFaultKind,
    retryAfterSec?: number,
  ): this {
    this.seq.netFaults.push({
      rider,
      from: this.at(from),
      to: this.at(to),
      kind,
      ...(retryAfterSec === undefined ? {} : { retryAfterSec }),
    });
    return this;
  }

  /** The agency's feed answers incompletely, leaving out `omit` (notice IDs). */
  readFault(agencyId: string, from: number, to: number, mode: ReadMode, omit: string[] = []): this {
    this.seq.readFaults.push({ agencyId, from: this.at(from), to: this.at(to), mode, omit });
    return this;
  }

  slowFeed(from: number, to: number, ms: number, agencyId?: string): this {
    this.seq.slowFeeds.push({
      from: this.at(from),
      to: this.at(to),
      ms,
      ...(agencyId ? { agencyId } : {}),
    });
    return this;
  }

  /** The rider changes preferences, such as language, at a minute. */
  riderChange(minute: number, rider: string, patch: Partial<RiderSpec>): this {
    this.seq.events.push({ t: this.at(minute), kind: "rider", rider, patch });
    return this;
  }

  tick(minute: number, cron: TickCron): this {
    this.seq.events.push({ t: this.at(minute), kind: "tick", cron });
    return this;
  }

  /**
   * One tick a minute until `minutes`, then ticks that drain: an empty feed read several
   * times, then once inside each commute window on the days after, since a held all-clear
   * waits for one, and finally past eight days so rows that should have closed show as
   * stranded.
   */
  ticks(minutes: number): this {
    const cron = (minute: number): TickCron =>
      this.seq.hosting === "self-hosted"
        ? "cycle"
        : (EPOCH / MINUTE + minute) % 15 === 0
          ? "both"
          : "fast";
    for (let minute = 0; minute <= minutes; minute++) this.tick(minute, cron(minute));
    this.seq.liveEnd = this.at(minutes);
    const drain = this.seq.hosting === "self-hosted" ? "cycle" : "both";
    for (let extra = 1; extra <= 10; extra++) this.tick(minutes + extra, cron(minutes + extra));
    const schedules = [
      ...this.seq.riders.flatMap((rider) => rider.schedules),
      ...this.seq.events.flatMap((event) =>
        event.kind === "rider" ? (event.patch.schedules ?? []) : [],
      ),
    ];
    const starts = [
      ...new Set(
        schedules.map(({ start }) => Number(start.slice(0, 2)) * 60 + Number(start.slice(3))),
      ),
    ].slice(0, 8);
    const day0 = Math.floor(EPOCH / DAY) * DAY;
    const drains = new Set<number>([this.at(minutes) + HOUR]);
    // Monday's later windows, the next weekday, and Sunday: where a held all-clear can go out.
    for (const day of [0, 1, 6])
      for (const start of starts) drains.add(day0 + day * DAY + (start + 10) * MINUTE);
    for (const later of [9 * DAY, 9 * DAY + MINUTE, 9 * DAY + 20 * MINUTE])
      drains.add(this.at(minutes) + later);
    for (const t of [...drains].sort((a, b) => a - b))
      if (t > this.at(minutes) + 10 * MINUTE)
        this.seq.events.push({ t, kind: "tick", cron: drain });
    return this;
  }

  build(): Sequence {
    this.seq.events.sort((a, b) => a.t - b.t);
    this.seq.listings.sort((a, b) => a.from - b.from || a.id.localeCompare(b.id));
    return this.seq;
  }
}

export const sec = (n: number) => n * SECOND;
