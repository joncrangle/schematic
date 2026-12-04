import { ALL_DAY, SequenceBuilder } from "./builder";
import type {
  Cadence,
  Locale,
  NetFaultKind,
  ReadMode,
  RiderSpec,
  ScheduleSpec,
  Sequence,
} from "./model";
import { Rng } from "./rng";

/** The knobs a random sequence is drawn with. Profiles override a few. */
export interface Traits {
  agencies: [number, number];
  riders: [number, number];
  /** Chance a sequence is crowded: this many riders instead. */
  crowd: { chance: number; riders: [number, number] };
  hosting: "cloudflare" | "self-hosted" | "either";
  separateIsolates: number;
  liveMinutes: [number, number];
  /** Notices per agency. */
  notices: [number, number];
  /** Per rider and minute: a push service answers 503, or 429 with or without Retry-After. */
  refuse: number;
  rateLimit: number;
  /** Share of 429s that carry Retry-After. */
  retryAfterShare: number;
  /** Share of riders whose endpoint never answers. */
  unanswered: number;
  /** Per agency and minute: the read is partial, or partial with declared coverage. */
  partial: number;
  coveragePartial: number;
  /** Per agency and minute: a standing-alert feed holding half the notices starts reading empty. */
  emptySource: number;
  /** Queries per Workers run: a range, or the production limit. */
  budget: "production" | "tight" | "mixed";
  /** Share of riders who change language mid-sequence. */
  languageSwitch: number;
  /** Share of riders using French from the start. */
  french: number;
  /** Per notice: relisted under another ID, copied, wording revised, eased. */
  churn: number;
  copies: number;
  revise: number;
  ease: number;
  merge: number;
  /** Per notice: re-sent under another route or line. */
  retarget: number;
  /** Per notice: reaches a station, not a line. */
  station: number;
  /** Per notice: network-wide, naming no line, route or station. */
  network: number;
  /** Per rider: follows a station. */
  followStation: number;
  /** Per notice: several copies with a date in each title. */
  titleDated: number;
  /** Per rider: preferences change mid-sequence. */
  prefChange: number;
  /** Per rider: commute window that is not open all day. */
  windows: number;
  /** Runs long enough to overlap the next tick. */
  overlap: boolean;
}

export const DEFAULT_TRAITS: Traits = {
  agencies: [1, 1],
  riders: [4, 10],
  crowd: { chance: 0, riders: [30, 60] },
  hosting: "cloudflare",
  separateIsolates: 0,
  liveMinutes: [30, 60],
  notices: [2, 5],
  refuse: 0,
  rateLimit: 0,
  retryAfterShare: 0.5,
  unanswered: 0,
  partial: 0,
  coveragePartial: 0,
  emptySource: 0,
  budget: "production",
  languageSwitch: 0,
  french: 0.15,
  churn: 0.2,
  copies: 0.15,
  revise: 0.3,
  ease: 0.35,
  merge: 0.1,
  retarget: 0,
  station: 0.08,
  network: 0.05,
  followStation: 0.1,
  titleDated: 0,
  prefChange: 0.04,
  windows: 0.35,
  overlap: false,
};

export interface ProfileDefinition {
  description: string;
  traits?: Partial<Traits>;
  /** Adds to the random scenario, or replaces it when `scratch` is set. */
  build?: (builder: SequenceBuilder, rng: Rng) => void;
  /** Start empty: the hand-written `build` supplies agencies, riders, notices and ticks. */
  scratch?: boolean;
}

export const profiles = new Map<string, ProfileDefinition>();

export function defineProfile(name: string, definition: ProfileDefinition): void {
  profiles.set(name, definition);
}

const CADENCES: readonly Cadence[] = ["fast", "fast", "fast", "mixed", "slow"];

/** Windows must fall on Monday to Friday or Sunday: those are the days the drain ticks inside them. */
function chooseSchedule(rng: Rng, windows: number): ScheduleSpec[] {
  if (!rng.chance(windows)) return [ALL_DAY];
  const kind = rng.int(0, 4);
  const at = (minutes: number) =>
    `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  if (kind === 0) {
    // Opens soon after the sequence starts.
    const start = 6 * 60 + rng.int(52, 75);
    return [{ days: [1, 2, 3, 4, 5], start: at(start), end: at(start + rng.int(15, 40)) }];
  }
  if (kind === 1) {
    // Closes while the sequence runs.
    const end = 6 * 60 + rng.int(55, 85);
    return [{ days: [1, 2, 3, 4, 5], start: "05:00", end: at(end) }];
  }
  if (kind === 2) return [{ days: [0], start: "07:00", end: "09:00" }];
  // A schedule that never opens: its held rows can only retire after eight days.
  if (kind === 4) return [{ days: [], start: "07:00", end: "09:00" }];
  return [
    { days: [1, 2, 3, 4, 5], start: "06:40", end: "07:10" },
    { days: [1, 2, 3, 4, 5], start: "07:30", end: "08:00" },
  ];
}

/** The same (profile, seed, index) always yields the same sequence. */
export function generate(profile: string, seed: number, index: number): Sequence {
  const definition = profiles.get(profile);
  if (!definition) throw new Error(`Unknown profile "${profile}"`);
  const t: Traits = { ...DEFAULT_TRAITS, ...definition.traits };
  const rng = new Rng(seed, profile, index);
  const b = new SequenceBuilder(`${profile}:${seed}:${index}`, profile, seed, index);

  if (definition.scratch) {
    definition.build?.(b, rng);
    return b.build();
  }

  const hosting =
    t.hosting === "either" ? (rng.chance(0.5) ? "cloudflare" : "self-hosted") : t.hosting;
  b.host(hosting, hosting === "cloudflare" && rng.chance(t.separateIsolates));
  if (hosting === "cloudflare" && t.budget !== "production") {
    const tight = t.budget === "tight" || rng.chance(0.75);
    // A fifth of the "mixed" runs use the real limit, which is the case that ships.
    if (tight) b.seq.queryBudget = rng.int(8, 49);
  }
  const minutes = rng.int(...t.liveMinutes);
  const agencyCount = rng.int(...t.agencies);
  const names = ["alpha", "beta", "gamma"].slice(0, agencyCount);
  for (const name of names)
    b.agency(name, agencyCount === 1 && t.overlap ? "mixed" : rng.pick(CADENCES));

  const agencies = b.seq.agencies;
  const crowded = rng.chance(t.crowd.chance);
  const riderCount = crowded ? rng.int(...t.crowd.riders) : rng.int(...t.riders);
  for (let r = 0; r < riderCount; r++) {
    const homes = rng.sample(agencies, rng.int(1, Math.min(2, agencies.length)));
    const rider: Partial<RiderSpec> = {
      locale: (rng.chance(t.french) ? "fr-CA" : "en-CA") as Locale,
      schedules: chooseSchedule(rng, t.windows),
      lines: [],
      routes: [],
      stations: [],
    };
    for (const agency of homes) {
      if (rng.chance(0.75))
        rider.lines!.push({ agencyId: agency.id, lineId: rng.pick(agency.lines) });
      if (rng.chance(0.35))
        rider.routes!.push({ agencyId: agency.id, routeId: rng.pick(agency.routes) });
      if (rng.chance(t.followStation))
        rider.stations!.push({ agencyId: agency.id, stationName: rng.pick(agency.stations).name });
    }
    if (rider.lines!.length + rider.routes!.length + rider.stations!.length === 0)
      rider.lines!.push({ agencyId: homes[0]!.id, lineId: rng.pick(homes[0]!.lines) });
    b.rider(`r${r}`, rider);
  }

  const span = (lo: number) => {
    const from = rng.int(0, Math.max(0, minutes - 8));
    return [from, Math.min(minutes - 1, from + rng.int(lo, 35))] as const;
  };
  for (const agency of agencies) {
    for (let n = rng.int(...t.notices); n > 0; n--) {
      const [from, to] = span(3);
      const at = () => rng.int(from + 1, Math.max(from + 1, to - 1));
      const atNetwork = rng.chance(t.network);
      const atStation = !atNetwork && rng.chance(t.station);
      const byRoute = !atStation && rng.chance(0.3);
      const pick = <T>(items: readonly T[]) => rng.pick(items);
      const place = atNetwork
        ? {}
        : atStation
          ? { stations: [pick(agency.stations).id] }
          : byRoute
            ? { routes: [pick(agency.routes)] }
            : { lines: [pick(agency.lines)] };
      const other = byRoute ? { routes: [pick(agency.routes)] } : { lines: [pick(agency.lines)] };
      b.notice({
        agency: agency.id,
        from,
        to,
        ...place,
        ...(rng.chance(t.ease) && to - from > 3 ? { easeAt: at() } : {}),
        ...(rng.chance(t.revise) && to - from > 3 ? { reviseAt: [at()] } : {}),
        ...(rng.chance(t.churn) && to - from > 3 ? { churnAt: [at()] } : {}),
        ...(rng.chance(t.retarget) && to - from > 3
          ? { retarget: { at: at(), ...other, newId: rng.chance(0.5) } }
          : {}),
        ...(rng.chance(t.copies) ? { copies: [{ from: at(), to }] } : {}),
        ...(rng.chance(t.titleDated)
          ? { titleDates: ["Oct 5", "Oct 6", "Oct 7"].slice(0, rng.int(2, 3)) }
          : {}),
        ...(rng.chance(t.merge) && to - from > 3
          ? { merge: [{ id: `N-merged-${from}`, from: at(), to }] }
          : {}),
        ...(rng.chance(0.1) ? { partialOnly: true } : {}),
      });
    }
  }

  // The push services and the feeds misbehave on a script fixed before either side runs.
  const hostile = new Set(
    rng.sample(b.seq.riders, Math.round(b.seq.riders.length * t.unanswered)).map((r) => r.id),
  );
  for (const rider of b.seq.riders) {
    if (hostile.has(rider.id)) b.netFault(rider.id, 0, minutes + 20, "hang");
    for (let m = 0; m < minutes + 10; m++) {
      if (rng.chance(t.refuse)) b.netFault(rider.id, m, m + 1 + rng.int(0, 2), "503");
      if (rng.chance(t.rateLimit)) {
        const kind: NetFaultKind = rng.chance(t.retryAfterShare) ? "429-after" : "429";
        b.netFault(rider.id, m, m + 1 + rng.int(0, 2), kind, rng.int(30, 300));
      }
    }
  }
  for (const agency of agencies) {
    for (let m = 0; m < minutes; m++) {
      for (const [chance, mode] of [
        [t.partial, "partial"],
        [t.coveragePartial, "coverage-partial"],
      ] as const) {
        if (!rng.chance(chance)) continue;
        const ids = b.seq.listings.filter((l) => l.agencyId === agency.id).map((l) => l.id);
        const omit = rng.sample(ids, Math.ceil(ids.length / 2));
        b.readFault(agency.id, m, m + rng.int(1, 4), mode as ReadMode, omit);
      }
    }
  }
  for (const agency of t.emptySource > 0 ? agencies : []) {
    // One feed holds the same notices throughout, and omits them all while it reads empty.
    const listings = b.seq.listings.filter((l) => l.agencyId === agency.id);
    const notices = [...new Set(listings.map((l) => l.notice))];
    const standing = new Set(rng.sample(notices, Math.floor(notices.length / 2)));
    const omit = listings.filter((l) => standing.has(l.notice)).map((l) => l.id);
    for (let m = 0; m < minutes; m++) {
      if (!rng.chance(t.emptySource)) continue;
      const to = Math.min(minutes, m + rng.int(1, 15));
      b.readFault(agency.id, m, to, "empty-source", omit);
      m = to;
    }
  }
  if (t.overlap) {
    // Slow reads and unanswered sends stretch runs past the next tick.
    for (const agency of agencies) {
      for (let m = rng.int(0, 10); m < minutes; m += rng.int(8, 20))
        b.slowFeed(m, m + rng.int(2, 6), rng.int(20, 80) * 1000, agency.id);
    }
  }
  if (t.overlap) b.seq.sendMs = 400;

  for (const rider of b.seq.riders) {
    if (rng.chance(t.languageSwitch))
      b.riderChange(rng.int(2, minutes - 2), rider.id, {
        locale: rider.locale === "en-CA" ? "fr-CA" : "en-CA",
      });
    if (rng.chance(t.prefChange)) {
      const at = rng.int(2, minutes - 2);
      if (rng.chance(0.5))
        b.riderChange(at, rider.id, {
          lines: [],
          routes: [],
          stations: rider.stations.slice(0, 1),
        });
      else
        b.riderChange(at, rider.id, { schedules: [{ days: [0], start: "07:00", end: "09:00" }] });
    }
  }

  definition.build?.(b, rng);
  b.ticks(minutes);
  return b.build();
}
