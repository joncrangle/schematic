import { describe, expect, it } from "vitest";
import { decodeZenbusAlerts } from "~/infrastructure/realtime/zenbus/zenbusAlerts";
import { decodeLinkedServiceNotices } from "~/infrastructure/realtime/linkedServiceNotices";
import wall from "../fixtures/zenbus/messages.contract.json";
import news from "../fixtures/municipal-news/contract.json";

const bytesOf = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (s) => parseInt(s, 16));
const codeMap = (map: Readonly<Record<string, string | undefined>> | undefined) =>
  Object.fromEntries(
    Object.entries(map ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
describe("Zenbus message contract", () => {
  it.each(wall.cases.filter((row) => !row.error))("$name", (row) => {
    expect(
      JSON.parse(
        JSON.stringify(
          decodeZenbusAlerts(bytesOf(row.hex), wall.now, {
            timeZone: "America/Toronto",
            stopCodeMap: codeMap(row.stopCodeMap),
          }).alerts,
        ),
      ),
    ).toEqual(row.alerts);
  });
  it.each(wall.cases.filter((row) => row.error))("$name", (row) => {
    expect(() =>
      decodeZenbusAlerts(bytesOf(row.hex), wall.now, {
        timeZone: "America/Toronto",
        stopCodeMap: codeMap(row.stopCodeMap),
      }),
    ).toThrow();
  });
});
describe("Municipal news contract", () => {
  it.each(news.cases.filter((row) => !row.error))("$name", (row) => {
    const page = decodeLinkedServiceNotices(row.html, row.source, news.now, news.timeZone);
    expect(page?.pageUrls).toEqual(row.pageUrls);
    expect(page?.feed.alerts).toEqual(row.alerts);
  });
  it.each(news.cases.filter((row) => row.error))("$name", (row) => {
    expect(() =>
      decodeLinkedServiceNotices(row.html, row.source, news.now, news.timeZone),
    ).toThrow();
  });
});
