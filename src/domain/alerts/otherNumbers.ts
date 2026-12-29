import { MONTH, WEEKDAY } from "./datedSentences";

/** "Route 62", or a later number of a labelled list, which stays a route whatever follows it. */
const LABELLED =
  /(?<!\p{L})(?:routes?|rtes?|rts?|lines?|lignes?|circuits?|bus|train)[ \t]*[:#-]?[ \t]*(?:\d+\p{L}?[ \t]*(?:,|&|\/|and|or|et|ou)[ \t]*(?:(?:and|et)[ \t]+)?)*$/iu;

/** Built on first use, as module evaluation must stay cheap. */
function compile(): readonly RegExp[] {
  const gap = String.raw`[ \t]*`;
  const start = String.raw`(?<![\p{L}\p{N}])`;
  const end = String.raw`(?![\p{L}\p{N}])`;
  // What follows a route's number, so "January 1 and 2 trains" may name routes.
  const served = String.raw`[ \t]+(?:trains?|bus(?:es)?|lines?|routes?|services?|(?:is|are|was|were|has|have|will)(?:[ \t]+\p{L}+){0,2}?[ \t]+(?:suspen|cancel|detour|re-?rout|divert|delay|run|operat))`;
  const list = String.raw`(?:${gap}(?:,|&|(?:and|or)[ \t])${gap}#?\d+(?!\d))`;
  const day = String.raw`(?:0?[1-9]|[12]\d|3[01])(?!\d)`;
  const suffix = String.raw`(?:st|nd|rd|th|er)?${end}`;
  const month = String.raw`${start}${MONTH}\b\.?`;
  const frenchMonth = String.raw`(?:janvier|f[ée]vrier|mars|avril|mai|juin|juillet|ao[uû]t|septembre|octobre|novembre|d[ée]cembre)${end}`;
  const slashed = String.raw`(?:0?[1-9]|1[0-2])/${day}`;
  const hour = String.raw`(?:0?[1-9]|1[0-2])(?::[0-5]\d)?`;
  const clock = String.raw`(?:[01]?\d|2[0-4]):[0-5]\d(?!\d)`;
  const to = String.raw`${gap}(?:-|–|to[ \t]|until[ \t]|through[ \t])${gap}`;
  const street = String.raw`(?:street|st|avenue|ave?|road|rd|boulevard|blvd|drive|dr|lane|ln|parkway|pkwy|highway|hwy|place|pl|plaza|square|way|court|ct|terrace|circle|broadway)${end}(?!\.?${served})`;
  const streetWord = String.raw`(?!(?:and|or|is|are|was|will|has|have|on|in|to|at|via|from|for|bus|buses|trains?|service|(?:detour|suspen|delay|clos|cancel)\p{L}*)${end})[\p{L}\d.'’-]+[ \t]+`;
  const unit = String.raw`(?:minutes?|mins?|hours?|hrs?|seconds?|secs?|days?|weeks?|months?|years?|percent|people|miles?|km|kilomet(?:er|re)s?|met(?:er|re)s?|feet|blocks?|cars?|lanes?|elevators?|escalators?|heures?|jours?|semaines?|mois|ans)`;
  return [
    // "January 1 and 2, 2027", but neither number of "January 1 and 2 trains"
    `${month}[ \\t]+${day}${suffix}(?!(?:${gap},${gap}\\d+)*,?${gap}(?:&|and[ \\t])${gap}\\d+${served})(?:(?:${to}|${gap}(?:&|and[ \\t])${gap})${day}${suffix})?(?:,?[ \\t]+20\\d\\d(?!\\d))?`,
    `${start}(?:${day}${suffix}[ \\t]+(?:et|au)[ \\t]+)?${day}${suffix}[ \\t]+${frenchMonth}(?:[ \\t]+20\\d\\d)?`,
    // "10 may be late" is no date
    `(?<=${start}(?:on|from|until|since|by|the|${WEEKDAY},?)[ \\t]+)${day}${suffix}[ \\t]+(?!may${end})${MONTH}${end}`,
    // "10/25/62" may list routes, so a short year is one of these years
    `${start}(?:${slashed}/(?:20\\d\\d|2[5-9])(?!\\d)(?!${served})|20\\d\\d-\\d\\d-\\d\\d(?!\\d))`,
    `(?<=${start}(?:effective|starting|beginning|until|since|as of|${WEEKDAY},?)[ \\t]+)${slashed}(?:${to}${slashed})?(?!/|${served})`,
    `(?<=${start}between[ \\t]+)${hour}[ \\t]+and[ \\t]+${hour}${gap}[ap]\\.?m${end}`,
    `${start}(?:${hour}${to})?${hour}${gap}[ap]\\.?m${end}`,
    `${start}(?:${hour}${to})?${clock}|${start}24/7${end}|${start}${hour}[ \\t]+o['’]clock${end}`,
    `${start}\\d{1,2}${gap}h${gap}[0-5]\\d(?!\\d)|(?<=${start}(?:à|de|dès|vers|avant|après|jusqu['’]à)[ \\t]+)\\d{1,2}${gap}h${end}`,
    `(?<=${start}(?:at|near|outside|opposite|beside|behind|around|past|in front of|address:?)[ \\t]+)\\d+\\p{L}?[ \\t]+(?:${streetWord}){0,3}?${street}`,
    `(?<=${start}(?:on|between|and|to|from|of)[ \\t]+)\\d+[ \\t]+(?:street|avenue)${end}(?!${served})`,
    `(?<=${start}au[ \\t]+)\\d+\\p{L}?,?[ \\t]+(?:rue|avenue|boul(?:evard)?|chemin|place)${end}`,
    // "will not stop 62" names no stop
    `(?<!(?:not|will|to|n['’]t)[ \\t]+)${start}(?:stop|platform|track|gate|exit|arr[êe]t|quai|voie)(?:s${gap}#?\\d+(?!\\d)${list}+|s?${gap}(?:#|(?:nos?|n[o°]|number|ids?)${end}[.:]?|n°)?${gap}\\d+(?!\\d))(?!${served})`,
    `(?:[$€£]${gap}\\d+(?:[.,]\\d+)*|${start}\\d+(?:[.,]\\d{2})?${gap}(?:\\$(?!\\d)|[€£¢]|(?:dollars?|cents?)${end}))`,
    `${start}(?:\\d+(?:[-–]|[ \\t]+(?:to|or|à|ou)[ \\t]+))?\\d+(?:${gap}%|[ \\t-]?${unit}${end})`,
    `${start}\\d+[ \\t]+(?:out[ \\t]+)?of[ \\t]+(?:the[ \\t]+)?\\d+(?!\\d)`,
    `(?<=${start}(?:up to|more than|fewer than|less than|at least|approximately|total of|every)[ \\t]+)\\d+(?!\\d)`,
    // A phone number
    `${start}(?:\\+?1[-. ])?\\(?\\d{3}\\)?[-. ]${gap}\\d{3}[-. ]\\d{4}(?!\\d)`,
  ].map((source) => new RegExp(source, "giu"));
}
let patterns: readonly RegExp[] | undefined;

/**
 * A notice's text with its dates, times, addresses, stop numbers, prices, counts and phone
 * numbers blanked, so none is read as a route. Wording that may name a route keeps them.
 */
export function withoutOtherNumbers(text: string): string {
  return (patterns ??= compile()).reduce(
    (rest, pattern) =>
      rest.replace(pattern, (found: string, ...args: unknown[]) => {
        const at = args.find((arg) => typeof arg === "number") as number;
        const first = at + found.search(/\d/u);
        if (LABELLED.test(rest.slice(Math.max(0, first - 80), first))) return found;
        // "62-10 minute delays" is route 62, as a range counts up.
        const [, low = "", high] = /^(\d+)[-–](\d+)(?![\d:])/u.exec(found) ?? [];
        const kept = high !== undefined && Number(low) >= Number(high) ? low.length : 0;
        return (
          found.slice(0, kept) +
          // Letters glued on go too, or "3rd" leaves an "RD".
          found.slice(kept).replace(/\d+\p{L}*/gu, (number) => "\u0000".repeat(number.length))
        );
      }),
    text,
  );
}
