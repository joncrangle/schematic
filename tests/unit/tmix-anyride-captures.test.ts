import { describe, expect, it } from "vitest";
import { parseTmixStopResponse } from "~/infrastructure/realtime/tmix/tmixCallsDecoder";
import { buildTmixMessageFeed } from "~/infrastructure/realtime/tmix/tmixMessageAlerts";
import { tmixFixture } from "../fixtures/realtime/tmix-wire-fixtures";

const encode = (text: string) => new TextEncoder().encode(text);

/**
 * Captures from a second AnyRide tenant (2026-10-15, weekday service hours),
 * kept as wire evidence for the message adapter, the profile header and the
 * duplicate-fix collapse. See tests/fixtures/realtime/tmix/README.md.
 */
describe("AnyRide tenant capture: service messages", () => {
  const response = parseTmixStopResponse(encode(tmixFixture("calls.linx.profile.json")));

  it("attributes the route from the call the message names and scopes it to the queried stop", () => {
    const feed = buildTmixMessageFeed([{ stopId: "STOP-A", routeIds: ["4", "9"] }], [response], {
      operatorPrefix: "9000",
      now: 1_000,
    });

    expect(feed?.alerts[0]).toMatchObject({
      id: "TX1027190",
      routeIds: ["4"],
      targets: [{ routeId: "4", stopId: "STOP-A" }],
    });
  });
});
