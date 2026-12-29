/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  // One route or line: "Route 62", "the Harbor Line service", "Northeast Corridor trains".
  const kind = String.raw`(?:[Ss]ervice|[Tt]rains|[Bb]uses)`;
  const word = String.raw`(?!(?:No|Not|Only|Some|Most|Part|Partial|Limited|Reduced|Except|And|But|Or|Route|\p{L}*bound)\b)\p{Lu}[\p{Ll}'’]+`;
  const subject = String.raw`(?:(?:[Tt]he )?(?:Route \d+\p{Lu}?|(?:${word} ){1,3}(?:Line|Corridor))(?: ${kind})?)`;
  const recovered = String.raw`(?:is|are) (?:now )?back (?:on schedule|to normal)`;
  const delays = String.raw`(?: with (?:minor )?residual delays)?`;
  return [
    new RegExp(
      `^(${subject}),? which (?:was|were) suspended(?: earlier)?(?: today)?,? (${recovered}${delays})$`,
      "u",
    ),
    new RegExp(`^(${subject} ${recovered}) following a suspension(${delays})$`, "u"),
    new RegExp(`^Quiet (?:Commute )?cars are suspended(?: on ${subject})?$`, "u"),
  ];
}
let forms: ReturnType<typeof compile> | undefined;

function withoutHarmless(sentence: string): string | undefined {
  for (const form of (forms ??= compile())) {
    const match = form.exec(sentence);
    if (match) return match.slice(1).join(" ").trim();
  }
  return undefined;
}

/**
 * Removes a suspension that a notice says is over, or that is only of its quiet cars, so neither
 * rates it. Undefined, for no change, unless every sentence of its texts is one of those forms.
 */
export function harmlessSuspensionRemover(
  texts: readonly (string | undefined)[],
): ((text: string) => string) | undefined {
  if (!texts.some((text) => text?.includes("suspen"))) return undefined;
  const rest = new Map<string, string>();
  for (const text of texts) {
    if (!text) continue;
    const kept: string[] = [];
    for (const sentence of text.split(/[.!]\s+|\n+/u)) {
      const plain = sentence.replace(/[.!]$/u, "").replace(/\s+/gu, " ").trim();
      if (!plain) continue;
      const left = withoutHarmless(plain);
      if (left === undefined) return undefined;
      kept.push(left);
    }
    rest.set(text, kept.join(". "));
  }
  return (text) => rest.get(text) ?? text;
}
