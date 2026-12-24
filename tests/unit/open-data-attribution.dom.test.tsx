// @vitest-environment happy-dom
import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { LiveDataCredit } from "~/components/legal/LiveDataCredit";
import { OpenDataAttribution } from "~/components/legal/OpenDataAttribution";

const locale = vi.hoisted(() => ({ current: "en-CA" }));
vi.mock("~/i18n/I18nContext", () => ({
  useI18n: () => ({ t: (key: string) => key, displayLocale: () => locale.current }),
}));
vi.mock("~/agencies/browserRegistry", () => ({ getAgencyById: vi.fn() }));
import { getAgencyById } from "~/agencies/browserRegistry";
afterEach(() => {
  locale.current = "en-CA";
  cleanup();
  vi.restoreAllMocks();
});

it("renders a required acknowledgement verbatim in the card", () => {
  const statement = "Contains information licensed under the Sample Open Data Terms of Use.";
  vi.mocked(getAgencyById).mockReturnValue(
    makeTestProvider({
      attribution: {
        name: "Sample Open Data",
        url: "https://example.test/license",
        license: statement,
        licenseIsStatement: true,
      },
    }),
  );
  render(() => <OpenDataAttribution agencyId="sample" variant={"card"} />);
  const link = screen.getByRole("link", { name: statement });
  expect(link.parentElement!.textContent!.trim()).toBe(statement);
});

it("credits a shared live source once, in the rider's language, naming its agencies among others", () => {
  const url = "https://example.test/live";
  const credited = (id: string) =>
    makeTestProvider({
      id,
      shortName: id.toUpperCase(),
      attribution: {
        name: "Sample Open Data",
        url: "https://example.test/data",
        license: "CC0",
        liveCredit: { text: "Data provided by Sample", url },
        translations: { fr: { liveCredit: { text: "Données fournies par Sample", url } } },
      },
    });
  vi.mocked(getAgencyById).mockImplementation((id) =>
    id === "plain" ? makeTestProvider({ id }) : credited(id),
  );
  locale.current = "fr-CA";
  render(() => <LiveDataCredit agencyIds={["bus", "ferry", "bus", "plain"]} />);

  const link = screen.getByRole("link", { name: "Données fournies par Sample" });
  expect(link.getAttribute("href")).toBe(url);
  expect(screen.getByTestId("live-data-credit").textContent).toBe(
    "BUS, FERRY · Données fournies par Sample",
  );
});
