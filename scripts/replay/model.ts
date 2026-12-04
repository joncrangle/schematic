/** Shared types for scenarios (what the world does) and outcomes (what one side did). */

export const SECOND = 1000;
export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;
/** Monday 06:50 UTC: commute windows at 07:00 open during a short live phase. */
export const EPOCH = Date.UTC(2026, 9, 5, 6, 50);

export type Hosting = "cloudflare" | "self-hosted";
export type Locale = "en-CA" | "fr-CA";
export type Cadence = "fast" | "slow" | "mixed";

export interface StationSpec {
  id: string;
  name: string;
  lines: string[];
  /** Surface routes boarding here; the manifest's route map may place them on a line. */
  boardingRoutes: string[];
}

export interface AgencySpec {
  id: string;
  /** Which cron cadences poll it: a fast source, a slow source, or one of each. */
  cadence: Cadence;
  lines: string[];
  routes: string[];
  stations: StationSpec[];
  routeLineMap: Record<string, string>;
}

export interface ScheduleSpec {
  days: number[];
  start: string;
  end: string;
}

export interface RiderSpec {
  id: string;
  locale: Locale;
  lines: { agencyId: string; lineId: string }[];
  routes: { agencyId: string; routeId: string }[];
  stations: { agencyId: string; stationName: string }[];
  schedules: ScheduleSpec[];
}

/** One notice as the feed lists it during [from, to). */
export interface Listing {
  agencyId: string;
  /** The ID the feed uses; churn relists the same notice under another ID. */
  id: string;
  /** The harness's own identity for the incident, never seen by the code under test. */
  notice: number;
  from: number;
  to: number;
  severity: "severe" | "degraded" | "normal";
  lifecycle: "active" | "upcoming" | "expired";
  scope: "line" | "route" | "station" | "network";
  lines?: string[];
  routes?: string[];
  stations?: string[];
  /** Wording revision: the description changes with it. */
  rev: number;
  /** A date in the title, as some publishers add to each copy. */
  titleDate?: string;
  merged?: string[];
  partialOnly?: boolean;
}

export type NetFaultKind = "503" | "429" | "429-after" | "hang" | "410";
/** A push service's answers to one rider's endpoint in [from, to). */
export interface NetFault {
  rider: string;
  from: number;
  to: number;
  kind: NetFaultKind;
  retryAfterSec?: number;
}

/** `empty-source`: a standing-alert feed reads empty beside a source read in full. */
export type ReadMode = "partial" | "coverage-partial" | "empty-source" | "unavailable";
/** The agency's feed answers incompletely in [from, to). */
export interface ReadFault {
  agencyId: string;
  from: number;
  to: number;
  mode: ReadMode;
  /** Listings a partial read leaves out. */
  omit: string[];
}

/** A feed read takes `ms` in [from, to). */
export interface SlowFeed {
  agencyId?: string;
  from: number;
  to: number;
  ms: number;
}

export type TickCron = "fast" | "slow" | "both" | "cycle";
export type TimelineEvent =
  | { t: number; kind: "tick"; cron: TickCron }
  | { t: number; kind: "rider"; rider: string; patch: Partial<RiderSpec> };

export interface Sequence {
  id: string;
  profile: string;
  seed: number;
  index: number;
  hosting: Hosting;
  /** Workers only: the slow cron runs in its own isolate with its own module state. */
  separateIsolates: boolean;
  /** Queries per Workers run; absent means the production limit. */
  queryBudget?: number;
  feedMs: number;
  sendMs: number;
  agencies: AgencySpec[];
  riders: RiderSpec[];
  listings: Listing[];
  netFaults: NetFault[];
  readFaults: ReadFault[];
  slowFeeds: SlowFeed[];
  events: TimelineEvent[];
  /** The last time any notice is listed; later ticks drain. */
  liveEnd: number;
}

/** One push the transport saw: [t, rider, agency, phase, notice, rev, alertId, target, tag, status]. */
export interface Send {
  t: number;
  rider: string;
  agencyId: string;
  phase: "active" | "recovery";
  /** The harness notice the push text or row names; -1 when unknown. */
  notice: number;
  rev: number;
  alertId: string;
  target: string;
  tag: string;
  /** 0 means the endpoint never answered. */
  status: number;
}

/** A feed read: the listings the code under test was given. */
export interface Read {
  t: number;
  agencyId: string;
  locale: Locale;
  /** `complete` or the fault mode. */
  mode: string;
}

export interface RunRecord {
  t: number;
  cron: TickCron | "fast" | "slow";
  durationMs: number;
  /** Another run held the lease, so this tick did nothing. */
  skipped: boolean;
  failed: boolean;
}

export interface OpenRow {
  rider: string;
  agencyId: string;
  alertId: string;
  notice: number;
  status: string;
  target: string;
}

export interface Outcome {
  sends: Send[];
  reads: Read[];
  runs: RunRecord[];
  /** Queries each Workers invocation was charged against its budget. */
  invocationQueries: number[];
  /** Times a run spent its whole query budget. */
  budgetCuts: number[];
  /** Rows left open once the drain ended. */
  openRows: OpenRow[];
  queries: number;
  rowsWritten: number;
  /** Simulated days of live ticks, for per-day rates. */
  days: number;
  /** The harness could not finish this sequence. */
  error?: string;
}

export interface SequenceResult {
  index: number;
  outcome: Outcome;
}

export const emptyOutcome = (): Outcome => ({
  sends: [],
  reads: [],
  runs: [],
  invocationQueries: [],
  budgetCuts: [],
  openRows: [],
  queries: 0,
  rowsWritten: 0,
  days: 0,
});

export const noticeOfId = (id: string): number => {
  const match = /^N(\d+)/.exec(id);
  return match ? Number(match[1]) : -1;
};
