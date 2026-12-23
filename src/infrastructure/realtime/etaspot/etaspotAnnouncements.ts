import * as Schema from "effect/Schema";
import { readRows } from "../vendorRows";

const Board = Schema.Struct({
  get_service_announcements: Schema.Array(Schema.Unknown),
});
const decodeAnnouncement = Schema.decodeUnknownSync(
  Schema.Struct({ text: Schema.String, start: Schema.String, end: Schema.String }),
);

/** Local `YYYY-MM-DD HH:MM:SS`, as the wall time the shared decoder resolves. */
function wallTime(value: string): string {
  const wall = `${value.replace(" ", "T")}.000Z`;
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) || Number.isNaN(Date.parse(wall)))
    throw new Error("Invalid announcement time");
  if (new Date(wall).toISOString() !== wall) throw new Error("Invalid announcement time");
  return wall;
}

/** Reads the announcements an ETA SPOT rider page shows, for a tenant without the vendor's export. */
export function normalizeEtaSpotAnnouncements(payload: unknown) {
  const board = Schema.decodeUnknownSync(Board)(payload);
  const { items, partial } = readRows(
    board.get_service_announcements.flatMap((group) => {
      const { announcements } = (group ?? {}) as { readonly announcements?: unknown };
      return Array.isArray(announcements) ? (announcements as unknown[]) : [group];
    }),
    (value) => {
      const row = decodeAnnouncement(value);
      const [title, ...rest] = row.text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const activePeriod = { start: wallTime(row.start), end: wallTime(row.end) };
      if (!title || activePeriod.end <= activePeriod.start)
        throw new Error("Unreadable announcement");
      return {
        title,
        ...(rest.length ? { description: rest.join("\n") } : {}),
        // The operator's own effect covers the whole period, though the text may name one day.
        effect: "UNKNOWN_EFFECT",
        // Routes and stops are named only in prose.
        stopScoped: false,
        activePeriod,
      };
    },
  );
  return { alerts: items, partial };
}
