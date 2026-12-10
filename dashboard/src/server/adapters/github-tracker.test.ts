import { beforeEach, expect, it, vi } from "vitest";
import { trackerContract, type Seed } from "../contracts/tracker.contract";
import type { TargetInfo } from "../targets";
import { DETAILS_MS, makeGitHubTracker } from "./github-tracker";

beforeEach(() => vi.stubEnv("GITHUB_READ_TOKEN", "read-token"));

const target = (name: string, repo: string, project?: number): TargetInfo => ({ name, projectPath: repo, stuckMinutes: {}, tracker: project ? "github-project" : "github", codeHost: "github", githubRepo: repo, ...(project ? { githubProject: project } : {}) });
const card = (repo: string, number: number, status: string | null, state = "OPEN", labels: string[] = [], title = `T${number}`) => ({
  updatedAt: "2026-11-03T10:00:00Z", fieldValueByName: status ? { name: status } : null,
  content: { number, title, url: `https://github.com/${repo}/issues/${number}`, state, repository: { nameWithOwner: repo }, labels: { nodes: labels.map((name) => ({ name })) } },
});
// One answer for both reads: the cards (active and done lists) and the details (items, outside Done).
const graphql = (nodes: ReturnType<typeof card>[]) => {
  const list = (n: unknown[]) => ({ pageInfo: { hasNextPage: false }, nodes: n });
  const done = (c: ReturnType<typeof card>) => c.fieldValueByName?.name === "Factory: Done";
  return Response.json({ data: { repositoryOwner: { projectV2: { url: "https://github.com/users/o/projects/1", active: list(nodes.filter((c) => !done(c))), done: list(nodes.filter(done)), items: list(nodes.filter((c) => !done(c))) } } } });
};
const riskLabels = (s: Seed) => [...(s.risk ? [`factory_risk_${s.risk}`] : []), ...(s.owner ? [`factory_owner_${s.owner}`] : [])];

// A fake GitHub holding `seed` in o/r: as labeled issues, and as cards in board columns ("needs_approval" -> "Factory: Needs approval").
const fakeGitHub = (seed: Seed[]) =>
  vi.fn(async (url: string) => {
    if (url.endsWith("/graphql")) return graphql(seed.map((s) => card("o/r", Number(s.ticket), "Factory: " + s.state[0].toUpperCase() + s.state.slice(1).replace("_", " "), s.closed ? "CLOSED" : "OPEN", riskLabels(s), s.title)));
    const label = new URL(url).searchParams.get("labels");
    return Response.json(seed.filter((s) => `factory_${s.state}` === label).map((s) => ({ number: Number(s.ticket), title: s.title, html_url: `https://github.com/o/r/issues/${s.ticket}`, updated_at: "2026-11-03T10:00:00Z", state: s.closed ? "closed" : "open", labels: [label, ...riskLabels(s)].map((name) => ({ name })) })));
  }) as unknown as typeof fetch;

for (const project of [undefined, 2])
  trackerContract(project ? "GitHub board" : "GitHub issues", (seed, { setUp }) => {
    if (!setUp) vi.stubEnv("GITHUB_READ_TOKEN", "");
    return { tracker: makeGitHubTracker(fakeGitHub(seed)), target: target("a", "o/r", project) };
  });

it("reads a shared GitHub board once and gives each target its issue cards in factory columns, closed ones too", async () => {
  let reads = 0;
  const f = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://ghe.test/api/graphql");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer read-token");
    const v = JSON.parse(String(init.body)).variables;
    expect(v.active ?? v.q).toMatch(/^status:"factory: ready",.*"factory: needs approval",.*"factory: blocked"$/); // GitHub leaves out the people's columns
    expect(v.active ?? v.q).not.toContain("done");
    if (v.done) expect(v.done).toBe('status:"factory: done" updated:>@today-7d');
    reads++;
    return graphql([
      card("o/web", 1, "Factory: Ready"), card("o/web", 2, "Factory: Needs approval", "OPEN", ["bug", "factory_risk_medium"]), card("o/web", 3, "Backlog"), card("o/web", 4, "Factory: Done", "CLOSED"),
      card("o/api", 5, "Factory: Running"), card("o/other", 6, "Factory: Ready"), card("o/web", 7, null), card("o/web", 8, "Done", "CLOSED"), card("o/web", 9, "Blocked"),
    ]);
  }) as unknown as typeof fetch;
  vi.stubEnv("GITHUB_API_URL", "https://ghe.test/api");
  const rows = await makeGitHubTracker(f).rows([target("web", "o/web", 2), target("api", "o/api", 2)]);
  expect(reads).toBe(2); // the cards and their details, once for both targets
  expect(rows.map((r) => [r.target, r.ticket, r.state, r.risk])).toEqual([["web", "1", "ready", undefined], ["web", "2", "needs_approval", "medium"], ["web", "4", "done", undefined], ["api", "5", "running", undefined]]);
  expect(rows.find((r) => r.target === "api")?.boardUrl).toBe("https://github.com/users/o/projects/1");
});

it("reads open and closed issues, newest update first, each with a time limit", async () => {
  vi.stubEnv("GITHUB_API_URL", "");
  const f = vi.fn(async () => Response.json([])) as unknown as typeof fetch;
  await makeGitHubTracker(f).rows([target("a", "o/r")]);
  const [url, init] = vi.mocked(f).mock.calls[0] as [string, RequestInit];
  expect(url).toBe("https://api.github.com/repos/o/r/issues?labels=factory_ready&state=all&sort=updated&per_page=100");
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

it("leaves pull requests out of the issue lists", async () => {
  const f = vi.fn(async (url: string) => Response.json(url.includes("factory_ready") ? [{ number: 1, title: "PR", html_url: "u", updated_at: "", labels: [], pull_request: {} }] : [])) as unknown as typeof fetch;
  expect(await makeGitHubTracker(f).rows([target("a", "o/r")])).toEqual([]);
});

it("links work items on the GITHUB_URL host", () => {
  vi.stubEnv("GITHUB_URL", "https://ghe.test/");
  expect(makeGitHubTracker().ticketUrl(target("a", "o/r"), "5")).toBe("https://ghe.test/o/r/issues/5");
});

it("gives a board card its open PR: the link, the conflicts, and why it cannot merge", async () => {
  const withPr = (n: number, prs: [string, string][]) => { const c = card("o/r", n, "Factory: Needs approval"); return { ...c, content: { ...c.content, closedByPullRequestsReferences: { nodes: prs.map(([mergeable, mergeStateStatus], k) => ({ url: `https://github.com/o/r/pull/${n * 10 + k}`, mergeable, mergeStateStatus })) } } }; };
  const f = vi.fn(async () => graphql([withPr(1, [["CONFLICTING", "DIRTY"]]), withPr(2, [["MERGEABLE", "BEHIND"]]), withPr(3, [["MERGEABLE", "CLEAN"], ["UNKNOWN", "UNKNOWN"]]), withPr(4, [["MERGEABLE", "UNSTABLE"]]), withPr(5, [])])) as unknown as typeof fetch;
  const rows = await makeGitHubTracker(f).rows([target("a", "o/r", 2)]);
  expect(rows.map((r) => r.checksFailed)).toEqual([false, false, false, false, undefined]);
  expect(rows.map((r) => [r.changeUrl, r.conflicts, r.mergeBlock])).toEqual([
    ["https://github.com/o/r/pull/10", true, "it has conflicts with the base branch"],
    ["https://github.com/o/r/pull/20", false, "it is behind the base branch"],
    ["https://github.com/o/r/pull/31", undefined, undefined], // the newest PR wins; GitHub still computes it
    ["https://github.com/o/r/pull/40", false, undefined], // a failed check that is not required does not stop the merge
    [undefined, false, undefined],
  ]);
});

it("says a PR has a failed check when its newest commit's checks failed or errored", async () => {
  const withRollup = (n: number, state: string | null) => { const c = card("o/r", n, "Factory: Needs approval"); return { ...c, content: { ...c.content, closedByPullRequestsReferences: { nodes: [{ url: `u${n}`, mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] } }] } } }; };
  const f = vi.fn(async () => graphql([withRollup(1, "FAILURE"), withRollup(2, "ERROR"), withRollup(3, "PENDING"), withRollup(4, "SUCCESS"), withRollup(5, null)])) as unknown as typeof fetch;
  const rows = await makeGitHubTracker(f).rows([target("a", "o/r", 2)]);
  expect(rows.map((r) => r.checksFailed)).toEqual([true, true, false, false, false]);
});

it("reads a board card's blockers in the details query, with no REST call per card", async () => {
  vi.stubEnv("GITHUB_API_URL", "");
  const blocked = (c: ReturnType<typeof card>, nodes: { state: string; url: string }[]) => ({ ...c, content: { ...c.content, blockedBy: { nodes } } });
  const f = vi.fn(async (url: string) => {
    if (!url.endsWith("/graphql")) throw new Error(`no REST read expected: ${url}`);
    return graphql([
      blocked(card("o/r", 5, "Factory: Ready"), [{ state: "OPEN", url: "https://github.com/o/r/issues/2" }, { state: "CLOSED", url: "https://github.com/o/r/issues/3" }]),
      card("o/r", 6, "Factory: Ready"),
      blocked(card("o/r", 7, "Factory: Running"), [{ state: "OPEN", url: "https://github.com/o/r/issues/2" }]),
    ]);
  }) as unknown as typeof fetch;
  const rows = await makeGitHubTracker(f).rows([target("a", "o/r", 2)]);
  expect(["5", "6", "7"].map((t) => rows.find((r) => r.ticket === t)!.blockedBy)).toEqual([["https://github.com/o/r/issues/2"], [], undefined]);
});

it("gives an open ready labeled issue the open issues that block it, and leaves it unknown when the read fails", async () => {
  vi.stubEnv("GITHUB_API_URL", "");
  const seed: Seed[] = [{ ticket: "5", title: "A", state: "ready" }, { ticket: "6", title: "B", state: "ready" }, { ticket: "7", title: "C", state: "running" }];
  const base = fakeGitHub(seed);
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/repos/o/r/issues/5/dependencies/blocked_by?per_page=100")) return Response.json([{ state: "open", html_url: "https://github.com/o/r/issues/2" }, { state: "closed", html_url: "https://github.com/o/r/issues/3" }]);
    if (url.includes("/issues/6/dependencies/")) return new Response(null, { status: 500 });
    if (url.includes("/dependencies/")) throw new Error(`no blocker read expected: ${url}`);
    return base(url, init);
  }) as unknown as typeof fetch;
  const rows = await makeGitHubTracker(f).rows([target("a", "o/r")]);
  expect(["5", "6", "7"].map((t) => rows.find((r) => r.ticket === t)!.blockedBy)).toEqual([["https://github.com/o/r/issues/2"], undefined, undefined]);
});

it("reads each card's column on every read and its details at most every DETAILS_MS, or at once when fresh", async () => {
  let t = 0;
  const queries: string[] = [];
  const f = vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    queries.push(query.includes("labels(") ? "details" : "cards");
    return graphql([card("o/r", 1, "Factory: Ready", "OPEN", ["factory_risk_high"]), card("o/r", 2, "Factory: Done", "CLOSED")]);
  }) as unknown as typeof fetch;
  vi.stubEnv("GITHUB_API_URL", "https://ghe.test/api");
  const tracker = makeGitHubTracker(f, () => t);
  const read = async (fresh = false) => (await tracker.rows([target("a", "o/r", 2)], fresh)).map((r) => [r.ticket, r.risk]);
  expect(await read()).toEqual([["1", "high"], ["2", undefined]]); // a Done card gets no details
  t += DETAILS_MS - 1;
  expect(await read()).toEqual([["1", "high"], ["2", undefined]]); // the kept details still show
  t += 1;
  await read();
  await read(true);
  expect(queries).toEqual(["cards", "details", "cards", "cards", "details", "cards", "details"]);
});
