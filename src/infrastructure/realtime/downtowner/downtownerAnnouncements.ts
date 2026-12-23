import * as Schema from "effect/Schema";
import { readRows } from "../vendorRows";

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const decodeAnnouncement = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Int,
    title: OptionalText,
    message: OptionalText,
  }),
);

/** Reads the announcements a Downtowner rider map shows. They state no dates, routes or stops. */
export function normalizeDowntownerAnnouncements(payload: unknown) {
  const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(payload);
  const { items, partial } = readRows(rows, (value) => {
    const row = decodeAnnouncement(value);
    const [title, message] = [row.title?.trim(), row.message?.trim()];
    if (!title && !message) throw new Error("Unreadable Downtowner announcement");
    return {
      id: String(row.id),
      title: title || message!,
      ...(title && message ? { description: message } : {}),
      effect: "UNKNOWN_EFFECT",
      stopScoped: false,
    };
  });
  return { alerts: items, partial };
}
