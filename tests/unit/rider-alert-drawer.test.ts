import { describe, expect, it } from "vitest";
import { decodeRiderAlertDrawer } from "~/infrastructure/realtime/riderAlertDrawerParser";
import contract from "../fixtures/rider-alert-drawer/contract.json";

const { source, routeNames, notice: shared } = contract;
const now = 1795953600000;
const decode = (html: string) => decodeRiderAlertDrawer(html, source, now, routeNames);

describe("rider alert drawer", () => {
  it.each(contract.cases.filter((entry) => !("error" in entry)))("$name", (entry) => {
    expect(decode(entry.html).alerts).toEqual(
      entry.notices?.map((notice) => ({
        ...shared,
        ...notice,
        sourceFields: { category: shared.category },
        updatedAt: now,
      })),
    );
  });

  it.each(contract.cases.filter((entry) => "error" in entry))("$name", (entry) => {
    expect(() => decode(entry.html)).toThrow();
  });
});
