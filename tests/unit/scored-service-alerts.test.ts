import { describe, expect, it } from "vitest";
import { normalizeScoredServiceAlerts } from "~/infrastructure/realtime/scoredServiceAlerts";
import contract from "../fixtures/scored-service-alerts/contract.json";

describe("scored service alerts", () => {
  it("matches the contract shared with the daemon", () => {
    expect(normalizeScoredServiceAlerts(contract.input)).toEqual(contract.output);
  });

  it("tells a quiet board from a failed one", () => {
    const board = (ErrorCode: string) => ({
      CTAAlerts: { ErrorCode, ErrorMessage: "", Alert: [] },
    });
    expect(normalizeScoredServiceAlerts(board("25"))).toEqual({ alerts: [], partial: false });
    for (const code of ["0", "900"])
      expect(() => normalizeScoredServiceAlerts(board(code))).toThrow();
  });
});
