import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { AgencyTaskRunner } from "~/services/AgencyTaskRunner";
import type { AgencySnapshot, RouteIdNormalization } from "~/agencies/types";
import type { EvaluationSummary } from "~/services/notifications/AlertEvaluatorService";

const NOW = 1_800_000_000_000;
const routeIdNormalization = {
  stripPrefix: "line",
  extractPattern: "\\b([12456])\\b",
};

describe("manifest route ID and alert-title policies", () => {
  it("passes the provider's route policy into notification evaluation", async () => {
    const provider = makeTestProvider({
      id: "sample",
      alertInterpretation: { routeIdNormalization },
    });
    let observed: RouteIdNormalization | undefined;
    const summary: EvaluationSummary = {
      activeAlertsEvaluated: 0,
      subscriptionsChecked: 0,
      activePushesSent: 0,
      clearedPushesSent: 0,
      expiredSubscriptionsPruned: 0,
      rejectedSubscriptionsPruned: 0,
    };
    const evaluator = {
      getRequiredLocales: () => Effect.succeed(["en-CA"] as const),
      evaluateAndDispatch: (
        _snapshot: AgencySnapshot,
        _now?: number,
        options?: { readonly routeIdNormalization?: RouteIdNormalization },
      ) => {
        observed = options?.routeIdNormalization;
        return Effect.succeed(summary);
      },
    };
    const runner = new AgencyTaskRunner({
      providers: () => [provider],
      vapidConfig: () => ({
        publicKey: "public",
        privateKey: "private",
        subject: "mailto:test@example.test",
      }),
      buildStack: () => Effect.succeed({ evaluator }),
    });

    await runner.evaluateSnapshot(provider, {
      agencyId: "sample",
      sourceUpdatedAt: NOW,
      generatedAt: NOW,
      freshness: "live",
      alerts: [],
    });

    expect(observed).toEqual(routeIdNormalization);
  });
});
