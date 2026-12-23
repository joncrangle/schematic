import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { VendorOptions } from "../vendorDocument";
import { parseWallClock } from "../wallClock";
import { localInstant } from "../boardClock";
import { boardRequest, callInfoWeb } from "./infowebHttp";

/** Marks every notice so interpretation rules can address this source alone. */
const CATEGORY = "infoweb-notices";
/** The most connections a Worker opens at once. */
const BOARD_CONCURRENCY = 6;
/** The planner's last day for a notice with no stated end. */
const OPEN_ENDED = 30_000_101;

const Notice = Schema.Struct({
  Id: Schema.String,
  Title: Schema.String,
  Statustype: Schema.optional(Schema.String),
  Begins: Schema.optional(Schema.String),
  Expires: Schema.optional(Schema.String),
  Affects: Schema.optional(Schema.String),
  Texts: Schema.optional(Schema.Unknown),
});
const NoticeList = Schema.Struct({
  Responsecode: Schema.Literal("0"),
  /** The stop list wraps each notice; the route list doesn't. */
  Statuses: Schema.optional(
    Schema.Array(Schema.Union([Schema.Struct({ Status: Notice }), Notice])),
  ),
});
const Remark = Schema.Struct({
  RemarkId: Schema.Number,
  Validity: Schema.Array(
    Schema.Struct({
      FromDate: Schema.Number,
      ToDate: Schema.Number,
      FromTime: Schema.Number,
      ToTime: Schema.Number,
    }),
  ),
  RemarkContent: Schema.Array(
    Schema.Struct({ RemarkTitle: Schema.String, PlainText: Schema.optional(Schema.String) }),
  ),
  LineIdConst: Schema.optional(Schema.Number),
});
const Remarks = Schema.optional(Schema.Array(Remark));
const RemarkBoard = Schema.Struct({
  StopTimeResult: Schema.Tuple([
    Schema.Struct({
      Lines: Schema.Array(Schema.Struct({ LineIdConst: Schema.Number, LineAbbr: Schema.String })),
      GeneralRemarks: Remarks,
      StopIdRemarks: Remarks,
      LinesRemarks: Remarks,
      TimesRemarks: Remarks,
    }),
  ]),
});

export interface InfoWebNoticeOptions extends VendorOptions {
  readonly origin: string;
  readonly timeZone: string;
  readonly pollIntervalSeconds?: number;
  /** Stops whose boards together list every line, for a planner that keeps no notice list. */
  readonly boardStopIds?: readonly string[];
  readonly routesByShortName: ReadonlyMap<string, readonly string[]> | undefined;
}

/** Static routes, or systemwide when any name is unknown, as a guess could hide the notice. */
function scopeOf(names: readonly string[], options: InfoWebNoticeOptions) {
  const ids = names.map((name) => options.routesByShortName?.get(name.trim()) ?? []);
  return ids.length && ids.every((routes) => routes.length)
    ? { routes: [...new Set(ids.flat())] }
    : { affectsAllRoutes: true, agencyWide: true };
}

/** Reads `11/09/2026` or `12/31/2026 11:59 PM`; an unreadable end leaves the notice open. */
function clockDate(value: string | undefined, timeZone: string): string | undefined {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})(?: (\d{1,2}):(\d{2}) ([AP])M)?$/iu.exec(
    value?.trim() ?? "",
  );
  if (!match) return undefined;
  const [, month, day, year, hour, minute, half] = match;
  const hours = hour ? (Number(hour) % 12) + (half!.toUpperCase() === "P" ? 12 : 0) : 0;
  try {
    const clock = `${String(hours).padStart(2, "0")}:${minute ?? "00"}:00`;
    return new Date(parseWallClock(`${year}-${month}-${day} ${clock}`, timeZone)).toISOString();
  } catch {
    return undefined;
  }
}

function bodyText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(bodyText).join("");
  return value && typeof value === "object" ? Object.values(value).map(bodyText).join("") : "";
}

async function fetchNoticeList(options: InfoWebNoticeOptions) {
  // A notice for stops alone is only on the stop list.
  const [routes, stops] = await Promise.all(
    [
      { GetstatusVersion: 3, Media: "W" },
      { Media: "W", Tag: "ALL", Type: "S" },
    ].map(async (params) =>
      (
        (
          await callInfoWeb(
            options,
            options.origin,
            "GetRouteNStopRemarks",
            params,
            NoticeList,
            options.pollIntervalSeconds,
          )
        ).Statuses ?? []
      ).map((entry) => ("Status" in entry ? entry.Status : entry)),
    ),
  );
  const listed = new Set(routes!.map(({ Id }) => Id));
  const scoped = [
    ...routes!.map((notice) => ({ notice, names: (notice.Affects ?? "").split(",") })),
    ...stops!
      .filter(({ Id }) => !listed.has(Id))
      .map((notice) => ({
        notice,
        // The stop list names planner stops, so only the title can say which line it is.
        names: [...notice.Title.matchAll(/\bRt\.? *(\w+)/giu)].map((match) => match[1]!),
      })),
  ];
  return scoped.map(({ notice, names }) => {
    const starts = clockDate(notice.Begins, options.timeZone);
    const ends = clockDate(notice.Expires, options.timeZone);
    return {
      id: `notice:${notice.Id}`,
      title: notice.Title.trim(),
      description: bodyText(notice.Texts),
      ...(starts ? { start_time: starts } : {}),
      ...(ends ? { expires_at: ends } : {}),
      ...scopeOf(names, options),
      ...(notice.Statustype === "D" ? { effect: "DETOUR" } : {}),
      category: CATEGORY,
      stopScoped: false,
    };
  });
}

async function fetchBoardRemarks(options: InfoWebNoticeOptions, stopIds: readonly string[]) {
  const found = new Map<number, { remark: typeof Remark.Type; lines: Set<string> }>();
  const read = (stopId: string) =>
    callInfoWeb(
      { ...options, edgeCache: null },
      options.origin,
      "GetBusTimes",
      boardRequest(stopId, 1),
      RemarkBoard,
      options.pollIntervalSeconds,
    );
  // One unread board could hide a line's only notice, so it fails the read.
  const boards = await Effect.runPromise(
    Effect.forEach(
      stopIds,
      (stopId) => Effect.tryPromise(() => read(stopId)).pipe(Effect.retry({ times: 1 })),
      { concurrency: BOARD_CONCURRENCY },
    ),
  );
  for (const { StopTimeResult } of boards) {
    const [board] = StopTimeResult;
    const names = new Map(board.Lines.map((line) => [line.LineIdConst, line.LineAbbr.trim()]));
    for (const remark of [
      ...(board.GeneralRemarks ?? []),
      ...(board.StopIdRemarks ?? []),
      ...(board.LinesRemarks ?? []),
      ...(board.TimesRemarks ?? []),
    ]) {
      const entry = found.get(remark.RemarkId) ?? { remark, lines: new Set<string>() };
      const line = remark.LineIdConst === undefined ? undefined : names.get(remark.LineIdConst);
      if (line) entry.lines.add(line);
      found.set(remark.RemarkId, entry);
    }
  }
  return [...found.values()].flatMap(({ remark, lines }) => {
    const [content] = remark.RemarkContent;
    const title = content?.RemarkTitle.replace(/\s+/gu, " ").trim();
    if (!title) throw new Error("InfoWeb remark has no title");
    const text = content?.PlainText?.replace(/\s+/gu, " ").trim() ?? "";
    const at = (date: number, seconds: number) =>
      new Date(localInstant(String(date), Math.max(0, seconds), options.timeZone)).toISOString();
    const periods = remark.Validity.length ? remark.Validity : [undefined];
    return periods.map((period) => ({
      // The planner renumbers a standing remark through the day, so its wording identifies it.
      id: `remark:${period ? `${period.FromDate}-${period.FromTime}` : ""}:${[...lines].sort().join(",")}:${title}`,
      title,
      // An unfilled template prints "at --- and Route 50 at ---".
      ...(text && !text.includes("---") ? { description: text } : {}),
      ...(period ? { start_time: at(period.FromDate, period.FromTime) } : {}),
      ...(period && period.ToDate < OPEN_ENDED
        ? { expires_at: at(period.ToDate, period.ToTime > 0 ? period.ToTime : 86_400) }
        : {}),
      ...scopeOf([...lines], options),
      ...(/\bdetour\b/iu.test(title) ? { effect: "DETOUR" } : {}),
      category: CATEGORY,
      stopScoped: false,
    }));
  });
}

/** Every notice the planner shows riders, in the generic notice shape. */
export function fetchInfoWebNotices(options: InfoWebNoticeOptions) {
  return options.boardStopIds
    ? fetchBoardRemarks(options, options.boardStopIds)
    : fetchNoticeList(options);
}
