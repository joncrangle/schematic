import { describe, expect, it } from "vitest";
import { parseRouteType } from "~/infrastructure/storage/surfaceRowMappers";

describe("parseRouteType", () => {
  it.each([
    [99, "bus"],
    [100, "rail"],
    [113, "rail"],
    [117, "rail"],
    [200, "bus"],
    [700, "bus"],
    [2, "rail"],
  ])("reads GTFS route type %i as %s", (code, mode) => {
    expect(parseRouteType(code)).toBe(mode);
  });
});
