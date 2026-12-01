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
const REDUCED_SERVICE = 2;
const STOP_MOVED = 9;
const NO_EFFECT = 10;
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
  it.each([
    { name: "STOP_MOVED", effect: STOP_MOVED },
    { name: "NO_EFFECT", effect: NO_EFFECT },
    { name: "ACCESSIBILITY_ISSUE", effect: ACCESSIBILITY_ISSUE },
  ])("applies a rule naming $name", async ({ name, effect }) => {
    const alerts = await interpret(
      [{ title: "Pier Street notice", effect }],
      [rule(name, "severe")],
    );

    expect(alerts).toMatchObject([{ severity: "severe" }]);
  });

  it.each([
    {
      reading: "its detour wording",
      title: "Detour on Pier Street",
      effect: ACCESSIBILITY_ISSUE,
      rules: [],
      expected: { severity: "normal", kind: "information", serviceChange: "detour" },
    },
    {
      reading: "its suspension wording under a milder rule for the effect",
      title: "No service on Pier Street",
      effect: ACCESSIBILITY_ISSUE,
      rules: [rule("ACCESSIBILITY_ISSUE", "degraded")],
      expected: { severity: "severe", kind: "suspension" },
    },
    {
      reading: "its own kind when nothing rates it",
      title: "Lift notice at Pier Street",
      effect: ACCESSIBILITY_ISSUE,
      rules: [],
      expected: { severity: "normal", kind: "information" },
    },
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

  it("keeps an accessibility kind the alert has without the effect", async () => {
    const alerts = await interpret(
      [{ title: "Lift notice at Pier Street", effect: STOP_MOVED }],
      [
        {
          match: { textIncludes: ["lift"] },
          result: { kind: "accessibility", severity: "normal" },
        },
        rule("STOP_MOVED", "severe", 1),
      ],
    );

    expect(alerts).toMatchObject([{ severity: "severe", kind: "accessibility" }]);
  });

  it.each([
    { worse: "default", defaultRating: "severe" as const, statedRating: "degraded" as const },
    { worse: "stated effect", defaultRating: "degraded" as const, statedRating: "severe" as const },
  ])(
    "takes the worse of the source default and the stated effect ($worse)",
    async ({ defaultRating, statedRating }) => {
      const alerts = await interpret(
        [{ title: "Pier Street notice", effect: STOP_MOVED }],
        [rule("UNKNOWN_EFFECT", defaultRating), rule("STOP_MOVED", statedRating)],
        "UNKNOWN_EFFECT",
      );

      expect(alerts).toMatchObject([{ severity: "severe" }]);
    },
  );

  it.each([
    { order: "first", reversed: false },
    { order: "last", reversed: true },
  ])("keeps the stated effect's rating when merged copies list it $order", async ({ reversed }) => {
    const notices: Notice[] = [
      { id: "moved", title: "Pier Street notice", effect: STOP_MOVED },
      { id: "plain", title: "Pier Street notice", effect: NO_EFFECT },
    ];
    const alerts = await interpret(reversed ? [...notices].reverse() : notices, [
      rule("STOP_MOVED", "severe"),
      rule("NO_EFFECT", "degraded"),
    ]);

    expect(alerts).toMatchObject([{ severity: "severe", kind: "delay" }]);
  });

  it.each([
    { effects: [NO_EFFECT, ACCESSIBILITY_ISSUE] },
    { effects: [ACCESSIBILITY_ISSUE, NO_EFFECT] },
  ])("reads merged copies the same with effects ordered $effects", async ({ effects }) => {
    const alerts = await interpret(
      effects.map((effect) => ({ id: `${effect}`, title: "Lift notice at Pier Street", effect })),
    );

    expect(alerts).toMatchObject([{ severity: "normal", kind: "information" }]);
  });

  it.each([{ effects: [STOP_MOVED, NO_EFFECT] }, { effects: [NO_EFFECT, STOP_MOVED] }])(
    "settles equally severe effects the same with copies ordered $effects",
    async ({ effects }) => {
      const alerts = await interpret(
        effects.map((effect) => ({ id: `${effect}`, title: "Pier Street notice", effect })),
        [
          rule("STOP_MOVED", "severe"),
          {
            match: { effects: ["NO_EFFECT"] },
            result: { kind: "suspension", severity: "severe" },
          },
        ],
      );

      expect(alerts).toMatchObject([{ severity: "severe", kind: "suspension" }]);
    },
  );

  it.each(
    [STOP_MOVED, NO_EFFECT].flatMap((effect) => [
      { effects: [REDUCED_SERVICE, effect] },
      { effects: [effect, REDUCED_SERVICE] },
    ]),
  )("keeps a merged notice upcoming with effects ordered $effects", async ({ effects }) => {
    const alerts = await interpret(
      effects.map((effect) => ({ title: "Pier Street notice", effect })),
      [
        {
          match: { effects: ["REDUCED_SERVICE"] },
          result: { kind: "upcoming", severity: "normal" },
        },
      ],
    );

    expect(alerts).toMatchObject([{ severity: "normal", kind: "upcoming" }]);
  });
});
