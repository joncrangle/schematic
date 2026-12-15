import * as Schema from "effect/Schema";

const Envelope = Schema.Struct({
  riderNotices: Schema.Array(
    Schema.Struct({
      riderNoticeId: Schema.String,
      message: Schema.String,
    }),
  ),
});

/** Reads the service messages TripShot's public rider app shows for one tenant. */
export function normalizeTripshotRiderNotices(payload: unknown) {
  const { riderNotices } = Schema.decodeUnknownSync(Envelope)(payload);
  const alerts = riderNotices.map((notice) => {
    const id = notice.riderNoticeId.trim();
    const [title, ...rest] = notice.message
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!id || !title) throw new Error("Unreadable rider notice");
    return {
      id,
      title,
      ...(rest.length ? { description: rest.join("\n") } : {}),
      effect: "UNKNOWN_EFFECT",
      // Stop numbers in the prose are trip-relative, so they never scope a notice to a station.
      stopScoped: false,
    };
  });
  // The rider app renders this list alone, so an empty array is a quiet board.
  return { alerts, partial: false };
}
