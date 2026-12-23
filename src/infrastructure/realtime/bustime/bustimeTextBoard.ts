import { stripHtml } from "../stripHtml";

const MAX_CLOCK_GAP_MINUTES = 5;
/** Longer waits than any bus is tracked for. */
const TRACKED_MINUTES = 90;

/** Minutes between the page's own clock and the read, whichever side of midnight they fall. */
function clockGap(clock: string | undefined, at: number, timeZone: string): number {
  const [, hour, minute, half] = /^(\d{1,2}):(\d{2}) ([AP])M$/u.exec(clock ?? "") ?? [];
  const [hours, minutes] = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  })
    .format(at)
    .split(":")
    .map(Number);
  const stated = (Number(hour) % 12) * 60 + Number(minute) + (half === "P" ? 720 : 0);
  const gap = Math.abs(stated - (hours! * 60 + minutes!));
  return Math.min(gap, 1440 - gap);
}

const text = (html: string) => stripHtml(html).replace(/\s+/gu, " ").trim();

/**
 * One line of the board, as the XML board's `pre`. A line that doesn't read has no live flag. The
 * day's last bus is marked as that instead of as live or scheduled, so only a far one is scheduled.
 */
function departure(html: string) {
  // The route is in `strong` and the destination after it, up to the countdown's own `strong`.
  const [route = "", destination = "", ...rest] = html
    .replace(/<!--.*?-->/gsu, "")
    .split(/<\/?strong\b[^>]*>/iu)
    .slice(1)
    .map(text);
  const line = rest.filter(Boolean).join(" ");
  const {
    hours,
    minutes,
    note = "",
  } = /^(?:(?<hours>\d+) H ?)?(?:(?<minutes>\d+) MINS?)?(?<note>.*)$/u.exec(line)?.groups ?? {};
  const wait = hours || minutes ? Number(hours ?? 0) * 60 + Number(minutes ?? 0) : undefined;
  const vehicle = /\(Vehicle ([^)]+)\)/u.exec(note)?.[1];
  const isScheduled =
    /\bSCH\b/u.test(note) ||
    (/\(Last vehicle for route\)/iu.test(note) && (wait ?? 0) > TRACKED_MINUTES);
  return {
    rn: route.replace(/^#/u, ""),
    fd: destination.replace(/^To /u, ""),
    pt: wait === undefined ? line.replace(/ ?\(.*$/u, "") : `${wait} MIN`,
    v: vehicle,
    scheduled: vehicle ? "false" : isScheduled ? "true" : undefined,
  };
}

/**
 * Reads the text page for one stop into the shape of the XML board. A page for another stop, or
 * one whose clock is not the read's, is no board at all.
 */
export function decodeTextBoard(html: string, observedAt: number, timeZone: string) {
  const [head = "", ...lines] = html.split(/<hr\s*\/?>/iu);
  const heading = text(head);
  const clock = /\bCurrently: (\d{1,2}:\d{2} [AP]M)\b/u.exec(heading)?.[1];
  if (!(clockGap(clock, observedAt, timeZone) <= MAX_CLOCK_GAP_MINUTES))
    throw new Error("BusTime text board has no current clock");
  const isQuiet = lines.some((line) =>
    /^no (?:service is scheduled for this stop|arrival times)\b/iu.test(text(line)),
  );
  return {
    stop: {
      id: /\bSelected Stop #: (\S+)/u.exec(heading)?.[1],
      pre: lines.filter((line) => /<strong\b[^>]*>\s*#/iu.test(line)).map(departure),
      ...(isQuiet && { noPredictionMessage: "No arrival times" }),
    },
  };
}
