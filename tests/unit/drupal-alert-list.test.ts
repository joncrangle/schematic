import { describe, expect, it } from "vitest";
import { decodeDrupalAlertList } from "~/infrastructure/realtime/drupalAlertListParser";
import contract from "../fixtures/drupal-alert-list/contract.json";

const now = Date.parse("2026-03-03T12:00:00Z");
const decode = (html: string) => decodeDrupalAlertList(html, contract.source, now);

describe("Drupal alert list", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    // Unread content is reported as dropped, which Core reads as a partial read.
    expect({ partial: (feed.droppedEntities ?? 0) > 0, alerts: feed.alerts }).toEqual({
      partial: "partial" in entry,
      alerts: entry.notices?.map((notice) => ({ ...notice, updatedAt: now })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});
