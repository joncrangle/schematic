import { sentencesOf } from "./datedSentences";
import { ALERT_LANGUAGE_CATALOGS } from "./rules";

const catalogs = Object.values(ALERT_LANGUAGE_CATALOGS).flatMap(
  ({ addedServicePatterns }) => addedServicePatterns ?? [],
);

/**
 * How to read a notice's texts for losses. Beside service it says was added, "no additional
 * service" only denies more of it. Alone, the same words may be the loss itself, so they stay.
 */
export function addedServiceDenialRemover(
  texts: readonly (string | undefined)[],
): (text: string) => string {
  const deny = (text: string) =>
    catalogs.reduce((left, { denial }) => left.replace(denial, "."), text);
  const deniesMore = texts.some((text) => text && deny(text) !== text);
  const statesAdded =
    deniesMore &&
    texts
      .flatMap((text) => sentencesOf(text ?? ""))
      .some((sentence) =>
        catalogs.some(({ added, unproven }) => added.test(sentence) && !unproven.test(sentence)),
      );
  return statesAdded ? deny : (text) => text;
}
