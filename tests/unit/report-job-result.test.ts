import { expect, it } from "vitest";
import { reportAgencyAttention, reportJobResult } from "../../scripts/report-job-result";

function fakeIssues() {
  const issues: { number: number; title: string; body: string; state: string }[] = [
    { number: 1, title: "Scheduled job failing: Other", body: "", state: "open" },
  ];
  const github = (async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    const id = Number(/issues\/(\d+)/.exec(pathname)?.[1]);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (init?.method === "GET") return Response.json(issues.filter((i) => i.state === "open"));
    if (init?.method === "PATCH")
      Object.assign(
        issues.find((i) => i.number === id)!,
        body,
      );
    else if (!id) issues.push({ number: issues.length + 1, state: "open", ...body });
    return Response.json({});
  }) as typeof fetch;
  return { issues, github };
}

it("keeps one open issue per failing job and closes it when the job succeeds", async () => {
  const { issues, github } = fakeIssues();
  const report = (result: string, run: string) =>
    reportJobResult(
      { job: "Nightly", result, run, repository: "o/r", token: "t", now: new Date(0) },
      github,
    );

  expect(await report("success", "1")).toBe("unchanged");
  expect(await report("failure", "2")).toBe("opened");
  expect(await report("cancelled", "3")).toBe("updated");
  expect(await report("failure", "4")).toBe("updated");
  expect(issues).toHaveLength(2);
  expect(issues[1]!.body.match(/Latest failure: run 4/g)).toHaveLength(1);
  expect(issues[1]!.body).not.toContain("run 3");
  expect(await report("success", "5")).toBe("closed");
  expect(issues.map(({ state }) => state)).toEqual(["open", "closed"]);
});

it("lists agencies that need attention in one issue until each updates again", async () => {
  const { issues, github } = fakeIssues();
  const report = (
    day: number,
    agencyIds: readonly string[],
    { complete = true, unchecked = [] as string[] } = {},
  ) =>
    reportAgencyAttention(
      [
        {
          section: "timetables",
          complete,
          unchecked,
          agencies: agencyIds.map((agencyId) => ({ agencyId, problem: "shrunk" as const })),
        },
      ],
      { repository: "o/r", token: "t", now: new Date(day * 86_400_000) },
      github,
    );
  const listed = () => issues[1]!.body.match(/^\| [a-z].*\| \d{4}-\d\d-\d\d \|$/gm);

  expect(await report(0, [])).toBe("unchanged");
  expect(await report(0, ["beta"])).toBe("opened");
  // A morning run reads few feeds, so it only adds.
  expect(await report(1, ["alpha"], { complete: false })).toBe("updated");
  expect(listed()).toEqual([
    expect.stringMatching(/^\| alpha .* 1970-01-02 \|$/),
    expect.stringMatching(/^\| beta .* 1970-01-01 \|$/),
  ]);
  expect(await report(2, ["alpha"], { unchecked: ["beta"] })).toBe("unchanged");
  expect(await report(3, ["beta"])).toBe("updated");
  expect(listed()).toEqual([expect.stringMatching(/^\| beta .* 1970-01-01 \|$/)]);
  issues[1]!.body = "Someone replaced the list.";
  expect(await report(4, ["beta"])).toBe("updated");
  expect(listed()).toHaveLength(1);
  issues[1]!.body = "Someone replaced the list.";
  expect(await report(5, [], { complete: false })).toBe("unchanged");
  expect(await report(5, [])).toBe("closed");
  expect(issues).toHaveLength(2);
});
