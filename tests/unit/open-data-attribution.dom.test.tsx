// @vitest-environment happy-dom
import { cleanup, render, screen } from "@solidjs/testing-library";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestProvider } from "../helpers/agency-fixtures";
import { OpenDataAttribution } from "~/components/legal/OpenDataAttribution";

vi.mock("~/i18n/I18nContext", () => ({
  useI18n: () => ({ t: (key: string) => key, displayLocale: () => "en-CA" }),
}));
vi.mock("~/agencies/browserRegistry", () => ({ getAgencyById: vi.fn() }));
import { getAgencyById } from "~/agencies/browserRegistry";
afterEach(() => {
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
