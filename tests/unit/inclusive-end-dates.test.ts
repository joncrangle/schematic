import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { makeTestProvider } from "../helpers/agency-fixtures";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

type Period = readonly [start: string, end: string];
const seconds = (instant: string) => Date.parse(instant) / 1000;

/** Fields 1, 2 and 3 are the legacy, communication and impact periods. */
const protobuf = (periods: readonly Period[], field: number) =>
  new Uint8Array(
    encodeFeed(seconds("2026-01-01T00:00:00Z"), [
      encodeMessage(
        2,
        concatBuffers(
          encodeString(1, "notice"),
          encodeMessage(
            5,
            concatBuffers(
              ...periods.map(([start, end]) =>
                encodeMessage(
                  field,
                  concatBuffers(
                    encodeVarintField(1, seconds(start)),
                    encodeVarintField(2, seconds(end)),
                  ),
                ),
              ),
              encodeMessage(5, encodeString(2, "41")),
            ),
          ),
        ),
      ),
    ]),
  );

const json = (periods: readonly Period[]) =>
  JSON.stringify({
    header: { gtfs_realtime_version: "2.0", timestamp: seconds("2026-01-01T00:00:00Z") },
    entity: [
      {
        id: "notice",
        alert: {
          active_period: periods.map(([start, end]) => ({
            start: seconds(start),
            end: seconds(end),
          })),
          informed_entity: [{ route_id: "41" }],
        },
      },
    ],
  });

async function read(
  body: BodyInit,
  format: "protobuf" | "json",
  now: string,
  inclusiveEndDates?: boolean,
) {
  const { manifest } = makeTestProvider({ alertInterpretation: { inclusiveEndDates } });
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: manifest.id,
      manifest: { alertInterpretation: manifest.alertInterpretation },
      sources: [{ type: "gtfs-rt", url: "https://transit.example.test/alerts", format }],
      fetch: async () => new Response(body),
      now: () => Date.parse(now),
      timeZone: "America/Chicago",
    }),
  );
  return snapshot.alerts[0]!;
}

const from = "2026-02-01T06:00:00Z";
const march3 = "2026-03-03T06:00:00Z";

describe.each([
  ["protobuf", (periods: readonly Period[]) => protobuf(periods, 1)],
  ["json", json],
] as const)("inclusive end dates in %s", (format, encode) => {
  it.each<[string, readonly Period[], string, string]>([
    ["through the stated day", [[from, march3]], "2026-03-04T05:59:00Z", "active"],
    ["until that day is over", [[from, march3]], "2026-03-04T06:00:00Z", "expired"],
    [
      "through a short clock-change day",
      [[from, "2026-03-08T06:00:00Z"]],
      "2026-03-09T04:59:00Z",
      "active",
    ],
    [
      "no later after a short day",
      [[from, "2026-03-08T06:00:00Z"]],
      "2026-03-09T05:00:00Z",
      "expired",
    ],
    [
      "through a long clock-change day",
      [[from, "2026-11-01T05:00:00Z"]],
      "2026-11-02T05:59:00Z",
      "active",
    ],
    [
      "no later after a long day",
      [[from, "2026-11-01T05:00:00Z"]],
      "2026-11-02T06:00:00Z",
      "expired",
    ],
    ["on its only day", [[march3, march3]], "2026-03-03T18:00:00Z", "active"],
    ["no longer than its only day", [[march3, march3]], "2026-03-04T06:00:00Z", "expired"],
    [
      "on the first of two separate days",
      [
        [march3, march3],
        ["2026-03-08T06:00:00Z", "2026-03-09T05:00:00Z"],
      ],
      "2026-03-03T18:00:00Z",
      "active",
    ],
    [
      "only to a stated clock time",
      [[from, "2026-03-03T18:00:00Z"]],
      "2026-03-03T18:00:00Z",
      "expired",
    ],
  ])("keeps a notice %s", async (_, periods, now, lifecycle) => {
    expect((await read(encode(periods), format, now, true)).lifecycle).toBe(lifecycle);
  });

  it("keeps the published end unless declared", async () => {
    const alert = await read(encode([[from, march3]]), format, "2026-03-03T07:00:00Z");
    expect(alert.lifecycle).toBe("expired");
  });
});

it("extends an impact period too", async () => {
  const alert = await read(protobuf([[from, march3]], 3), "protobuf", "2026-03-03T18:00:00Z", true);
  expect(alert.impactPeriods?.[0]?.endsAt).toBe(Date.parse("2026-03-04T06:00:00Z"));
});
