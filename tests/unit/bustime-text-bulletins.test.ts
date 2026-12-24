import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";

const board = (stop: string, names: string[]) =>
  `<ul><li>Selected Stop #: ${stop}</li></ul>${names.length ? "Service Bulletins:<br/>" : ""}${names
    .map(
      (name) =>
        `<a href="servicebulletindetail.jsp;jsessionid=AB12?serviceBulletinName=${name.replaceAll(" ", "+")}&amp;id=${stop}">${name}</a>`,
    )
    .join("")}`;
const bulletin = (subject: string, affected: string) =>
  `<hr/><table><tr><td><p><strong>Subject: </strong>${subject}</p></td></tr></table>
<table><tr><td><strong>Affected Service:</strong></td><td>${affected}</td></tr></table>
<table><tr><td>Use Lodi Street<br/>until further notice.</td></tr></table>
<hr/>`;

let serial = 0;
let clock = Date.now();
const read = (
  boards: Record<string, string | undefined>,
  origin = `https://sample.test/${++serial}`,
) =>
  Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      timeZone: "America/New_York",
      now: () => clock,
      keepFailedPages: true,
      sources: [
        {
          type: "web",
          parser: "bustime-text-bulletins",
          url: `${origin}/eta.jsp`,
          routeStops: { "Sy 84": "1", "Sy 16": "2", "Sy 10": "3" },
        },
      ],
      fetch: (async (input) => {
        const url = new URL(String(input));
        const name = url.searchParams.get("serviceBulletinName");
        if (name)
          return new Response(
            bulletin(name, name === "Holiday" ? "System-Wide" : "Sy84 [Mattydale]"),
          );
        const page = boards[url.searchParams.get("route")!];
        return page === undefined ? new Response("", { status: 503 }) : new Response(page);
      }) as typeof fetch,
    }),
  );

describe("BusTime text bulletins", () => {
  it("scopes a bulletin to the boards that list it, and a system-wide one to the network", async () => {
    const feed = await read({
      SY84: board("1", ["Holiday", "DETOUR Lodi"]),
      SY16: board("2", ["Holiday", "DETOUR Lodi"]),
      SY10: board("3", ["Holiday"]),
    });
    expect(feed.freshness).not.toBe("stale");
    expect(
      feed.alerts.map((alert) => [alert.title, alert.affectedRouteIds, alert.serviceChange]),
    ).toEqual([
      ["Holiday", undefined, undefined],
      ["DETOUR Lodi", ["Sy 84"], "detour"],
    ]);
  });
  it("reads partial when a board shows another page", async () => {
    const feed = await read({
      SY84: board("1", ["Holiday"]),
      SY16: "<h1>Welcome</h1>",
      SY10: board("3", []),
    });
    expect(feed.freshness).toBe("stale");
    expect(feed.alerts).toHaveLength(1);
  });
  it("keeps a failed route's last good bulletins and reads partial", async () => {
    const boards = {
      SY84: board("1", ["DETOUR Lodi"]),
      SY16: board("2", []),
      SY10: board("3", []),
    };
    await read(boards, "https://sample.test/kept");
    clock += 15 * 60_000;
    const feed = await read({ ...boards, SY84: undefined }, "https://sample.test/kept");
    expect(feed.freshness).toBe("stale");
    expect(feed.alerts.map((alert) => alert.title)).toEqual(["DETOUR Lodi"]);
  });
  it("reuses the assembled result without reading a page until a board is due", async () => {
    const origin = "https://sample.test/reused";
    const boards = {
      SY84: board("1", ["DETOUR Lodi"]),
      SY16: board("2", []),
      SY10: board("3", []),
    };
    await read(boards, origin);
    clock += 10 * 60_000;
    const feed = await read({}, origin);
    expect(feed.alerts.map((alert) => alert.title)).toEqual(["DETOUR Lodi"]);
    clock += 5 * 60_000;
    await expect(read({ ...boards, SY84: undefined }, origin)).resolves.toMatchObject({
      freshness: "stale",
    });
    // A partial result is soon read again, so a failed board can't hide a new bulletin for long.
    const added = { ...boards, SY84: board("1", ["DETOUR Lodi", "Holiday"]) };
    clock += 60_000;
    await expect(read(added, origin)).resolves.toMatchObject({ freshness: "stale" });
    clock += 2 * 60_000;
    const retried = await read(added, origin);
    expect(retried.freshness).not.toBe("stale");
    expect(retried.alerts.map((alert) => alert.title)).toEqual(["DETOUR Lodi", "Holiday"]);
  });
  it("fails when most boards are unreadable", async () => {
    await expect(read({ SY84: board("1", []) })).rejects.toThrow();
  });
});
