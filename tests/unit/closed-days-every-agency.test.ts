import { expect, it } from "vitest";
import { allProviders } from "~/agencies/registry";
import { interpretSnapshot } from "~/domain/interpretSnapshot";

/** Each notice closes the network on December 25 alone. "@" is the agency's own name. */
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
}, 120_000);
