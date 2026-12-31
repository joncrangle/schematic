import { MONTH } from "./datedSentences";

/** Built on first use, as module evaluation must stay cheap. */
function compile(): RegExp {
  const gap = String.raw`[ \t]{0,3}`;
  const start = String.raw`(?<![\p{L}\p{N}])`;
  const end = String.raw`(?![\p{L}\p{N}])`;
  const joiner = String.raw`(?:[,&/–—-]|(?:and|or|to|through|until|y|o|et|ou|à|au)(?!\p{L}))`;
  const listed = String.raw`${gap}${joiner}${gap}#?\d`;
  const label = String.raw`(?:#|${start}(?:routes?|rtes?|rts?|lines?|lignes?|circuits?|bus(?:es)?|trains?|trolleys?|autobus|parcours|rutas?|l[ií]neas?|no)[.:]?)`;
  // "December 10 will not run" and "December 1 and 2 trains" may each name routes.
  const subject = String.raw`(?!${gap}(?:,|&|/|(?:and|or)(?!\p{L}))${gap}\d+(?!\d|:\d|${gap}[ap]\.?m)|[ \t]{1,3}(?:is|are|was|were|will|has|have|does|do|not|no|won['’]t|cannot|ne|detours?|runs?|bus(?:es)?|trains?|trips?|service|routes?|lines?)${end})`;
  const amPm = String.raw`${gap}[ap]\.?m${end}`;
  // Beside a dash or in a list, an hour may be a route: "10 - 3:30 PM", "Routes 5 and 10 PM".
  const alone = [
    String.raw`(?<!\d\p{L}?${gap}${joiner}${gap}|[–—-]${gap}|${label}${gap})`,
    String.raw`(?!${gap}[–—-]|${listed})`,
  ];
  return new RegExp(
    [
      // "In January 10 will be suspended" and "Del Mar 10" name no date.
      String.raw`${start}(?<!${start}(?:in|del)[ \t]{1,3})${MONTH}\.?[ \t]{1,3}(?:0?[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?${end}(?:,?[ \t]{1,3}202[3-9]${end}|${subject})`,
      String.raw`${start}${alone[0]}(?:[01]?\d|2[0-3]):[0-5]\d(?:${amPm}|(?![\p{L}\p{N}:]|${gap}-?min|${amPm}))${alone[1]}`,
      String.raw`(?<=${start}(?:at|by|after|before|until|till|from)[ \t]{1,3})(?:0?[1-9]|1[0-2])${amPm}${alone[1]}`,
      // "5.5%", but not the 8 in "Routes 8,10% fewer" nor the escape in a link's "8%20detour"
      String.raw`(?<![\p{L}\p{N}.])\d{1,3}(?:\.\d+)?[ \t]?%${end}`,
      // A phone number, but not "Routes 101-102-1034"
      String.raw`${start}(?<!${label}${gap})(?:1[-. ])?(?:\(\d{3}\)[-. ]?|\d{3}[-.])\d{3}[-.]\d{4}(?!\d)`,
    ].join("|"),
    "giu",
  );
}
let pattern: RegExp | undefined;

/**
 * A notice's text with its dates, times, percentages and phone numbers blanked, so none is read as a route.
 * Any number that may be a route stays: a wrong push is better than a lost one.
 */
export function withoutOtherNumbers(text: string): string {
  if (!/\d/u.test(text)) return text;
  return text.replace((pattern ??= compile()), (found) =>
    // Letters glued on go too, or "3rd" leaves an "RD".
    found.replace(/\d+\p{L}*/gu, (number) => "\u0000".repeat(number.length)),
  );
}
