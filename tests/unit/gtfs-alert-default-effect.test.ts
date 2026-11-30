import { Effect } from "effect";
import { expect, it } from "vitest";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { concatBuffers, encodeFeed, encodeMessage, encodeString } from "../helpers/gtfs-rt-binary";

const now = Date.UTC(2026, 10, 29);
const header = encodeMessage(10, encodeMessage(1, encodeString(1, "Pier Street notice")));
const feed = encodeFeed(now / 1000, [
  encodeMessage(2, concatBuffers(encodeString(1, "sample"), encodeMessage(5, header))),
]);

it.each([
  { defaultEffect: "UNKNOWN_EFFECT" as const, severity: "degraded" },
  { defaultEffect: undefined, severity: "normal" },
])(
  "rates an alert with no effect $severity when the source default is $defaultEffect",
  async ({ defaultEffect, severity }) => {
    const snapshot = await Effect.runPromise(
      fetchAgencyAlerts({
        agencyId: "sample",
        sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", defaultEffect }],
        manifest: {
          alertInterpretation: {
            rules: [
              {
                match: { effects: ["UNKNOWN_EFFECT"] },
                result: { kind: "delay", severity: "degraded" },
              },
            ],
          },
        },
        fetch: (async () => new Response(Uint8Array.from(feed))) as typeof fetch,
        now: () => now,
        timeZone: "UTC",
      }),
    );
    expect(snapshot.alerts).toMatchObject([{ severity }]);
  },
);
