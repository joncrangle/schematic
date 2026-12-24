import type { DecodedFeed, GenericAlert } from "./gtfsRealtimeDecoder";
import { namedRoutes, routesOfLabels } from "./namedRoutes";
import { stripHtml } from "./stripHtml";
import { parseWallClock } from "./wallClock";

/** Where a page's notice list keeps each fact. Every value is a field name or a dotted path. */
export interface NoticeList {
  /** ID of the page's script element that holds the JSON, for a page that embeds its list. */
  readonly script?: string;
  /** The page loads its list through WordPress, with the token it issues every visitor. */
  readonly request?: { readonly variable: string; readonly action: string };
  /** Absent when the response is itself the list. */
  readonly items?: string;
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly routes?: {
    readonly items: string;
    readonly label?: string;
    readonly direction?: string;
    /** Marks whose routes these are, on a list several operators share. */
    readonly operator?: { readonly field: string; readonly ids: readonly string[] };
  };
  readonly start?: string;
  readonly end?: string;
  /** A period in words, such as `From Mar 4, 2026 5:00 AM to Mar 9, 2026 9:00 PM`. */
  readonly range?: string;
  readonly effect?: string;
  readonly defaultEffect?: "DETOUR";
  readonly link?: string;
  /** Other publishers' sites. An untagged notice that links to one is theirs. */
  readonly omitLinkHosts?: readonly string[];
  /** How a notice that only sends riders to this list begins. */
  readonly omitPrefixes?: readonly string[];
  /** The rider page, when the list is read from somewhere riders can't use. */
  readonly detailsUrl?: string;
}

const CATEGORY = "notice-list";
/** `No service` is left out, because a list that names no stops posts stop closures under it. */
const EFFECTS = new Set([
  "DETOUR",
  "MODIFIED_SERVICE",
  "REDUCED_SERVICE",
  "STOP_MOVED",
  "ACCESSIBILITY_ISSUE",
]);
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_DAY = "([a-z]{3})[a-z]*\\.? ([0-9]{1,2})(?:,? ([0-9]{4}))?";
const TIME = "([0-9]{1,2}):([0-9]{2}) ?([ap])\\.?m\\.?";
const FROM = new RegExp(
  `^from ${MONTH_DAY}(?:,? ${TIME})?(?: (?:to|until|through) (?:${MONTH_DAY}|([0-9]{1,2}))(?:,? ${TIME})?)?$`,
  "i",
);
const ON = new RegExp(`^on ${MONTH_DAY}(?:,? from ${TIME} (?:to|until) ${TIME})?$`, "i");
const STAMP = /^([0-9]{4})([0-9]{2})([0-9]{2})(?: ([0-9]{2}):([0-9]{2}))?$/;

type Json = Readonly<Record<string, unknown>>;
const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const at = (value: unknown, path: string): unknown =>
  path.split(".").reduce((node: unknown, key) => (isRecord(node) ? node[key] : undefined), value);
const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
const line = (value: unknown) => stripHtml(text(value)).replace(/\s+/g, " ").trim();

interface Day {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}
type Clock = readonly [
  hour: string | undefined,
  minute: string | undefined,
  half: string | undefined,
];

/** Local instant, or undefined for a date or time that does not exist. */
function local(
  { year, month, day }: Day,
  hour: number,
  minute: number,
  timeZone: string,
): number | undefined {
  const pad = (part: number, width = 2) => String(part).padStart(width, "0");
  try {
    return parseWallClock(
      `${pad(year, 4)}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:00`,
      timeZone,
    );
  } catch {
    return undefined;
  }
}
/** The day after a real one. */
function nextDay({ year, month, day }: Day): Day | undefined {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  date.setUTCDate(day + 1);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
function midnight(date: Day, isEnd: boolean, timeZone: string) {
  const day = isEnd ? nextDay(date) : date;
  return day && local(day, 0, 0, timeZone);
}
/** An end without a time lasts through its day. */
function bound(date: Day, [hour, minute, half]: Clock, isEnd: boolean, timeZone: string) {
  if (hour === undefined) return midnight(date, isEnd, timeZone);
  if (Number(hour) < 1 || Number(hour) > 12) return undefined;
  const afternoon = half!.toLowerCase() === "p" ? 12 : 0;
  return local(date, (Number(hour) % 12) + afternoon, Number(minute), timeZone);
}
const monthOf = (name: string) => MONTHS.indexOf(name.toLowerCase()) + 1;
const isBefore = (a: Day, b: Day) => a.month - b.month || a.day - b.day;

interface Bounds {
  readonly start?: number;
  readonly end?: number;
}

/** Publishers leave out the current year, so a year is only guessed as this one or its neighbour. */
function wordedRange(value: string, now: number, timeZone: string): Bounds {
  const thisYear = Number(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric" }).format(now),
  );
  const on = ON.exec(value);
  if (on) {
    const date = { year: Number(on[3] ?? thisYear), month: monthOf(on[1]!), day: Number(on[2]) };
    return {
      start: bound(date, [on[4], on[5], on[6]], false, timeZone),
      end: bound(date, [on[7], on[8], on[9]], true, timeZone),
    };
  }
  const from = FROM.exec(value);
  if (!from) return {};
  const first = { month: monthOf(from[1]!), day: Number(from[2]) };
  const startClock: Clock = [from[4], from[5], from[6]];
  const endDay = from[8] ?? from[10];
  if (endDay === undefined)
    return {
      start: bound({ ...first, year: Number(from[3] ?? thisYear) }, startClock, false, timeZone),
    };
  const last = { month: from[7] ? monthOf(from[7]) : first.month, day: Number(endDay) };
  const wraps = isBefore({ ...last, year: 0 }, { ...first, year: 0 }) < 0 ? 1 : 0;
  const lastYear = from[9] === undefined ? undefined : Number(from[9]);
  const year =
    from[3] === undefined
      ? lastYear === undefined
        ? thisYear
        : lastYear - wraps
      : Number(from[3]);
  return {
    start: bound({ ...first, year }, startClock, false, timeZone),
    end: bound(
      { ...last, year: lastYear ?? year + wraps },
      [from[11], from[12], from[13]],
      true,
      timeZone,
    ),
  };
}

function stamp(value: string, isEnd: boolean, timeZone: string): number | undefined {
  const match = STAMP.exec(value);
  if (!match) return undefined;
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (match[4] === undefined) return midnight(date, isEnd, timeZone);
  return local(date, Number(match[4]), Number(match[5]), timeZone);
}

/** A bound this reader can't trust is left open, so the notice applies now. */
function periodOf(item: Json, list: NoticeList, now: number, timeZone: string) {
  const { start, end }: Bounds = list.range
    ? wordedRange(line(at(item, list.range)), now, timeZone)
    : {
        start: list.start ? stamp(line(at(item, list.start)), false, timeZone) : undefined,
        end: list.end ? stamp(line(at(item, list.end)), true, timeZone) : undefined,
      };
  if (start !== undefined && end !== undefined && end <= start) return { startsAt: 0 };
  // A notice still listed after its end is still current.
  return { startsAt: start ?? 0, ...(end !== undefined && end > now ? { endsAt: end } : {}) };
}

function webLink(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const link = new URL(value);
  return link.protocol === "https:" || link.protocol === "http:" ? link : undefined;
}

/** The token request a page makes for its list, on the page's own origin only. */
export function noticeListRequest(
  html: string,
  source: string,
  { variable, action }: NonNullable<NoticeList["request"]>,
): { readonly url: string; readonly body: string } {
  const issued = new RegExp(`\\bvar ${variable} ?= ?(\\{[^{}]*\\})`).exec(html);
  const settings: unknown = issued ? JSON.parse(issued[1]!) : undefined;
  const url = webLink(text(at(settings, "ajaxUrl")));
  const nonce = text(at(settings, "nonce"));
  if (!url || url.origin !== new URL(source).origin || !/^[\w-]{1,64}$/.test(nonce))
    throw new Error("The page issued no notice list request");
  return { url: url.href, body: new URLSearchParams({ action, nonce }).toString() };
}

/**
 * Reads a JSON list of notices whose field names the manifest declares. Every item is a
 * notice, whatever its wording. The read is always partial: a list with its own shape has
 * no verified way to say that service is unaffected.
 */
export function decodeNoticeList(
  body: string,
  source: string,
  now: number,
  timeZone: string,
  list: NoticeList,
  routeNames: Readonly<Record<string, readonly string[]>> = {},
): DecodedFeed {
  const embedded = list.script
    ? new RegExp(`<script\\b[^>]* id="${list.script}"[^>]*>([^]*?)</script`, "i").exec(body)?.[1]
    : body;
  if (embedded === undefined) throw new Error("The page holds no notice list");
  const root: unknown = JSON.parse(embedded);
  const items = list.items === undefined ? root : at(root, list.items);
  if (!Array.isArray(items)) throw new Error("Unrecognized notice list");
  const alerts = new Map<string, GenericAlert>();
  let hasSkipped = false;
  for (const item of items as readonly unknown[]) {
    const wording =
      isRecord(item) && list.description ? stripHtml(text(at(item, list.description))) : "";
    const title = (isRecord(item) && line(at(item, list.title))) || wording.split("\n")[0];
    // One bad record must not hide the others.
    if (!isRecord(item) || !title) {
      hasSkipped = true;
      continue;
    }
    if (list.omitPrefixes?.some((prefix) => wording.startsWith(prefix))) continue;
    const { routes } = list;
    const listed = routes ? at(item, routes.items) : undefined;
    const tags = (Array.isArray(listed) ? (listed as readonly unknown[]) : []).map((tag) => ({
      label: line(routes?.label ? at(tag, routes.label) : tag),
      direction: routes?.direction ? line(at(tag, routes.direction)) : "",
      isOurs:
        !routes?.operator || routes.operator.ids.includes(text(at(tag, routes.operator.field))),
    }));
    const ours = tags.filter(({ isOurs }) => isOurs);
    // Every route is another operator's.
    if (tags.length && !ours.length) continue;
    const link = list.link ? webLink(text(at(item, list.link))) : undefined;
    const isTheirs = list.omitLinkHosts?.some(
      (host) => link?.hostname === host || link?.hostname.endsWith(`.${host}`),
    );
    if (!tags.length && isTheirs) continue;
    const routeIds = ours.length
      ? routesOfLabels(
          ours.map(({ label }) => label),
          routeNames,
        )
      : namedRoutes(title, wording, routeNames);
    const directions = ours.flatMap(({ label, direction }) =>
      label && direction ? [`Route ${label}: ${direction}`] : [],
    );
    const label = list.effect ? line(at(item, list.effect)).toUpperCase().replaceAll(" ", "_") : "";
    // Rules keep a notice whose routes are unknown from reading as a suspension everywhere.
    const category = routeIds.length ? CATEGORY : `${CATEGORY}-unrouted`;
    const base = `${source}#${line(at(item, list.id)) || title}`;
    let id = base;
    for (let copy = 2; alerts.has(id); copy += 1) id = `${base}-${copy}`;
    const href = (link?.href ?? list.detailsUrl ?? source)
      .replaceAll("(", "%28")
      .replaceAll(")", "%29");
    alerts.set(id, {
      id,
      title,
      description: [
        ...wording.split("\n").filter((entry) => entry && entry !== title),
        ...new Set(directions),
        `[Details](${href})`,
      ].join("\n"),
      effect: EFFECTS.has(label) ? label : (list.defaultEffect ?? "UNKNOWN_EFFECT"),
      category,
      sourceFields: { category },
      routeIds,
      stopScoped: false,
      ...periodOf(item, list, now, timeZone),
      updatedAt: now,
    });
  }
  if (!alerts.size && hasSkipped) throw new Error("No readable notice in the list");
  return {
    header: { version: CATEGORY, timestamp: now },
    tripUpdates: [],
    vehiclePositions: [],
    alerts: [...alerts.values()],
    partial: true,
  };
}
