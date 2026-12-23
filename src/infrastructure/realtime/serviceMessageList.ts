import * as Schema from "effect/Schema";

const OptionalText = Schema.optional(Schema.NullOr(Schema.String));
const Row = Schema.Struct({
  created: Schema.String,
  active: Schema.Boolean,
  alert_heading: OptionalText,
  alert_body: OptionalText,
  ada_heading: OptionalText,
  ada_message: OptionalText,
});
const decodeRow = Schema.decodeUnknownOption(Row);
const CREATED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

/**
 * Reads the cached message lists behind a rail operator's status banner. A row that can't be read
 * leaves the read partial, so one bad row never hides the others.
 */
export function normalizeServiceMessageList(payload: unknown) {
  const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(payload);
  let unread = 0;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeRow(value);
    const row = decoded._tag === "Some" ? decoded.value : undefined;
    if (row?.active === false) return [];
    const isAccess = !row?.alert_body?.trim();
    const text = (isAccess ? row?.ada_message : row?.alert_body)?.trim();
    if (
      !row ||
      !text ||
      !CREATED.test(row.created) ||
      !Number.isFinite(new Date(row.created).getTime())
    ) {
      unread++;
      return [];
    }
    const message = text.replace(/^General Message:\s*/, "");
    const heading = (isAccess ? row.ada_heading : row.alert_heading)?.trim();
    // Without a heading of its own, a message may open with a caption in capitals.
    const end = message.indexOf(": ");
    const caption = end > 0 && !/[a-z]/.test(message.slice(0, end)) ? message.slice(0, end) : "";
    const body = heading ? message : caption ? message.slice(end + 2).trim() : "";
    return [
      {
        id: row.created,
        title: heading || caption || message,
        ...(body ? { description: body } : {}),
        posted_at: row.created,
        category: isAccess ? "accessibility" : "service",
        effect: "UNKNOWN_EFFECT",
        // Trains and stations are named only in prose.
        stopScoped: false,
      },
    ];
  });
  if (unread > 0 && unread === rows.length) throw new Error("Unreadable service message list");
  return { alerts, partial: unread > 0 };
}
