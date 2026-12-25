import { expect, it } from "vitest";
import { besideOfficeClosures } from "~/domain/alerts/officeClosures";

const beside = (description: string) => besideOfficeClosures({ title: "Notice", description });

it.each([
  ["Our lobby is closed today. Buses are running normally.", ""],
  [
    "Administrative offices and Pine Ticket Window will be closed. Route 5 is cancelled.",
    "Route 5 is cancelled.",
  ],
  ["On Thursday, December 24, offices are closed. No bus service.", "No bus service."],
  ["The Customer Service booth at the Elm Plaza is now closed daily from 12-1pm.", ""],
])("leaves what a notice says beside a closed office: %s", (notice, rest) => {
  expect(beside(notice)).toBe(rest);
});

it.each([
  "Offices closed, buses do not run.",
  "The Transit Office and Elm routes are closed today.",
  "Elm Transit and its offices are closed today.",
  "The office is closed because we are not running.",
  "Our offices are closed today. Buses too.",
  "Our offices are closed today. Service resumes Monday.",
  "Service is suspended.",
])("doesn't tell the office from the service in: %s", (notice) => {
  expect(beside(notice)).toBeUndefined();
});

it("doesn't read past a copy in another language", () => {
  const description = "Our lobby is closed today.";
  const text = "No hay servicio hoy.";
  expect(
    besideOfficeClosures({
      title: "Notice",
      description,
      sourceTranslations: [{ field: "description", language: "es", text }],
    }),
  ).toBeUndefined();
});
