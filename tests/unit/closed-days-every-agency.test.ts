import { expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

/** Of `DAYS`, each notice closes the network on December 25 alone. "@" is the agency's own name. */
const NOTICES = [
  "No service on December 25, 2026.",
  "No service on December 25, 2026. Our offices will be closed.",
  "We will be closed December 25, 2026. The lobby and customer service will be closed.",
  "There will be no service on Christmas Day.",
  "@ will not operate on December 25, 2026.",
  "@ will be closed on December 25, 2026.",
  "Closed 12/25/2026.",
  "Service ends at 5 p.m. on December 24, 2026. No service on December 25, 2026.",
  "Routes 119 and 181 will not operate on December 24, 2026. No service on December 25, 2026.",
  "No service from December 25 to December 27.",
];
/** Closed on other days too, but on none of `DAYS` besides December 25. */
const FRENCH_NOTICES = [
  "Nous tenons à vous rappeler que le service ne sera pas assuré les 25 et 26 décembre.",
  "Il n’y aura pas de service les 25 et 26 décembre 2026, ni le 1er janvier 2027.",
];
/** Whether the network is stopped, three days before, on and after the day, and months later. */
const DAYS = [
  ["2026-12-22", false],
  ["2026-12-25", true],
  ["2026-12-28", false],
  ["2027-03-05", false],
] as const;

it("stops every agency's network on a closed day that was read, and on no other day", () => {
  const wrong = allProviders().flatMap(({ manifest, alerts: sources }) => {
    // A day the manifest records would hide what the notice reads as.
    const alertInterpretation = { ...manifest.alertInterpretation, statedClosures: undefined };
    const hasFrench =
      manifest.locale.startsWith("fr") ||
      sources?.some(({ language }) => language?.startsWith("fr"));
    return [...NOTICES, ...(hasFrench ? FRENCH_NOTICES : [])].flatMap((notice) =>
      DAYS.filter(([day, isStopped]) => {
        const now = Date.parse(`${day}T18:00:00Z`);
        const { alerts } = interpretSnapshot(
          {
            header: { version: "2.0", timestamp: now },
            tripUpdates: [],
            vehiclePositions: [],
            alerts: [
              {
                id: "notice",
                title: FRENCH_NOTICES.includes(notice) ? "Horaire des Fêtes" : "Holiday service",
                description: notice.replace(/^@/u, manifest.name),
                effect: "UNKNOWN_EFFECT",
                startsAt: 0,
                updatedAt: now,
              },
            ],
          },
          {
            agencyId: manifest.id,
            now,
            timeZone: manifest.timezone,
            interpretation: alertInterpretation,
            manifest: { ...manifest, alertInterpretation },
          },
        );
        const isSevere = alerts.some(
          ({ lifecycle, severity, scope }) =>
            lifecycle === "active" && severity === "severe" && scope === "network",
        );
        return isSevere !== isStopped;
      }).map(([day]) => `${manifest.id} on ${day}: ${notice}`),
    );
  });

  expect(wrong).toEqual([]);
}, 480_000);

/** The agencies whose network an undated notice stops, for each effect a feed gives beside it. */
const stoppedBy = (notice: string) =>
  ["UNKNOWN_EFFECT", "OTHER_EFFECT"].flatMap((effect) =>
    allProviders().flatMap(({ manifest }) => {
      const now = Date.parse("2026-12-15T18:00:00Z");
      const { alerts } = interpretSnapshot(
        {
          header: { version: "2.0", timestamp: now },
          tripUpdates: [],
          vehiclePositions: [],
          alerts: [
            { id: "n", title: "Notice", description: notice, effect, startsAt: 0, updatedAt: now },
          ],
        },
        { agencyId: manifest.id, now, timeZone: manifest.timezone, manifest },
      );
      return alerts.some(({ id, severity }) => id === "n" && severity === "severe")
        ? [`${manifest.id} ${effect}`]
        : [];
    }),
  );

it("stops no agency's service when only an office, a lobby or customer service is closed", () => {
  const closings = [
    "Our lobby is closed today. Buses are running normally.",
    "Customer service is closed today.",
    "The administrative office will be closed on December 15, 2026.",
  ];
  expect(closings.flatMap(stoppedBy)).toEqual([]);
}, 480_000);

it("still stops the service that a notice says is lost beside its closed lobby", () => {
  expect(stoppedBy("Our lobby is closed today. No buses will operate.")).toEqual(
    stoppedBy("No buses will operate."),
  );
  const joined = stoppedBy("Our lobby and all routes are closed today.");
  expect(joined).toContain("rtd-denver UNKNOWN_EFFECT");
  expect(joined).toContain("samtrans UNKNOWN_EFFECT");
}, 480_000);
