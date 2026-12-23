import { PLACE_WORD, composeAlertLanguageData } from "~/domain/alerts/rules";

/** What a labelled notice says is closed, and the public numbers of the routes it lists. */
export interface LabelledStopClosure {
  readonly stopIds: readonly string[];
  readonly routes: readonly string[];
}

const NAME_WORD = new RegExp(`^${PLACE_WORD}$`, "u");
const NAME_CONNECTOR = /^(?:at|before|after|opposite|and|to|of|the)$/iu;
const CAUSE = String.raw`(?:(?:road|utility|sidewalk|water ?main) )?(?:construction|repairs?|maintenance|road ?works?|work|weather)`;
const DATE = String.raw`(?:immediate(?:ly)?|(?:\p{L}+day, )?\p{L}+ \d{1,2}, \d{4}(?: \d{1,2}:\d{2})?)`;
const STOP = String.raw`(.+?)\s*\((\d+)\)`;

const TITLE = new RegExp(`^stop closure\\s*(?:[-–—]\\s*)?${STOP} is closed for ${CAUSE}$`, "iu");
const SENTENCE = new RegExp(
  `^(?:route )?(\\d{1,3}[a-z]?) ${STOP}(?: -)? stop is closed for ${CAUSE}(?: starting ${DATE})?$`,
  "iu",
);
const STOP_LINE = new RegExp(`^(?:(?:stop )?location: )?${STOP}$`, "iu");
const ROUTES_LINE = /^routes?(?: affected)?: (.+)$/iu;
const ROUTE = /^(\d{1,3}[a-z]?)(?: (.+))?$/iu;
const FIXED_LINE = new RegExp(
  `^(?:stop closure notice|affected stops:|(?:date effective|start date|end date): ${DATE}|direction: (?:in|out|north|south|east|west)bound|cause: (?:stop closed )?${CAUSE})$`,
  "iu",
);

/** Capitalized words and connectors only, so prose about a wider loss is never a name. */
function isName(text: string): boolean {
  const words = text.split(/[\s/&–—-]+/u).filter(Boolean);
  return (
    words.some((word) => !NAME_CONNECTOR.test(word)) &&
    words.every((word) => NAME_CONNECTOR.test(word) || NAME_WORD.test(word))
  );
}

function readLine(line: string): LabelledStopClosure | undefined {
  if (FIXED_LINE.test(line)) return { stopIds: [], routes: [] };
  const list = ROUTES_LINE.exec(line)?.[1];
  if (list) {
    const entries = list.split(/\s*,\s*/u).map((entry) => ROUTE.exec(entry));
    return entries.every((entry) => entry && (!entry[2] || isName(entry[2])))
      ? { stopIds: [], routes: entries.map((entry) => entry![1]!) }
      : undefined;
  }
  const sentence = SENTENCE.exec(line);
  if (sentence)
    return isName(sentence[2]!) ? { stopIds: [sentence[3]!], routes: [sentence[1]!] } : undefined;
  const stop = TITLE.exec(line) ?? STOP_LINE.exec(line);
  return stop && isName(stop[1]!) ? { stopIds: [stop[2]!], routes: [] } : undefined;
}

/**
 * Reads a notice whose every line is a label, a named stop or that stop's closure. One
 * unfamiliar line may state a wider loss, so it leaves the whole notice unread.
 */
export function labelledStopClosure(
  title: string,
  otherTexts: readonly string[],
): LabelledStopClosure | undefined {
  if (!TITLE.test(title.trim())) return undefined;
  const lines = [title, ...otherTexts]
    .flatMap((text) => text.split(/[\r\n\u2028\u2029]+/u))
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  const { networkLossPatterns } = composeAlertLanguageData();
  if (lines.some((line) => networkLossPatterns.some(({ loss }) => loss.test(line.toLowerCase()))))
    return undefined;
  const read = lines.map(readLine);
  if (read.some((line) => !line)) return undefined;
  return {
    stopIds: [...new Set(read.flatMap((line) => line!.stopIds))],
    routes: [...new Set(read.flatMap((line) => line!.routes))],
  };
}
