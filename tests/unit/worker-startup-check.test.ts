import { describe, expect, it, vi } from "vitest";
import { activeStartupMs, runStartupCheck } from "../../scripts/check-worker-startup";

describe("check:worker-startup", () => {
  it("counts every profile sample except idle time", () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: { functionName: "(root)" } },
        { id: 2, callFrame: { functionName: "(idle)" } },
        { id: 3, callFrame: { functionName: "decodeManifest" } },
      ],
      samples: [3, 2, 1, 3],
      timeDeltas: [4000, 90_000, 1000, 5000],
    };

    expect(activeStartupMs(profile)).toBe(10);
  });

  it("skips profiling where the host asks for it", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(runStartupCheck({ SKIP_WORKER_STARTUP_CHECK: "true" })).toBe(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("skipped"));
    } finally {
      log.mockRestore();
    }
  });
});
