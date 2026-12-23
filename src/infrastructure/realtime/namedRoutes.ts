type RouteNames = Readonly<Record<string, readonly string[]>>;

// Text is lower-cased with ASCII dashes and quotes, so the Rust twin shares every pattern verbatim.
const LIST = "([0-9]+[a-z]?(?: ?(?:,(?: ?(?:and|&))?|and|&|/|\\+) ?[0-9]+[a-z]?)*)";
const MENTION = new RegExp(`\\b(?:(?:all|any|every|each) )?routes?:? #?${LIST}\\b`, "g");
/** A list that runs on names a route this reader can't. */
const RUNS_ON = /^(?: ?[&/+] ?[a-z0-9]|-[a-z0-9]| (?:and|or) | ?(?:-|to|through|thru) ?[0-9])/;
const EVERY_ROUTE =
  /\b(?:all|every|any|other|most|multiple|several|many) (?:[a-z0-9'-]+ ){0,2}(?:routes?|service|buses|lines)\b|\bsystem[ -]?wide\b/;
const TOKEN = /[0-9]+[a-z]?/g;

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
const words = (text: string) =>
  ` ${plain(text)
    .replace(/[^a-z0-9]+/g, " ")
    .trim()} `;

/** Resolves published labels. One that names no declared route may be the wider half, so none resolve. */
export function routesOfLabels(labels: readonly string[], routeNames: RouteNames): string[] {
  const routeIds = new Set<string>();
  for (const label of labels) {
    const name = plain(label);
    const ids = Object.entries(routeNames)
      .filter(([, aliases]) => aliases.some((alias) => plain(alias) === name))
      .map(([id]) => id);
    if (!ids.length) return [];
    for (const id of ids) routeIds.add(id);
  }
  return [...routeIds].sort();
}

/**
 * The routes a notice without tags is about, or none when that is in any doubt. Its title must
 * say `Route N`; routes its wording also names are added, so the scope is never too narrow.
 */
export function namedRoutes(title: string, body: string, routeNames: RouteNames): string[] {
  const labels: string[] = [];
  let isTitled = false;
  for (const [index, line] of [title, ...body.split("\n")].entries()) {
    const text = plain(line);
    for (const match of text.matchAll(MENTION)) {
      if (RUNS_ON.test(text.slice(match.index + match[0].length))) return [];
      isTitled ||= index === 0;
      labels.push(...match[1]!.match(TOKEN)!);
    }
    if (EVERY_ROUTE.test(text.replace(MENTION, "<"))) return [];
  }
  if (!isTitled) return [];
  const numbered = routesOfLabels(labels, routeNames);
  if (!numbered.length) return [];
  const text = words(`${title} ${body}`);
  const worded = Object.entries(routeNames)
    .filter(([, aliases]) =>
      aliases.some((alias) => /[a-z]{2}/i.test(alias) && text.includes(words(alias))),
    )
    .map(([id]) => id);
  return [...new Set([...numbered, ...worded])].sort();
}
