import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import type { AgencySnapshot } from "~/agencies/types";
import { createMockVapidClient } from "~/infrastructure/notifications/VapidClient";
import { fetchAgencyAlerts } from "~/infrastructure/realtime/fetchAgencyAlerts";
import {
  createMemorySubscriptionRepository,
  SubscriptionRepository,
} from "~/infrastructure/storage/SubscriptionRepository";
import {
  AlertEvaluatorService,
  createLiveAlertEvaluatorService,
} from "~/services/notifications/AlertEvaluatorService";

/** The routes whose riders one read of the agency's own boards pushes to. */
async function read(
  agencyId: string,
  now: string,
  riders: readonly string[],
  respond: (url: string) => unknown,
) {
  const provider = allProviders().find(({ manifest }) => manifest.id === agencyId)!;
  const { manifest } = provider;
  const at = Date.parse(now);
  const pushed: string[] = [];
  const dependencies = Layer.merge(
    createMemorySubscriptionRepository({ now: () => at }),
    createMockVapidClient(async ({ endpoint }) => {
      pushed.push(endpoint.split("/").at(-1)!);
      return { success: true, statusCode: 201, expired: false };
    }),
  );
  const layer = Layer.merge(
    dependencies,
    createLiveAlertEvaluatorService().pipe(Layer.provide(dependencies)),
  );
  const snapshot = await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* SubscriptionRepository;
      for (const routeId of riders)
        yield* repository.upsertSubscription({
          id: routeId,
          endpoint: `https://push.example.test/${routeId}`,
          p256dh: "key",
          auth: "auth",
          favouriteLines: [],
          favouriteStations: [],
          favouriteSurfaceRoutes: [{ agencyId, routeId }],
          commuteSchedules: [
            {
              id: "all-day",
              label: "All day",
              enabled: true,
              days: [0, 1, 2, 3, 4, 5, 6],
              start: "00:00",
              end: "23:59",
            },
          ],
          timezone: "UTC",
          createdAt: at,
          updatedAt: at,
        });
      const alerts = yield* fetchAgencyAlerts({
        agencyId,
        sources: provider.alerts!.filter(({ type }) => type !== "gtfs-rt"),
        fetch: (async (input: RequestInfo | URL) => {
          const body = respond(String(input));
          return typeof body === "string"
            ? new Response(body, { headers: { "Content-Type": "text/html" } })
            : Response.json(body);
        }) as unknown as typeof fetch,
        now: () => at,
        timeZone: manifest.timezone,
        manifest,
        schematic: provider.schematic,
      });
      yield* (yield* AlertEvaluatorService).evaluateAndDispatch(alerts, at);
      return alerts;
    }).pipe(Effect.provide(layer)),
  );
  return { pushed: pushed.sort(), isNetworkSevere: isNetworkSevere(snapshot) };
}

const isNetworkSevere = ({ alerts }: AgencySnapshot) =>
  alerts.some(
    ({ severity, scope, lifecycle }) =>
      severity === "severe" && scope === "network" && lifecycle === "active",
  );

/** One BC Transit system's holiday notices, by the system's number. */
const boards = (texts: Readonly<Record<string, string>>) => (url: string) => {
  const { pathname, searchParams } = new URL(url);
  const text = texts[searchParams.get("transitId") ?? ""];
  if (pathname !== "/manualalert" || searchParams.get("alertTypeId") !== "3" || !text) return [];
  return [
    {
      uniqueId: searchParams.get("transitId"),
      effectText: "NoService",
      alertDescriptions: [{ text }],
      alertEntityAffecteds: [],
      alertPeriods: [{ startDateTime: "2026-12-22T17:00:00", endDateTime: "2027-01-02T08:00:00" }],
      renderedAlert: {
        message: { header: "", description: text },
        effect: { token: "NO_SERVICE", displayText: "No Service" },
      },
    },
  ];
};
const regional = (route: string, holiday: string, day: string) =>
  `Please be advised that due to the ${holiday} holiday, route ${route} will not be operating on ${day}. Regular transit service will resume on Tuesday December 29, 2026. BC Transit thanks you for your patience and apologizes for any inconvenience this may cause. For more information on schedules and to sign up for alerts, please visit www.bctransit.com/bulkley-nechako`;
const CLOSED = "There will be no transit service on Dec 25, 26 in observation of the holidays.";
const CHRISTMAS = "2026-12-25T20:00:00Z";
const BOXING_DAY = "2026-12-26T20:00:00Z";

describe("a notice about part of an agency", () => {
  const PRINCE_GEORGE = ["161-PRG", "5-PRG"];
  const KITIMAT_STIKINE = ["1A-TSK", "31-TSK", "41-TSK"];

  it.each([
    [
      "a route the app doesn't list",
      "prince-george",
      CHRISTMAS,
      PRINCE_GEORGE,
      { 3: regional("162 Burns Lake/Smithers", "Christmas Day", "Friday December 25, 2026") },
      [],
    ],
    [
      "one regional route",
      "prince-george",
      BOXING_DAY,
      PRINCE_GEORGE,
      { 3: regional("161 Burns Lake/Prince George", "Boxing Day", "Saturday December 26, 2026") },
      ["161-PRG"],
    ],
    [
      "two of the systems it combines",
      "kitimat-stikine",
      CHRISTMAS,
      KITIMAT_STIKINE,
      { 43: CLOSED, 19: CLOSED },
      ["31-TSK", "41-TSK"],
    ],
  ])("reaches only its riders: %s", async (_, agency, now, riders, notices, pushed) => {
    expect(await read(agency, now, riders, boards(notices))).toEqual({
      pushed,
      isNetworkSevere: false,
    });
  });

  it("still pushes a closure of the whole network to everyone", async () => {
    expect(await read("prince-george", CHRISTMAS, PRINCE_GEORGE, boards({ 33: CLOSED }))).toEqual({
      pushed: PRINCE_GEORGE,
      isNetworkSevere: true,
    });
  });

  it.each([
    ["Scheduled service ends at 7 PM. Emergency mainline service to run til midnight", false],
    ["All bus service is cancelled today.", true],
  ])("rates an evening cut with buses still running below a shutdown: %s", async (text, severe) => {
    const page = `<html><body><div class="alert_block"><h3>***CANCELLED EVENING BUS SERVICE***</h3><p>${text}</p></div></body></html>`;
    const { isNetworkSevere } = await read("duluth-transit", CHRISTMAS, [], () => page);

    expect(isNetworkSevere).toBe(severe);
  });
});
