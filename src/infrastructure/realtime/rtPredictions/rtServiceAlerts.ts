import * as Schema from "effect/Schema";
import { usWallClock } from "../wallClock";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Id = Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number])));
const Notice = Schema.Struct({
  RouteId: Id,
  StopId: Id,
  Title: Text,
  Brief: Text,
  Detail: Text,
  StartDate: Text,
  EndDate: Text,
});
const decodeNotice = Schema.decodeUnknownOption(Notice);

/** Zero and blank both mean that the notice names none. */
const idsOf = (value: string | number | null | undefined): string[] =>
  String(value ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id && id !== "0");

/** The year 1900 stands for no date. */
function dateOf(value: string | null | undefined): Date | undefined {
  if (!value?.trim()) return undefined;
  const wall = usWallClock(value.trim());
  if (!wall) throw new Error("Unreadable service alert date");
  return wall.startsWith("1900-") ? undefined : new Date(`${wall.replace(" ", "T")}Z`);
}

function readNotice(value: unknown) {
  const decoded = decodeNotice(value);
  if (decoded._tag === "None") return undefined;
  const row = decoded.value;
  const title = row.Title?.trim();
  if (!title) return undefined;
  const routes = idsOf(row.RouteId);
  const stops = idsOf(row.StopId);
  let start: Date | undefined, end: Date | undefined;
  try {
    start = dateOf(row.StartDate);
    end = dateOf(row.EndDate);
  } catch {
    return undefined;
  }
  // An end at midnight names a day, which the notice still covers.
  if (end && end.getTime() % 86_400_000 === 0) end = new Date(end.getTime() + 86_400_000);
  return {
    title,
    description: row.Brief?.trim() || row.Detail?.trim() || title,
    effect: "UNKNOWN_EFFECT",
    ...(routes.length ? { routes } : {}),
    ...(stops.length
      ? {
          targets: stops.flatMap((stopId) =>
            routes.length ? routes.map((routeId) => ({ routeId, stopId })) : [{ stopId }],
          ),
        }
      : {}),
    // Lets a manifest rule tell a sister system's notice from one that names its routes.
    ...(routes.length || stops.length ? {} : { reason: "unscoped" }),
    ...(start || end
      ? {
          activePeriod: {
            ...(start ? { start: start.toISOString() } : {}),
            ...(end ? { end: end.toISOString() } : {}),
          },
        }
      : {}),
  };
}

/** Reads an RTServiceAlerts list. Its times are the operator's wall clock, written here with a `Z`. */
export function normalizeRtServiceAlerts(payload: unknown) {
  const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(payload);
  const alerts = rows.flatMap((row) => readNotice(row) ?? []);
  if (rows.length && !alerts.length) throw new Error("Unreadable service alerts");
  return { alerts, partial: alerts.length < rows.length };
}
