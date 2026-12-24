import type { AgencyManifest } from "~/agencies/types";
import { isHolidaysOwn, namesDay } from "./closureWording";
import {
  FIXED_HOLIDAY,
  key,
  MONTH,
  plain,
  type Publication,
  readSentence,
  sentencesOf,
  WEEKDAY,
} from "./datedSentences";

type Interpretation = NonNullable<AgencyManifest["alertInterpretation"]>;

export interface PartClosure {
  readonly sentence: string;
  /** As the manifest writes them. */
  readonly lines: readonly string[];
}

/** One loss as the notice words it, before its days and routes are checked. */
interface StatedLoss {
  readonly wording: string;
  readonly days: readonly string[];
  readonly lines: readonly string[];
  readonly names: readonly string[];
  readonly describe: (day: string) => string;
}

/** Built on first use, as module evaluation must stay cheap. */
function compile() {
  const day = String.raw`${WEEKDAY},? ${MONTH} \d{1,2}(?:st|nd|rd|th)?,? \d{4}`;
  const route = String.raw`\d{1,4}[a-z]?`;
  return {
    day: new RegExp(day, "giu"),
    anyDate: new RegExp(String.raw`\b${MONTH} \d`, "iu"),
    dayList: new RegExp(
      String.raw`(?:^|, |\n)(?<names>[\p{L}\p{N}&' -]{1,80}) will not (?:be )?(?:operat(?:e|ing)|run(?:ning)?) on the following (?:days|dates):\s*(?<days>${day}(?:,?\s+(?:(?:and|&) )?${day})*)[.,]?\s*(?=\n|$)`,
      "giu",
    ),
    holidayLoss: new RegExp(
      String.raw`^(?:[\p{L} ]{1,40}: )?(?<shown>(?<holiday>${FIXED_HOLIDAY}) \((?<day>${day})\): no (?<names>[\p{L}\p{N}&', -]{1,80}?) services?)$`,
      "iu",
    ),
    routeLoss: new RegExp(
      String.raw`^(?<day>${day}),? (?:(?<before>.*?),? (?:and|but) )?(?<loss>(?:there (?:is|will be) )?no (?:bus )?service (?:for|on) routes? (?<routes>${route}(?:(?:,? (?:and|&) |, )${route})*))$`,
      "iu",
    ),
    /** Words before a loss that may leave part of its day with service. */
    bound:
      /\b(?:if|when|unless|until|till|after|before|from|between|past|through|except)\b|\d ?[ap]\.?m\b/iu,
    conditional: /\b(?:if|when|unless|should|in case|in the event)\b/iu,
  };
}
let compiled: ReturnType<typeof compile> | undefined;

const LIST = /,? (?:and|&|or) |, /iu;
/** "90" for a feed that writes its route 90 as "90-VER". */
const publicName = (line: string) => key(line).replace(/-[a-z]+$/u, "");

/**
 * Days on which a notice stops only an area or some routes it names, while the rest of the network
 * runs. An unknown name leaves that wording unread, as it may be about anything.
 */
export function partClosures(
  text: string,
  publication: Publication,
  { lineIds = [], serviceAreas = {}, separateServices = [] }: Interpretation,
): ReadonlyMap<number, PartClosure> {
  const {
    day: anyDay,
    anyDate,
    dayList,
    holidayLoss,
    routeLoss,
    bound,
    conditional,
  } = (compiled ??= compile());
  const areas = new Map(Object.entries(serviceAreas).map(([name, lines]) => [key(name), lines]));
  const separate = new Set(separateServices.map(key));
  const known = [...new Set([...lineIds, ...Object.values(serviceAreas).flat()])];

  const areaLoss = (names: string) => {
    const listed = names.split(LIST).map(key);
    const closed = listed.filter((name) => areas.has(name));
    return closed.length > 0 && listed.every((name) => areas.has(name) || separate.has(name))
      ? { names: closed, lines: closed.flatMap((name) => areas.get(name)!) }
      : undefined;
  };
  const routesNamed = (routes: string) => {
    const found = routes.split(LIST).map((id) => {
      const matches = known.filter((line) => publicName(line) === key(id));
      return matches.length === 1 ? matches[0]! : undefined;
    });
    return found.every((line) => line !== undefined) ? found : undefined;
  };

  const lines = text
    .replace(/[\u2018\u2019]/gu, "'")
    .split(/\r?\n/u)
    .map(plain)
    .filter(Boolean)
    .join("\n");
  const losses: StatedLoss[] = [...lines.matchAll(dayList)].flatMap(
    ({ 0: wording, groups, index }) => {
      const lead = lines.slice(lines.lastIndexOf("\n", index) + 1, index);
      const loss = conditional.test(lead) ? undefined : areaLoss(groups!.names!);
      return loss
        ? [
            {
              ...loss,
              wording,
              days: groups!.days!.match(anyDay)!,
              describe: (day: string) => `${groups!.names} will not be operating on ${day}.`,
            },
          ]
        : [];
    },
  );
  const sentences = sentencesOf(
    losses.reduce((rest, { wording }) => rest.replace(wording, "\n"), lines),
  );
  const others = sentences.filter((sentence) => {
    const bare = sentence.replace(/[.!,]$/u, "");
    const holiday = holidayLoss.exec(bare)?.groups;
    const area = holiday && areaLoss(holiday.names!);
    const date = holiday?.day!.replace(/^\p{L}+,? /u, "");
    if (area && isHolidaysOwn(date!, holiday!.holiday!)) {
      losses.push({
        ...area,
        wording: sentence,
        days: [holiday!.day!],
        describe: () => `${holiday!.shown}.`,
      });
      return false;
    }
    const route = routeLoss.exec(bare)?.groups;
    const before = route?.before ?? "";
    const stopped =
      route && !bound.test(before) && !anyDate.test(before)
        ? routesNamed(route.routes!)
        : undefined;
    if (!stopped) return true;
    losses.push({
      wording: sentence,
      days: [route!.day!],
      lines: stopped,
      names: [],
      describe: (day) => `${day}: ${route!.loss}.`,
    });
    return false;
  });

  /** A sentence of its own about the same service may say that some of it runs that day. */
  const isDoubted = ({ names, lines: closed }: StatedLoss, day: number) => {
    const routes = new RegExp(
      String.raw`\broutes? (?:[^.]*\W)?(?:${closed.map((line) => publicName(line).replace(/\W/gu, "\\$&")).join("|")})\b`,
      "iu",
    );
    return others.some(
      (sentence) =>
        (names.some((name) => key(sentence).includes(name)) || routes.test(sentence)) &&
        (!anyDate.test(sentence) || namesDay(sentence, day)),
    );
  };

  const closures = new Map<number, PartClosure>();
  for (const loss of losses)
    for (const named of loss.days) {
      const read = readSentence(`No service on ${named}.`, publication);
      const [day] = typeof read === "object" ? read.days : [];
      if (day === undefined || isDoubted(loss, day)) continue;
      const earlier = closures.get(day);
      closures.set(day, {
        sentence: [earlier?.sentence, loss.describe(named)].filter(Boolean).join(" "),
        lines: [...new Set([...(earlier?.lines ?? []), ...loss.lines])],
      });
    }
  return closures;
}
