import { noticeOfId, type Send, type Sequence } from "./model";

export interface PushPayload {
  title?: string;
  body?: string;
  tag?: string;
  data?: { agencyId?: string; alertId?: string; lineId?: string; routeId?: string; url?: string };
}

/**
 * What a push says it is. A recovery's title starts with its mark (a check for resumed, a
 * warning for "service update"); every other title is an alert, including a late push whose
 * text only names the target. The notice comes from the text, else from the alert ID, and
 * a wording the text does not carry is read from what the feed listed under that ID.
 */
export function describePush(
  payload: PushPayload,
  seq: Sequence,
  t: number,
): Omit<Send, "t" | "rider" | "status"> {
  const data = payload.data ?? {};
  const marker = /N(\d+) rev(\d+)/.exec(payload.body ?? "");
  const alertId = data.alertId ?? "";
  const recovery = /^(✅|⚠️)/u.test(payload.title ?? "");
  const listed = seq.listings
    .filter((listing) => listing.id === alertId && listing.from <= t)
    .sort((a, b) => b.from - a.from)[0];
  return {
    agencyId: data.agencyId ?? "",
    phase: recovery ? "recovery" : "active",
    notice: marker ? Number(marker[1]) : noticeOfId(alertId),
    rev: recovery ? -1 : marker ? Number(marker[2]) : (listed?.rev ?? -1),
    alertId,
    target: data.lineId ? `line:${data.lineId}` : data.routeId ? `route:${data.routeId}` : "-",
    tag: payload.tag ?? "",
  };
}
