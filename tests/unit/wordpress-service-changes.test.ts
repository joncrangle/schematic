import { Effect, Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { AlertSourceSchema, type AlertSource } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import { normalizeWordpressServiceChanges } from "~/infrastructure/realtime/wordpressServiceChanges";
import contract from "../fixtures/wordpress-service-changes/contract.json";

const source: AlertSource = Schema.decodeUnknownSync(AlertSourceSchema)({
  type: "json",
  parser: "wordpress-service-changes",
  url: "https://sample.test/wp-json/wp/v2/service-change?per_page=100",
});

function read(body: unknown) {
  return Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [source],
      fetch: vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body))),
      now: () => Date.parse("2030-03-05T18:00:00Z"),
      timeZone: "America/Chicago",
      hostingTarget: "self-hosted",
      manifest: {
        alertInterpretation: {
          lineIds: ["7"],
          rules: [
            {
              priority: 10,
              match: { sourceField: "category", sourceValue: "wordpress-service-changes" },
              result: { kind: "information", severity: "normal" },
            },
          ],
        },
      },
    }),
  );
}

describe("WordPress service changes", () => {
  it.each(contract.valid)("normalizes $name", ({ payload, timeZone, url, expected }) => {
    expect(normalizeWordpressServiceChanges(payload, { timeZone, url })).toEqual(expected);
  });

  it.each(contract.invalid)("rejects $name", ({ payload, timeZone, url }) => {
    expect(() => normalizeWordpressServiceChanges(payload, { timeZone, url })).toThrow();
  });

  it("shows a route's change as information on its line", async () => {
    const snapshot = await read(contract.valid[0].payload);

    expect(snapshot.freshness).toBe("live");
    expect(snapshot.alerts).toMatchObject([
      {
        id: "service-change-1",
        kind: "information",
        severity: "normal",
        affectedLineIds: ["7"],
      },
    ]);
  });

  it("fails the source when the document is not a post list", async () => {
    await expect(read({ code: "rest_no_route" })).rejects.toThrow();
  });
});
