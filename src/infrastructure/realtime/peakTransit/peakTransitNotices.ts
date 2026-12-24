import * as Schema from "effect/Schema";

/** The rider page lists the notices posted in the last three months. */
const LISTED_MS = 92 * 86_400_000;

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Seconds = Schema.optional(Schema.NullOr(Schema.Number));
const Notice = Schema.Struct({
  id: Schema.Union([Schema.Number, Schema.String]),
  title: Text,
  body: Text,
  created: Schema.Number,
  display_start: Seconds,
  display_end: Seconds,
});
const decodeNotice = Schema.decodeUnknownOption(Notice);
const Document = Schema.Struct({
  success: Schema.Literal(true),
  fcm_notifications: Schema.optional(Schema.Array(Schema.Unknown)),
  details: Schema.optional(
    Schema.Array(Schema.Struct({ bannerMessage: Text, bannerStatus: Schema.Number })),
  ),
});

const stamp = (seconds: number) => new Date(seconds * 1000).toISOString();

/** Reads Peak's rider notifications, or the banner its rider page shows while its status is 1. */
export function normalizePeakTransitNotices(payload: unknown) {
  const { fcm_notifications: rows, details } = Schema.decodeUnknownSync(Document)(payload);
  if (details)
    return {
      partial: false,
      alerts: details.flatMap((row) => {
        const message = row.bannerMessage?.trim();
        return row.bannerStatus === 1 && message
          ? [{ id: "banner", title: message, description: message, effect: "UNKNOWN_EFFECT" }]
          : [];
      }),
    };
  if (!rows) throw new Error("Unreadable Peak Transit notices");
  let unread = 0;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeNotice(value);
    const row = decoded._tag === "Some" ? decoded.value : undefined;
    const title = row?.title?.trim() || row?.body?.trim();
    if (!row || !title) {
      unread++;
      return [];
    }
    const start = row.display_start || row.created;
    const end = row.display_end || row.created + LISTED_MS / 1000;
    return [
      {
        id: String(row.id),
        title,
        description: row.body?.trim() || title,
        effect: "UNKNOWN_EFFECT",
        activePeriod: { start: stamp(Math.min(start, end)), end: stamp(end) },
      },
    ];
  });
  if (unread > 0 && unread === rows.length) throw new Error("Unreadable Peak Transit notices");
  return { alerts, partial: unread > 0 };
}
