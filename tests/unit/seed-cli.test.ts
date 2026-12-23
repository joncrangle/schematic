import { afterEach, expect, it, vi } from "vitest";
import * as seedCore from "../../scripts/lib/gtfs-seeder-core";
import { runSeedCli } from "../../scripts/seed";

vi.mock("~/agencies/agencyCatalog", async () => {
  const { testAgencyCatalog } = await import("../helpers/agency-fixtures");
  return { agencyCatalog: testAgencyCatalog };
});

const originalExitCode = process.exitCode;
const originalIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

afterEach(() => {
  process.exitCode = originalExitCode;
  if (originalIsTTY) Object.defineProperty(process.stdin, "isTTY", originalIsTTY);
  else Reflect.deleteProperty(process.stdin, "isTTY");
  vi.restoreAllMocks();
});

it("requires explicit agency selection for noninteractive database initialization", async () => {
  vi.spyOn(process, "argv", "get").mockReturnValue(["bun", "seed.js", "--database-only"]);
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
  const fetchArchives = vi
    .spyOn(seedCore, "fetchAllAgencyArchives")
    .mockRejectedValue(new Error("Unexpected feed request"));
  await expect(runSeedCli()).rejects.toThrow(/--agency.*--scope/);
  expect(fetchArchives).not.toHaveBeenCalled();
});

it("reports incomplete first-run initialization when only some selected agencies seed", async () => {
  vi.spyOn(process, "argv", "get").mockReturnValue([
    "bun",
    "seed.js",
    "--database-only",
    "--agency=sample,regional",
  ]);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(seedCore, "fetchAllAgencyArchives").mockImplementation(async (config) => {
    if (config.id === "regional")
      throw new seedCore.FeedFetchError(config.id, config.feeds[0], "HTTP 503");
    return { buffers: config.feeds.map(() => Buffer.from("fixture")), failures: [] };
  });
  const seed = vi.spyOn(seedCore, "seedAgencySqlite").mockResolvedValue("/unused/transit.db");
  await runSeedCli();
  expect(process.exitCode).toBe(1);
  expect(seed).toHaveBeenCalledTimes(1);
  expect(seed.mock.calls[0][0].id).toBe("sample");
});
