import { pathToFileURL } from "node:url";

/**
 * Keeps one GitHub issue open while a scheduled Forgejo job is failing. It uses Node alone, so a
 * job whose install broke can still be reported. The repository is public: say which job and run,
 * never log text or the runner's address.
 */

const LABEL = "scheduled-job";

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
  const call = async (method: string, path: string, body?: object): Promise<unknown> => {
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

  const title = `Scheduled job failing: ${job}`;
  const open = (await call("GET", `?state=open&labels=${LABEL}&per_page=100`)) as readonly {
    readonly number: number;
    readonly title: string;
    readonly body: string | null;
  }[];
  const issue = open.find((candidate) => candidate.title === title);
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
  const outcome = await reportJobResult({
    job: read("JOB_NAME"),
    result: read("JOB_RESULT"),
    run: read("RUN_NUMBER"),
    repository: "joncrangle/schematic",
    token: read("GH_ISSUES_TOKEN"),
    now: new Date(),
  });
  console.log(`Failure issue: ${outcome}`);
}
