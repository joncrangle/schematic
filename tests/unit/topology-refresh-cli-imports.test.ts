import { expect, it, vi } from "vitest";

// The package exists only inside the Vite build, so plain Bun cannot resolve it.
vi.mock("server-only", () => {
  throw new Error("server-only is unavailable to scripts");
});

it("loads the portable refresh CLI without the server-only build boundary", async () => {
  await expect(import("../../scripts/refresh-topology")).resolves.toMatchObject({
    runTopologyRefreshCli: expect.any(Function),
  });
}, 30_000);
