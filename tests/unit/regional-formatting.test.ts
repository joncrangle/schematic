import { describe, expect, it } from "vitest";
import { resolveFormatLocale } from "~/domain/locale";
import {
  formatRegionalDate,
  resolveUnitSystem,
  timeFormatOptions,
} from "~/i18n/regionalFormatting";

const date = new Date("2026-05-23T16:07:00Z");
describe("regional formatting", () => {
  it.each([[["en-US"], undefined, "en-US"]] as const)(
    "resolves browser hints %j after known country %s",
    (languages, country, expected) => {
      expect(resolveFormatLocale("en-CA", languages, country)).toBe(expected);
    },
  );
  it("formats en-US dates in dmy order", () => {
    expect(formatRegionalDate(date, "en-US", "dmy", { timeZone: "UTC" })).toBe("23/5/2026");
  });
  it("preserves textual months in mdy order", () => {
    expect(
      formatRegionalDate(date, "en-US", "mdy", {
        year: "numeric",
        month: "long",
        day: "numeric",
        timeZone: "UTC",
      }),
    ).toBe("May 23, 2026");
  });
  it.each([
    ["en-US", "imperial"],
    ["fr-CA", "metric"],
  ] as const)("uses distance conventions for %s", (locale, units) => {
    expect(resolveUnitSystem("locale", locale)).toBe(units);
    expect(resolveUnitSystem("metric", locale)).toBe("metric");
    expect(resolveUnitSystem("imperial", locale)).toBe("imperial");
  });
});

it("uses 12h despite a surface hour12=false setting", () => {
  const options = timeFormatOptions("12h", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
  expect(new Intl.DateTimeFormat("en-US", options).format(new Date("2026-05-23T00:07:00Z"))).toBe(
    "12:07 AM",
  );
});
