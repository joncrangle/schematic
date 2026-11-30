import { describe, expect, it } from "vitest";
import type { ArrivalPrediction } from "~/domain/surface/types";
import { readStationCallStatus } from "~/infrastructure/realtime/stationTripDecoder";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const NOW_SEC = 1_700_000_000;

function skip(sequence: number, stopId?: string): Uint8Array {
  return encodeMessage(
    2,
    concatBuffers(
      encodeVarintField(1, sequence),
      ...(stopId ? [encodeString(4, stopId)] : []),
      encodeVarintField(5, 1),
    ),
  );
}

function entity(tripId: string, ...updates: Uint8Array[]): Uint8Array {
  return encodeMessage(
    2,
    concatBuffers(
      encodeString(1, tripId),
      ...updates.map((fields) =>
        encodeMessage(
          3,
          concatBuffers(
            encodeMessage(1, concatBuffers(encodeString(1, tripId), encodeString(5, "loop"))),
            fields,
          ),
        ),
      ),
    ),
  );
}

function retained(
  stopSequence: number,
  call: Partial<Pick<ArrivalPrediction, "tripId" | "statedZeroSequence">> = {},
): ArrivalPrediction {
  return {
    tripId: "lap",
    routeId: "loop",
    directionId: 0,
    stopId: "hub",
    stopSequence,
    predictedTime: (NOW_SEC + 300) * 1000,
    delaySeconds: 0,
    scheduleRelationship: "SCHEDULED",
    isRealtime: true,
    ...call,
  };
}

describe("station call status", () => {
  it("withdraws only the skipped visit of a loop trip to one stop", () => {
    const status = readStationCallStatus(encodeFeed(NOW_SEC, [entity("lap", skip(9, "hub"))]));

    expect([retained(1), retained(9)].map(status.withdraws)).toEqual([false, true]);
  });

  it.each([
    { origin: "a stated zero sequence", call: { statedZeroSequence: true }, withdrawn: true },
    { origin: "no sequence evidence", call: {}, withdrawn: false },
  ])(
    "matches a skip at sequence zero without a stop to a call with $origin ($withdrawn)",
    ({ call, withdrawn }) => {
      const status = readStationCallStatus(encodeFeed(NOW_SEC, [entity("lap", skip(0))]));

      expect(status.withdraws(retained(0, call))).toBe(withdrawn);
    },
  );

  it("takes nothing from an entity with a malformed later update", () => {
    const deleted = encodeMessage(
      1,
      concatBuffers(encodeString(1, "gone"), encodeVarintField(4, 7)),
    );
    // A stop update whose declared length overruns its trip update.
    const truncated = new Uint8Array([0x12, 0x7f]);
    const status = readStationCallStatus(
      encodeFeed(NOW_SEC, [
        entity("healthy"),
        encodeMessage(
          2,
          concatBuffers(
            encodeString(1, "broken"),
            encodeMessage(
              3,
              concatBuffers(encodeMessage(1, encodeString(1, "lap")), skip(9, "hub")),
            ),
            encodeMessage(3, deleted),
            encodeMessage(3, truncated),
          ),
        ),
      ]),
    );
    const lap = retained(9);
    const gone = retained(1, { tripId: "gone" });

    expect({
      listed: [lap, gone].map(status.lists),
      withdrawn: [lap, gone].map(status.withdraws),
    }).toEqual({ listed: [false, false], withdrawn: [false, false] });
  });
});
