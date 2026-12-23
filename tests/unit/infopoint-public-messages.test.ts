import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AlertSourceSchema, type AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { normalizeInfoPointPublicMessages } from "~/infrastructure/realtime/infoPointPublicMessages";
import contract from "../fixtures/infopoint-public-messages/contract.json";

const NOW = Date.parse("2030-03-05T18:00:00Z");
const source: AlertSource = Schema.decodeUnknownSync(AlertSourceSchema)({
  type: "json",
  parser: "infopoint-public-messages",
  url: "https://sample.test/InfoPoint/rest/PublicMessages/GetAllMessages",
});
const date = (iso: string) => `/Date(${Date.parse(iso)}-0600)/`;
const message = (id: number, overrides: Record<string, unknown> = {}) => ({
  MessageId: id,
  Header: `Fictional notice ${id}`,
  Message: `Fictional notice ${id}`,
  Effect: 4,
  Routes: [7],
  FromDate: date("2030-03-04T06:00:00Z"),
  ToDate: date("2030-03-05T06:00:00Z"),
  ...overrides,
});
const staticRoutes = () =>
  Effect.succeed({
    routeIds: new Set(["7", "13", "108"]),
    stopIds: new Set<string>(),
    routesByShortName: new Map<string, readonly string[]>(),
    stopsByCode: new Map<string, readonly string[]>(),
  });

function read(
  response: () => Response,
  overrides: Partial<Parameters<typeof fetchAgencyAlerts>[0]> = {},
) {
  return Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [source],
      fetch: vi.fn<typeof fetch>(async () => response()),
      now: () => NOW,
      timeZone: "America/Chicago",
      getSourceAgencyScope: staticRoutes,
      hostingTarget: "self-hosted",
      ...overrides,
    }),
  );
}
const board = (messages: unknown) => () => new Response(JSON.stringify(messages));

describe("InfoPoint public messages", () => {
  it.each(contract.valid)(
    "normalizes $name",
    ({ payload, timeZone, routeIds, routeLineMap, expected }) => {
      expect(
        normalizeInfoPointPublicMessages(payload, {
          timeZone,
          routeIds: routeIds ? new Set(routeIds) : undefined,
          routeLineMap: routeLineMap as Record<string, string> | undefined,
        }),
      ).toEqual(expected);
    },
  );

  it.each(contract.invalid)("rejects $name", ({ payload, timeZone, routeIds }) => {
    expect(() =>
      normalizeInfoPointPublicMessages(payload, { timeZone, routeIds: new Set(routeIds) }),
    ).toThrow();
  });

  it("never narrows a systemwide or unmappable notice from its wording", async () => {
    const snapshot = await read(
      board([
        message(1, { Routes: [], Header: "Crosstown buses detour at Sample Station" }),
        message(2, { Routes: [999], Message: "No service at Sample Station" }),
      ]),
      {
        manifest: { alertInterpretation: { routeNames: { "7": ["Crosstown"] } } },
        schematic: {
          stations: [{ id: "sample", name: "Sample Station", x: 0, y: 0, lines: ["7"] }],
        },
      },
    );

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts.map((alert) => alert.scope)).toEqual(["network", "network"]);
  });

  it("never reads an empty list as a clear board", async () => {
    const snapshot = await read(board([]));

    expect(snapshot).toMatchObject({ freshness: "stale", emptyBoard: true, alerts: [] });
  });

  it("fails the read on an HTTP error", async () => {
    const response = () => new Response(null, { status: 503 });

    await expect(read(response)).rejects.toThrow();
  });
});
