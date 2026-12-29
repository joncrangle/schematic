/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const recovered = String.raw`(?:back\s+(?:to\s+normal|on\s+schedule|to\s+schedule|in\s+service)|resumed|been\s+restored|restored|(?:running|operating)\s+(?:normally|on\s+schedule|on\s+or\s+close\s+to\s+schedule))\b`;
  const now = String.raw`(?:(?:now|again)\s+)?`;
  const cause = String.raw`(?:\s+(?:due\s+to|because\s+of)(?:\s+(?!(?:and|but|while|as)\b|suspen|clos|cancel)[\p{L}\p{N}'’/-]+){1,8})?`;
  return {
    harmless: new RegExp(
      [
        // "service, which was suspended earlier, is back on schedule"
        String.raw`,?\s*\b(?:which|that)\s+(?:was|were|had\s+been)\s+(?:(?:temporarily|briefly)\s+)?suspended(?:\s+(?:earlier|previously))?(?:\s+(?:today|tonight|this\s+(?:morning|afternoon|evening)))?${cause}\s*,?(?=\s+(?:is|are|has|have)\s+${now}${recovered})`,
        // "is back to normal following a suspension"
        String.raw`(?<=\b(?:is|are|has|have)\s+${now}${recovered})\s+(?:following|after)\s+(?:(?:an?|the|its|their|earlier|previous|brief|short|temporary)\s+)*suspension\b`,
        // Quiet cars are an amenity: the trains still run.
        String.raw`(?<=(?:^|[.!?;:\n])\s*(?:(?:the|all)\s+)?)\bquiet(?:\s+(?:commute|ride))?(?:\s+(?:cars?|coach(?:es)?))?\s+(?:is|are|has\s+been|have\s+been|will\s+be)\s+(?:temporarily\s+)?suspended\b(?:(?:\s+(?:on|for)(?:\s+(?!and\b|suspen|clos|cancel)[\p{L}\p{N}'’/-]+){1,5})?\s+until\s+further\s+notice\b)?`,
      ].join("|"),
      "giu",
    ),
    /** What may be a loss of its own, or doubt that the first one is over. */
    unproven:
      /\b(?:no|not|none|never|cannot|without|until|till|once|when|if|unless|before|except\w*|excluding|but|however|although|though|while|only|some|most|part\w*|limited|reduced|still|remain\w*|continu\w*|yet|will|expected|should|suspen\w*|cancel\w*|annul\w*|clos(?:ed|ures?|ing)|ferm\w*|halt\w*|paus\w*|interr\w*|shut\w*|stopp\w*|terminat\w*|end(?:s|ed|ing)?|turn\w*|discontinu\w*|detour\w*|divert\w*|diversions?|re-?rout\w*|bypass\w*|skip\w*|substitut\w*|replac\w*|aucune?|pas|\w+bound|directions?|emergency|out\s+of\s+service|blocked|strike)\b|n['’]t\b|\bd[ée]vi/iu,
  };
}
let patterns: ReturnType<typeof compile> | undefined;

/**
 * Removes a suspension that a notice says is over, or that is only of its quiet cars, so neither
 * rates it. Undefined, for no change, when anything else in its texts may be a loss.
 */
export function harmlessSuspensionRemover(
  texts: readonly (string | undefined)[],
): ((text: string) => string) | undefined {
  if (!texts.some((text) => text && /suspen/iu.test(text))) return undefined;
  const { harmless, unproven } = (patterns ??= compile());
  const strip = (text: string) => text.replace(harmless, " ");
  return texts.some((text) => text && unproven.test(strip(text))) ? undefined : strip;
}
