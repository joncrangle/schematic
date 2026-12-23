import * as Schema from "effect/Schema";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Row = Schema.Struct({
  sb: Schema.Struct({
    nm: Schema.String,
    sbj: Text,
    dtl: Text,
    brf: Text,
    efct: Text,
    mod: Text,
    srvc: Schema.Array(Schema.Struct({ rt: Text })),
  }),
});
const decodeRow = Schema.decodeUnknownOption(Row);

/**
 * Reads the bare array of Clever Devices service bulletins a BusTime rider site serves. A bulletin
 * states no period, so it applies while listed. A row that can't be read leaves the read partial.
 */
export function normalizeBusTimeServiceBulletins(payload: unknown) {
  const rows = Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(payload);
  let unread = 0;
  const alerts = rows.flatMap((value) => {
    const decoded = decodeRow(value);
    const row = decoded._tag === "Some" ? decoded.value.sb : undefined;
    const name = row?.nm.trim();
    const title = row?.sbj?.trim() || name;
    if (!row || !name || !title) {
      unread++;
      return [];
    }
    const named = row.srvc.map((service) => service.rt?.trim() ?? "");
    // An entry naming no route, such as a stop, leaves the bulletin network-wide.
    const routes = named.every(Boolean) ? [...new Set(named)] : [];
    return [
      {
        id: `${name}|${row.mod?.trim() ?? ""}`,
        title,
        description: row.dtl?.trim() || row.brf?.trim() || title,
        category: "service",
        effect: row.efct?.trim() === "Detour" ? "DETOUR" : "UNKNOWN_EFFECT",
        ...(routes.length ? { routes } : {}),
        stopScoped: false,
      },
    ];
  });
  if (unread > 0 && unread === rows.length) throw new Error("Unreadable service bulletins");
  return { alerts, partial: unread > 0 };
}
