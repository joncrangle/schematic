import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { decodeGenericJsonAlertFeed } from "~/infrastructure/realtime/genericJsonAlertDecoder";
import shapeContract from "../fixtures/generic-json/contract.json";

describe("generic JSON alert decoder", () => {
  it.each([
    {
      name: "a wall clock in the spring-forward gap",
      timestamp: "2024-03-10T02:30:00Z",
      expected: Date.parse("2026-10-16T12:00:00Z"),
    },
    {
      name: "fractional seconds retain millisecond precision",
      timestamp: "2024-01-15T12:34:56.789123Z",
      expected: Date.parse("2024-01-15T17:34:56.789Z"),
    },
  ])("parses agency-local timestamps for $name", async ({ timestamp, expected }) => {
    const now = Date.parse("2026-10-16T12:00:00Z");
    const feed = await Effect.runPromise(
      decodeGenericJsonAlertFeed(
        [{ id: "dst-case", title: "DST case", activePeriod: { start: timestamp } }],
        now,
        { timestampMode: "agency-local-wall-clock", timeZone: "America/Toronto" },
      ),
    );

    expect(feed.alerts[0]?.startsAt).toBe(expected);
  });

  it.each(shapeContract)(
    "matches the shared JSON contract: $name",
    async ({ payload, valid, expected }) => {
      const outcome = await Effect.runPromise(
        decodeGenericJsonAlertFeed(payload, 1791993600000),
      ).then(
        (value) => ({ ok: true as const, value: JSON.parse(JSON.stringify(value)), error: "" }),
        (error) => ({ ok: false as const, value: null, error: String(error) }),
      );
      expect({
        ok: outcome.ok,
        value: outcome.ok ? outcome.value : null,
        invalidFeedError: !outcome.ok && outcome.error.includes("Invalid JSON alert feed"),
      }).toEqual({
        ok: valid,
        value: valid ? expected : null,
        invalidFeedError: !valid,
      });
    },
  );

  it("treats whitespace-only optional upstream strings as absent", async () => {
    const feed = await Effect.runPromise(
      decodeGenericJsonAlertFeed({
        routes: [
          {
            id: "   ",
            route: "   ",
            effect: "   ",
            effectDesc: "   ",
            accessibility: "   ",
          },
        ],
      }),
    );

    expect(feed.alerts).toEqual([
      expect.objectContaining({
        id: expect.stringMatching(/^json-alert-[0-9a-f]{16}$/u),
        lineId: undefined,
        routeIds: undefined,
        category: undefined,
        effect: undefined,
      }),
    ]);
  });
});
