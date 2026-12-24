import { stripHtml } from "./stripHtml";

/** A bulletin's own page, as far as a rider needs it. */
export interface BusTimeTextBulletin {
  readonly subject: string;
  readonly networkWide: boolean;
  /** Route codes from `Sy84 [Mattydale]`, empty where the line says anything else. */
  readonly codes: readonly string[];
  readonly details: string;
}

/**
 * The bulletin names a BusTime text board lists for one stop. A page that doesn't name that stop,
 * such as the home page a retired stop returns, throws rather than reading as no bulletins.
 */
export function parseBusTimeTextBoard(html: string, stopId: string): string[] {
  if (!new RegExp(`Selected Stop #:\\s*${stopId.replace(/\W/gu, "")}\\s*<`, "u").test(html))
    throw new Error("BusTime text board does not name the stop");
  const links = html.matchAll(
    /href="servicebulletindetail\.jsp(?:;jsessionid=[^?"]*)?\?serviceBulletinName=([^&"]*)/gu,
  );
  const names = Array.from(links, ([, name]) => new URLSearchParams(`n=${name}`).get("n")!.trim());
  // A heading with no link this can read means the markup changed, not that nothing is listed.
  if (!names.every(Boolean) || (!names.length && /Service Bulletins:/u.test(html)))
    throw new Error("Unreadable BusTime bulletin list");
  return [...new Set(names)];
}

/** Throws where the page carries no bulletin, which the tracker serves for a name it dropped. */
export function parseBusTimeTextBulletin(html: string): BusTimeTextBulletin {
  const match =
    /<strong>Subject:\s*<\/strong>([\s\S]*?)<\/p>[\s\S]*?<strong>Affected Service:<\/strong><\/td>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>\s*<\/table>\s*(?:<table>\s*<tr>\s*<td>([\s\S]*?)<\/td>\s*<\/tr>\s*<\/table>)?\s*<hr\s*\/>/u.exec(
      html,
    );
  const subject = match && stripHtml(match[1]).trim();
  if (!match || !subject) throw new Error("Unreadable BusTime bulletin");
  const affected = stripHtml(match[2].replace(/<br\s*\/?>/giu, "\n")).trim();
  const entry = /([A-Za-z0-9]+)\s*\[[^\]]*\]/gu;
  const unread = affected.replace(entry, "").replace(/[\s,;]/gu, "");
  return {
    subject,
    networkWide: /^system-?wide$/iu.test(affected),
    codes: unread ? [] : Array.from(affected.matchAll(entry), ([, code]) => code.toUpperCase()),
    details: stripHtml((match[3] ?? "").replace(/<br\s*\/?>/giu, "\n")).trim(),
  };
}

/**
 * The bulletins as the `sb` records the BusTime JSON parser reads, so both ways of reading a tracker
 * name, scope and identify them alike. A bulletin takes the routes its own page names. Where that
 * page names none this agency has, or couldn't be read, it takes the routes whose boards list it,
 * which includes any other route serving those stops.
 */
export function busTimeTextRecords(
  listed: ReadonlyMap<string, readonly string[]>,
  bulletins: ReadonlyMap<string, BusTimeTextBulletin>,
  routeIds: ReadonlyMap<string, string>,
) {
  return Array.from(listed, ([name, routes]) => {
    const bulletin = bulletins.get(name);
    const subject = bulletin?.subject ?? name;
    const named = bulletin?.codes.map((code) => routeIds.get(code)) ?? [];
    const affected = named.length && named.every((id) => id !== undefined) ? named : routes;
    return {
      sb: {
        nm: name,
        sbj: subject,
        dtl: bulletin?.details || subject,
        efct: /^\s*detour\b/iu.test(subject) ? "Detour" : null,
        srvc: bulletin?.networkWide ? [] : affected.map((rt) => ({ rt })),
      },
    };
  });
}
