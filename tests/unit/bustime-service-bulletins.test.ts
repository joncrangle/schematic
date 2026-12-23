import { describe, expect, it } from "vitest";
import { normalizeBusTimeServiceBulletins } from "~/infrastructure/realtime/bustimeServiceBulletins";
import contract from "../fixtures/bustime-service-bulletins/contract.json";

describe("BusTime service bulletins", () => {
  it("matches the contract shared with the daemon", () => {
    expect(normalizeBusTimeServiceBulletins(contract.input)).toEqual(contract.output);
  });

  it("keeps a bulletin's identity through an edit", () => {
    const [before] = normalizeBusTimeServiceBulletins([contract.input[0]]).alerts;
    const [after] = normalizeBusTimeServiceBulletins([contract.edited]).alerts;
    expect(after.description).not.toBe(before.description);
    expect(after.id).toBe(before.id);
  });

  it("fails rather than reading a quiet board from an error document", () => {
    expect(() => normalizeBusTimeServiceBulletins({ "bustime-response": {} })).toThrow();
  });
});
