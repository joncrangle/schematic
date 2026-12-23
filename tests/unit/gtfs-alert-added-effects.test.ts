import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { AlertInterpretationRule } from "~/agencies/types";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  concatBuffers,
  encodeFeed,
  encodeMessage,
  encodeString,
  encodeVarintField,
} from "../helpers/gtfs-rt-binary";

const now = Date.UTC(2026, 10, 29);
const ACCESSIBILITY_ISSUE = 11;

interface Notice {
  readonly id?: string;
  readonly title: string;
  readonly effect?: number;
}

const entity = ({ id = "sample", title, effect }: Notice) =>
  encodeMessage(
    2,
    concatBuffers(
      encodeString(1, id),
      encodeMessage(
        5,
        concatBuffers(
          ...(effect === undefined ? [] : [encodeVarintField(7, effect)]),
          encodeMessage(10, encodeMessage(1, encodeString(1, title))),
        ),
      ),
    ),
  );

const rule = (
  effect: string,
  severity: "severe" | "degraded",
  priority = 0,
): AlertInterpretationRule => ({
  priority,
  match: { effects: [effect] },
  result: { kind: "delay", severity },
});

async function interpret(
  notices: readonly Notice[],
  rules: readonly AlertInterpretationRule[] = [],
  defaultEffect?: "UNKNOWN_EFFECT",
) {
  const feed = encodeFeed(now / 1000, notices.map(entity));
  const snapshot = await Effect.runPromise(
    fetchAgencyAlerts({
      agencyId: "sample",
      sources: [{ type: "gtfs-rt", url: "https://example.test/alerts", defaultEffect }],
      manifest: { alertInterpretation: { rules } },
      fetch: (async () => new Response(Uint8Array.from(feed))) as typeof fetch,
      now: () => now,
      timeZone: "UTC",
    }),
  );
  return snapshot.alerts;
}

describe("protobuf stop-moved, no-effect and accessibility effects", () => {
  it("applies a rule naming ACCESSIBILITY_ISSUE", async () => {
    const effect = ACCESSIBILITY_ISSUE;

    const alerts = await interpret(
      [{ title: "Pier Street notice", effect }],
      [rule("ACCESSIBILITY_ISSUE", "severe")],
    );

    expect(alerts).toMatchObject([{ severity: "severe" }]);
  });

  it("keeps its suspension wording under a milder rule for the effect", async () => {
    const effect = ACCESSIBILITY_ISSUE;
    const rules = [rule("ACCESSIBILITY_ISSUE", "degraded")];
    const expected = { severity: "severe", kind: "suspension" };

    const alerts = await interpret([{ title: "No service on Pier Street", effect }], rules);

    expect(alerts).toMatchObject([expected]);
  });

  it.each([
    {
      reading: "a disrupted kind beside a worse accessibility rating",
      title: "Detour on Pier Street",
      effect: ACCESSIBILITY_ISSUE,
      rules: [
        {
          match: { effects: ["ACCESSIBILITY_ISSUE"] },
          result: { kind: "accessibility" as const, severity: "severe" as const },
        },
      ],
      expected: { severity: "severe", kind: "information", serviceChange: "detour" },
    },
  ])("keeps $reading", async ({ title, effect, rules, expected }) => {
    const alerts = await interpret([{ title, effect }], rules);

    expect(alerts).toMatchObject([expected]);
  });
});
