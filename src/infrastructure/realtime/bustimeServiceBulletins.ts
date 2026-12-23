import * as Schema from "effect/Schema";

const Text = Schema.optional(Schema.NullOr(Schema.String));
const Row = Schema.Struct({
  sb: Schema.Struct({
    nm: Schema.String,
    sbj: Text,
    dtl: Text,
    brf: Text,
    efct: Text,
    srvc: Schema.Array(Schema.Struct({ rt: Text })),
  }),
});
const decodeRow = Schema.decodeUnknownOption(Row);

/**
 * Reads the bare array of Clever Devices service bulletins a BusTime rider site serves. A bulletin
 * states no period, so it applies while listed. A row that can't be read leaves the read partial.
 * The name alone identifies a bulletin, so that an edit doesn't end it and start another.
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
        id: name,
        named: [...new Set(named.filter(Boolean))].sort().join(","),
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
  return { alerts: identify(alerts), partial: unread > 0 };
}

/** A name listed more than once also takes its routes, and a count where those match too. */
function identify<Alert extends { id: string; named: string }>(alerts: readonly Alert[]) {
  const listed = new Map<string, number>();
  for (const { id } of alerts) listed.set(id, (listed.get(id) ?? 0) + 1);
  const taken = new Map<string, number>();
  return alerts.map(({ named, ...alert }) => {
    if (listed.get(alert.id) === 1) return alert;
    const key = `${alert.id}|${named}`;
    const count = (taken.get(key) ?? 0) + 1;
    taken.set(key, count);
    return { ...alert, id: count === 1 ? key : `${key}|${count}` };
  });
}
