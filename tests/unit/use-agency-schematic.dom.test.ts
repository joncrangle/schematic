// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { createRoot, flush } from "solid-js";
import { agencySchematicLoaders } from "virtual:agency-schematics";
import { useAgencySchematic } from "~/hooks/useAgencySchematic";

const [first] = Object.keys(agencySchematicLoaders);
const retryId = "retry-test-agency";

describe("useAgencySchematic", () => {
  it("retries a failed chunk import after a backoff", async () => {
    vi.useFakeTimers();
    const real = agencySchematicLoaders[first!]!;
    let calls = 0;
    const loaders = agencySchematicLoaders as Record<string, () => Promise<unknown>>;
    loaders[retryId] = () => (++calls === 1 ? Promise.reject(new Error("offline")) : real());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await createRoot(async (dispose) => {
        const schematic = useAgencySchematic(() => retryId);
        await vi.advanceTimersByTimeAsync(0);
        flush();
        expect(schematic()).toBeUndefined();
        expect(calls).toBe(1);

        await vi.advanceTimersByTimeAsync(1_000);
        flush();
        expect(calls).toBe(2);
        await vi.waitFor(() => {
          flush();
          expect(schematic()).toBeDefined();
        });
        dispose();
      });
    } finally {
      delete loaders[retryId];
      warn.mockRestore();
      vi.useRealTimers();
    }
  });
});
