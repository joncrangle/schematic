import { describe, expect, it } from "vitest";
import { decodeElementorAccordionNotices } from "~/infrastructure/realtime/elementorAccordionNoticesParser";
import contract from "../fixtures/elementor-accordion-notices/contract.json";

const { now, source, notice: shared } = contract;
const decode = (html: string) => decodeElementorAccordionNotices(html, source, now);

describe("elementor accordion notices", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    const feed = decode(entry.html);
    expect({ partial: feed.partial, alerts: feed.alerts }).toEqual({
      partial: true,
      alerts: entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: shared.category },
        updatedAt: now,
      })),
    });
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});
