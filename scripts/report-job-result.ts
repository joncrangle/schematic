import { pathToFileURL } from "node:url";
import type { AgencyProblem, AttentionReport } from "./lib/agency-attention";

/**
 * Keeps one GitHub issue open while a scheduled Forgejo job is failing, and one listing the
 * agencies whose own data needs a person. It uses Node alone, so a job whose install broke can
 * still be reported. The repository is public: say which job, run and agency, never log text or
 * the runner's address.
 */

const LABEL = "scheduled-job";

type Call = (method: string, path: string, body?: object) => Promise<unknown>;

function githubIssues(repository: string, token: string, request: typeof fetch): Call {
  return async (method, path, body) => {
    const response = await request(`https://api.github.com/repos/${repository}/issues${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "schematic-job-report",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} issues`);
    return response.json();
  };
}

async function findOpenIssue(call: Call, title: string) {
  const open = (await call("GET", `?state=open&labels=${LABEL}&per_page=100`)) as readonly {
    readonly number: number;
    readonly title: string;
    readonly body: string | null;
  }[];
  return open.find((candidate) => candidate.title === title);
}

const ATTENTION_TITLE = "Agencies whose data needs attention";

const PROBLEMS: Readonly<Record<AgencyProblem, string>> = {
  unreadable: "Its timetable file can't be read or holds no service",
  shrunk: "Its timetable or stop list lost more than a third of our stations",
  "cut-accepted": "Its smaller timetable was accepted; the map may still draw service that ended",
  rejected: "Its new timetable can't be applied",
  "unknown-routes": "Most of its live trips are on routes we don't know",
  outdated: "Its live trips aren't in our stored timetable, but are in the published one",
};

interface AttentionRow {
  readonly agencyId: string;
  readonly problem: AgencyProblem;
  /** YYYY-MM-DD */
  readonly since: string;
}

const sectionOf = (problem: AgencyProblem): AttentionReport["section"] =>
  problem === "unknown-routes" || problem === "outdated" ? "live trips" : "timetables";

/** The issue's own table is the record, so a row someone damaged is only dated anew. */
function readAttentionRows(body: string): readonly AttentionRow[] {
  return [...body.matchAll(/^\| (\S+) \| (.+) \| (\d{4}-\d\d-\d\d) \|\r?$/gm)].flatMap(
    ([, agencyId, text, since]) => {
      const problem = (Object.keys(PROBLEMS) as AgencyProblem[]).find(
        (key) => PROBLEMS[key] === text,
      );
      return problem ? [{ agencyId: agencyId!, problem, since: since! }] : [];
    },
  );
}

/** Each run updates its own section's rows; the issue closes once none are left. */
export async function reportAgencyAttention(
  reports: readonly AttentionReport[],
  { repository, token, now }: Pick<JobResult, "repository" | "token" | "now">,
  request: typeof fetch = fetch,
): Promise<"opened" | "updated" | "closed" | "unchanged"> {
  const call = githubIssues(repository, token, request);
  const issue = await findOpenIssue(call, ATTENTION_TITLE);
  const before = readAttentionRows(issue?.body ?? "");
  let rows = before;
  for (const { section, complete, agencies, unchecked } of reports) {
    const listed = new Map(agencies.map((row) => [row.agencyId, row.problem]));
    const isOwn = (row: AttentionRow) => sectionOf(row.problem) === section;
    const isListed = (row: AttentionRow) => isOwn(row) && listed.has(row.agencyId);
    const since = new Map(rows.filter(isListed).map((row) => [row.agencyId, row.since]));
    const isKept = (row: AttentionRow) =>
      !isOwn(row) || !complete || unchecked.includes(row.agencyId);
    rows = [
      ...rows.filter((row) => !isListed(row) && isKept(row)),
      ...[...listed].map(([agencyId, problem]) => ({
        agencyId,
        problem,
        since: since.get(agencyId) ?? now.toISOString().slice(0, 10),
      })),
    ];
  }
  rows = [...rows].sort((a, b) =>
    `${a.agencyId} ${a.problem}`.localeCompare(`${b.agencyId} ${b.problem}`),
  );
  // A run that checked few agencies can't tell that none needs attention.
  const isKept = rows.length
    ? issue && JSON.stringify(rows) === JSON.stringify(before)
    : !issue || !reports.some(({ complete }) => complete);
  if (isKept) return "unchanged";
  if (issue && !rows.length) {
    await call("POST", `/${issue.number}/comments`, { body: "Every agency updates again." });
    await call("PATCH", `/${issue.number}`, { state: "closed" });
    return "closed";
  }
  const body = [
    "The scheduled jobs in Forgejo Actions update every other agency. Unless the row says otherwise, these keep their last good timetable until their own data reads again or someone corrects the setup. The run logs hold the details.",
    [
      "| Agency | Problem | Since |",
      "| --- | --- | --- |",
      ...rows.map((row) => `| ${row.agencyId} | ${PROBLEMS[row.problem]} | ${row.since} |`),
    ].join("\n"),
    "The jobs update this list and close the issue when it is empty. Once an agency is fixed you can also delete its row; it returns if the problem does.",
  ].join("\n\n");
  if (issue) await call("PATCH", `/${issue.number}`, { body });
  else await call("POST", "", { title: ATTENTION_TITLE, labels: [LABEL], body });
  return issue ? "updated" : "opened";
}

export interface JobResult {
  readonly job: string;
  readonly result: string;
  readonly run: string;
  readonly repository: string;
  readonly token: string;
  readonly now: Date;
}

export async function reportJobResult(
  { job, result, run, repository, token, now }: JobResult,
  request: typeof fetch = fetch,
): Promise<"opened" | "updated" | "closed" | "unchanged"> {
  const call = githubIssues(repository, token, request);

  const title = `Scheduled job failing: ${job}`;
  const issue = await findOpenIssue(call, title);
  const at = `${now.toISOString().slice(0, 16).replace("T", " ")} UTC`;

  if (result === "success") {
    if (!issue) return "unchanged";
    await call("POST", `/${issue.number}/comments`, { body: `Run ${run} succeeded at ${at}.` });
    await call("PATCH", `/${issue.number}`, { state: "closed" });
    return "closed";
  }
  if (issue) {
    const first = issue.body?.split("\n\nLatest failure:")[0] ?? "";
    await call("PATCH", `/${issue.number}`, {
      body: `${first}\n\nLatest failure: run ${run}, ${at}.`,
    });
    return "updated";
  }
  await call("POST", "", {
    title,
    labels: [LABEL],
    body: `This job runs in Forgejo Actions. Run ${run} ended as "${result}" at ${at}; its log is there.\n\nThis issue closes itself when the job next succeeds.`,
  });
  return "opened";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (name: string): string => {
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const github = {
    repository: "joncrangle/schematic",
    token: read("GH_ISSUES_TOKEN"),
    now: new Date(),
  };
  const outcome = await reportJobResult({
    job: read("JOB_NAME"),
    result: read("JOB_RESULT"),
    run: read("RUN_NUMBER"),
    ...github,
  });
  console.log(`Failure issue: ${outcome}`);
  // Empty when the job stopped before its check finished, which leaves the list as it was.
  const reports = (process.env.ATTENTION ?? "").split("\n").filter((line) => line.trim());
  if (reports.length)
    console.log(
      `Agency list: ${await reportAgencyAttention(
        reports.map((line) => JSON.parse(line) as AttentionReport),
        github,
      )}`,
    );
}
