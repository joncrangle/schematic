const WALL_CLOCK = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;

const QUARTER_HOUR = 900_000;
const MAX_OFFSETS = 4_096;

interface Zone {
  readonly formatter: Intl.DateTimeFormat;
  readonly offsets: Map<number, number>;
}
const zones = new Map<string, Zone>();

/** Building and running a formatter is slow, and an offset only changes on a quarter hour. */
function zoneOffset(timeZone: string, epoch: number): number {
  let zone = zones.get(timeZone);
  if (!zone) {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    zone = { formatter, offsets: new Map() };
    zones.set(timeZone, zone);
  }
  const start = Math.floor(epoch / QUARTER_HOUR) * QUARTER_HOUR;
  let offset = zone.offsets.get(start);
  if (offset === undefined) {
    const parts = Object.fromEntries(
      zone.formatter.formatToParts(start).map(({ type, value }) => [type, Number(value)]),
    );
    const { year, month, day, hour, minute, second } = parts;
    offset = Date.UTC(year, month - 1, day, hour, minute, second) - start;
    if (zone.offsets.size >= MAX_OFFSETS) zone.offsets.clear();
    zone.offsets.set(start, offset);
  }
  return offset;
}

/** Resolves an offset-free local `YYYY-MM-DD HH:MM:SS` in an IANA zone, including DST. */
export function parseWallClock(value: string, timeZone: string, near?: number): number {
  const match = WALL_CLOCK.exec(value);
  if (!match) throw new Error(`Invalid local time: ${value}`);
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const target = Date.UTC(year, month - 1, day, hour, minute, second);
  if (new Date(target).toISOString().slice(0, 19).replace("T", " ") !== value)
    throw new Error(`Invalid local time: ${value}`);
  const asUtc = (epoch: number) => epoch + zoneOffset(timeZone, epoch);
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const next = target - (asUtc(candidate) - candidate);
    if (next === candidate) break;
    candidate = next;
  }
  // Skipped spring-forward times don't exist.
  if (asUtc(candidate) !== target) throw new Error(`Nonexistent local time: ${value}`);
  // Repeated fall-back times resolve to their first instant, or the one nearest `near`.
  if (near === undefined) return candidate;
  return [candidate - 3_600_000, candidate + 3_600_000]
    .filter((other) => asUtc(other) === target)
    .reduce(
      (best, other) => (Math.abs(other - near) < Math.abs(best - near) ? other : best),
      candidate,
    );
}

const US_CLOCK = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) ([AP])M$/;

/** Rewrites a .NET `M/D/YYYY h:mm:ss AM` stamp as `YYYY-MM-DD HH:MM:SS`, or undefined if it isn't one. */
export function usWallClock(value: string): string | undefined {
  const [, month, day, year, hour, minute, second, half] = US_CLOCK.exec(value) ?? [];
  if (!half || Number(hour) < 1 || Number(hour) > 12) return undefined;
  const hours = (Number(hour) % 12) + (half === "P" ? 12 : 0);
  const pad = (part: string | number | undefined) => String(part).padStart(2, "0");
  const wall = `${year}-${pad(month)}-${pad(day)} ${pad(hours)}:${minute}:${second}`;
  const time = Date.parse(`${wall.replace(" ", "T")}Z`);
  // Dates that don't exist roll over or fail to parse.
  return new Date(time || 0).toISOString().startsWith(wall.replace(" ", "T")) ? wall : undefined;
}
