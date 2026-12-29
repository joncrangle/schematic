import { FIXED_HOLIDAY, MONTH, WEEKDAY } from "./datedSentences";

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  return {
    joint: /[,;]? but /iu,
    runs: /\b(?:will|to|shall|is|are) (?:[a-z]+ )?(?:be )?(?:run|operat(?:e|ing)|running)\b/iu,
    stops: /\b(?:not|no|closed|suspended|cancell?ed)\b|n['\u2019]t\b/iu,
    /** Wording that may lose something on the running days too. */
    bounds:
      /\b(?:no|not|none|never|without|neither|nor|clos\w*|suspen\w*|cancel\w*|ceas\w*|halt\w*|stop\w*|end(?:s|ed|ing)?|only|except\w*|excluding|unless|if|resum\w*)\b|n['\u2019]t\b/iu,
    day: new RegExp(
      String.raw`\b(?:${MONTH}\.? \d|${WEEKDAY}\b(?! (?:service|schedules?|level))|${FIXED_HOLIDAY}\b|\d{1,2}/\d|today\b|tonight\b|tomorrow\b)`,
      "iu",
    ),
    subject: /^(?<subject>.{1,80}?) (?:will|is|are)\b/iu,
    bare: /^(?:will|is|are)\b/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

/**
 * Parts "Elm Transit will not operate January 1, but will run on January 2", where each side names
 * days of its own, so the days service runs are never read as days it stops. Undefined for any
 * other sentence, and where the running side may lose something as well.
 */
export function apartFromRunning(
  sentence: string,
): { readonly stopped: string; readonly running: string } | undefined {
  if (!/ but /iu.test(sentence)) return undefined;
  const { joint, runs, stops, bounds, day, subject, bare } = (compiled ??= compile());
  const sides = sentence.split(joint);
  if (sides.length !== 2 || !sides.every((side) => day.test(side))) return undefined;
  const running = sides.find((side) => runs.test(side) && !bounds.test(side));
  const stopped = sides.find((side) => side !== running);
  if (!running || !stopped || !stops.test(stopped)) return undefined;
  const owner = subject.exec(sides[0]!)?.groups?.subject;
  const whole = (side: string) => (owner && bare.test(side) ? `${owner} ${side}` : side);
  return { stopped: whole(stopped), running: whole(running) };
}
