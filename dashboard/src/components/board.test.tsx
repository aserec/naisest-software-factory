import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ago, duration } from "@/lib/utils";
import { autoRefreshSeconds, Board, ConflictsBadge, newlyWaiting, RiskPills, type BoardItem } from "./board";
import { json, renderWithPrefs, renderWithQuery } from "./test-utils";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
  localStorage.clear();
});

const item = (o: Partial<BoardItem>): BoardItem => ({ target: "demo", ticket: "7", title: "Fix login", state: "running", url: "http://gl/7", updatedAt: "", stuck: false, ...o });

test("renders a section per label, empty ones with 0, and a Stuck badge", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ run: "r1", costUsd: 1.5, stuck: true }), item({ ticket: "8", title: "Add docs", state: "done" })])));
  renderWithQuery(<Board />);
  expect(await screen.findByText("Fix login")).toBeTruthy();
  expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["Ready 0", "In progress 1", "Waiting on you 0"]);
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Waiting 0", "Needs approval 0", "Needs info 0", "Blocked 0", "Stopped 0"]);
  expect(screen.queryByText(/are empty/)).toBeNull();
  expect(screen.getAllByText("Stuck")).toHaveLength(1);
  expect(screen.getByText("$1.50")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Fix login" }).getAttribute("href")).toBe("/runs/r1");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Finished 1" }));
  // No run on this factory: the card is not a link, only its Open issue button opens the tracker.
  expect(screen.queryByRole("link", { name: "Add docs" })).toBeNull();
  expect(within(screen.getByText("Add docs").closest("li")!).getByRole("link", { name: "Open issue" }).getAttribute("href")).toBe("http://gl/7");
});

test("Finished holds done work items and the ones closed before done; they leave Ongoing and wait for no one", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({}),
    item({ ticket: "8", title: "Shipped", state: "done", closed: true }),
    item({ ticket: "9", title: "Dropped", state: "needs_approval", closed: true, stuck: true }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Fix login");
  expect(screen.getByRole("tab", { name: "Ongoing 1" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Needs approval 0" })).toBeTruthy();
  expect(screen.queryByText("Dropped")).toBeNull();
  expect(document.title).toBe("Factory");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Finished 2" }));
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["Done 1", "Closed 1"]);
  expect(within(screen.getByRole("heading", { name: "Closed 1" }).closest("section")!).getByText("Dropped")).toBeTruthy();
  expect(window.location.search).toBe("?tab=finished");
  expect(screen.queryByText("Fix login")).toBeNull();
});

test("PR problems splits work items into waiting, being resolved and resolved, and keeps a resolved one a day after it finishes", async () => {
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ title: "Resolving", conflicts: true, step: "prepare-patch", stepStartedAt: hoursAgo(0) }),
    item({ ticket: "8", title: "Paused", state: "needs_approval", conflicts: true, step: "decision", resolvedCount: 2, resolvedAt: "2026-11-06T21:29:00Z" }),
    item({ ticket: "9", title: "Clean", state: "needs_approval" }),
    item({ ticket: "10", title: "Shipped", state: "done", conflicts: true }),
    item({ ticket: "11", title: "Cleared", state: "needs_approval", conflicts: false, resolvedCount: 1, resolvedAt: hoursAgo(2) }),
    item({ ticket: "12", title: "Red build", state: "needs_approval", checksFailed: true }),
    item({ ticket: "13", title: "Merged today", state: "done", stateSince: hoursAgo(3), resolvedCount: 1, resolvedAt: hoursAgo(5) }),
    item({ ticket: "14", title: "Merged last week", state: "done", stateSince: hoursAgo(30), resolvedCount: 1, resolvedAt: hoursAgo(40) }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Clean");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "PR problems 5" }));
  expect(window.location.search).toBe("?tab=problems");
  const column = (name: string) => within(screen.getByRole("heading", { name }).closest("section")!);
  expect(column("Waiting 2").getByText("Paused")).toBeTruthy();
  expect(column("Waiting 2").getByText("Red build")).toBeTruthy();
  expect(column("Waiting 2").getByText(/^Resolved 2 times, last /)).toBeTruthy();
  expect(column("Being resolved 1").getByText("Resolving")).toBeTruthy();
  expect(column("Resolved 2").getByText("Cleared")).toBeTruthy();
  expect(column("Resolved 2").getByText("Merged today")).toBeTruthy();
  expect(column("Resolved 2").getAllByText(/^Resolved once, last /)).toHaveLength(2);
  for (const t of ["Clean", "Shipped", "Merged last week"]) expect(screen.queryByText(t)).toBeNull();
});

test("a PR that cannot merge takes the red button with the reason; a done one never; a card with no run shows no cost", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ title: "Conflicted", state: "needs_approval", conflicts: true, changeUrl: "http://gl/pr/1" }),
    item({ ticket: "8", title: "Clean", state: "needs_approval", changeUrl: "http://gl/pr/2" }),
    item({ ticket: "9", title: "Queued", state: "ready" }),
    item({ ticket: "10", title: "Behind", state: "running", mergeBlock: "it is behind the base branch", changeUrl: "http://gl/pr/3" }),
    item({ ticket: "11", title: "Merged", state: "done", conflicts: true, changeUrl: "http://gl/pr/4" }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Clean");
  expect(screen.getByRole("link", { name: "Open PR, it cannot merge: it has conflicts with the base branch" }).getAttribute("href")).toBe("http://gl/pr/1");
  expect(screen.getByRole("link", { name: "Open PR, it cannot merge: it is behind the base branch" }).getAttribute("href")).toBe("http://gl/pr/3");
  expect(screen.getAllByRole("link", { name: "Open PR" }).map((a) => a.getAttribute("href"))).toEqual(["http://gl/pr/2"]);
  expect(screen.queryByText("—")).toBeNull();
});

test("a card shows its issue and PR numbers on the top line and the title on its own line", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ ticket: "599", title: "Pasar lista", changeUrl: "https://github.com/o/r/pull/612", updatedAt: new Date(Date.now() - 8 * 3_600_000).toISOString() }), item({ ticket: "600", title: "No PR yet" })])));
  renderWithQuery(<Board />);
  await screen.findByText("Pasar lista");
  const top = screen.getAllByTitle("Issue")[0].parentElement!;
  expect(top.textContent).toMatch(/^#599#612/);
  expect(top.textContent).not.toContain("Pasar lista");
  expect(within(top).getByTitle("Last activity").textContent).toMatch(/8 h/);
  expect(screen.getByTitle("Pasar lista").textContent).toBe("Pasar lista");
  expect(screen.getAllByTitle("PR")).toHaveLength(1);
});

test("a card shows the live step, the round and both risks", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ run: "r1", step: "code-review", round: 2, risk: "low", mergeRisk: 3 })])));
  renderWithQuery(<Board />);
  // The board already names its project, so the card leaves the target out.
  expect((await screen.findByText(/Code review · round 2/)).textContent).toBe("Code review · round 2");
  expect(screen.getByText("Triage risk low")).toBeTruthy();
  expect(screen.getByText("Merge risk 3/10, limit 4")).toBeTruthy();
});

test("a card says since when the factory set its state, and nothing without that time", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ state: "needs_approval", stateSince: "2026-10-29T10:05:00Z" }), item({ ticket: "8", title: "Add docs" })])));
  renderWithQuery(<Board />);
  await screen.findByText("Add docs");
  const since = screen.getByText(/^Needs approval since /);
  expect(since.getAttribute("datetime")).toBe("2026-10-29T10:05:00Z");
  expect(screen.getAllByText(/ since /)).toHaveLength(1);
});

test("a card whose change has conflicts with the base branch shows Conflicts; one without shows none", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ run: "r1", state: "needs_approval", conflicts: true }), item({ ticket: "8", title: "Add docs", run: "r2", conflicts: false })])));
  renderWithQuery(<Board />);
  await screen.findByText("Add docs");
  expect(screen.getAllByText("Conflicts")).toHaveLength(1);
  expect(within(screen.getByRole("link", { name: "Fix login" }).closest("li")!).getByText("Conflicts")).toBeTruthy();
});

test("a ready card that waits for open work items shows which ones; a free one and a card in another state show none", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ state: "ready", blockedBy: ["http://gl/2", "http://gl/3"] }),
    item({ ticket: "8", title: "Add docs", state: "ready", blockedBy: [] }),
    item({ ticket: "9", title: "Old", state: "running", blockedBy: ["http://gl/4"] }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Add docs");
  expect(screen.getAllByText(/^Waits for/).map((b) => [b.closest("li")!.children[1].textContent, b.textContent, b.getAttribute("title")])).toEqual([
    ["Fix login", "Waits for #2, #3", "Waits until #2, #3 are closed. The factory starts this work item after that."],
  ]);
});
test("the run page's conflicts badge shows only for a change with conflicts", () => {
  const { rerender } = renderWithPrefs(<ConflictsBadge conflicts />);
  expect(screen.getByText("Conflicts").getAttribute("title")).toMatch(/conflicts with the base branch/);
  rerender(<ConflictsBadge conflicts={false} />);
  expect(screen.queryByText("Conflicts")).toBeNull();
});

test("high triage risk and a merge risk above the limit take the warning pill, the rest stay neutral", () => {
  const variants = (p: Parameters<typeof RiskPills>[0]) => {
    const { container, unmount } = renderWithPrefs(<RiskPills {...p} />);
    const v = [...container.querySelectorAll("[data-variant]")].map((b) => b.getAttribute("data-variant"));
    unmount();
    return v;
  };
  expect(variants({ risk: "high", mergeRisk: 5 })).toEqual(["warning", "warning"]);
  expect(variants({ risk: "low", mergeRisk: 4 })).toEqual(["default", "default"]);
  expect(variants({})).toEqual([]);
  // The target's own limit, when the run sent it.
  expect(variants({ mergeRisk: 5, mergeRiskMax: 6 })).toEqual(["default"]);
  renderWithPrefs(<RiskPills mergeRisk={5} mergeRiskMax={6} />);
  expect(screen.getByText("Merge risk 5/10, limit 6")).toBeTruthy();
});

test("a failed board load says so in plain words, keeps the last board with its time, and Retry loads it again", async () => {
  let fail = false;
  const fetchMock = vi.fn(async () => (fail ? new Response("", { status: 502 }) : json([item({ title: "Fix login" })])));
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = within(
    render(
      <QueryClientProvider client={client}>
        <Board />
      </QueryClientProvider>,
    ).container,
  );
  await view.findByText("Fix login");
  fail = true;
  await client.refetchQueries();
  const alert = await view.findByRole("alert");
  expect(alert.textContent).toMatch(/^Could not load the board\. Showing it as of \d\d:\d\d.*\.Retry$/);
  expect(view.getByText("Fix login")).toBeTruthy();
  fail = false;
  const calls = fetchMock.mock.calls.length;
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  expect(fetchMock.mock.calls.length).toBe(calls + 1);
});

test("every column and every waiting group keeps its section, an empty one with 0", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([])));
  renderWithQuery(<Board />);
  for (const name of ["Ready", "In progress", "Waiting on you"]) expect((await screen.findByRole("heading", { name: `${name} 0` })).tagName).toBe("H2");
  for (const name of ["Waiting", "Needs approval", "Needs info", "Blocked", "Stopped"]) expect(screen.getByRole("heading", { name: `${name} 0` }).tagName).toBe("H3");
});

test("In progress holds running cards and a Waiting group; the waiting card has no Waiting badge", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({}), item({ ticket: "8", title: "Paused on limit", state: "waiting" }), item({ ticket: "9", title: "Unclear", state: "needs_info" })])));
  renderWithQuery(<Board />);
  await screen.findByText("Paused on limit");
  const section = (name: string) => within(screen.getByRole("heading", { name }).closest("section")!);
  expect(section("In progress 2").getByText("Fix login")).toBeTruthy();
  const waiting = section("Waiting 1");
  expect(waiting.getByRole("heading", { name: "Waiting 1" }).tagName).toBe("H3");
  expect(waiting.getByText("Paused on limit")).toBeTruthy();
  expect(within(waiting.getByText("Paused on limit").closest("li")!).queryByText("Waiting")).toBeNull();
  expect(section("Needs info 1").getByText("Unclear")).toBeTruthy();
});

test("a waiting card says in short what it waits for, with the whole message on hover, and points to the issue when the factory sent no reason", async () => {
  const reason = "Waiting for GitHub. GitHub refused the `prepare-patch` step: it is over a rate limit. The factory tries it again in 10 minutes (try 1 of 10).";
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ ticket: "8", title: "Paused on limit", state: "waiting", waitingFor: reason }), item({ ticket: "9", title: "Older run", state: "waiting" })])));
  renderWithQuery(<Board />);
  const card = async (title: string) => within((await screen.findByText(title)).closest("li")!);
  expect((await card("Paused on limit")).getByText("Waiting for GitHub").title).toBe(reason);
  expect((await card("Older run")).getByText("The issue's last comment says what it waits for.")).toBeTruthy();
});

test("a waiting card counts down to the factory's next try, and says when the try is due", async () => {
  const soon = new Date(Date.now() + (9 * 60 + 30) * 1000).toISOString();
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ ticket: "8", title: "Paused on limit", state: "waiting", retryAt: soon }), item({ ticket: "9", title: "Due", state: "waiting", retryAt: "2020-01-01T00:00:00Z" }), item({ ticket: "10", title: "No time", state: "waiting" })])));
  renderWithQuery(<Board />);
  const card = async (title: string) => within((await screen.findByText(title)).closest("li")!);
  expect((await card("Paused on limit")).getByText(/^Next try in 9:(29|30)$/)).toBeTruthy();
  expect((await card("Due")).getByText("Next try due now")).toBeTruthy();
  expect((await card("No time")).queryByText(/Next try/)).toBeNull();
});

test("a target whose last poll failed says so, counts down to the next poll, and shows the error on one line", async () => {
  const error = 'HttpError: GitHub GET /repos/a/b/issues failed with status 403: {\n\t"message": "API rate limit exceeded"}';
  const status = [{ target: "api", down: false, polling: false, pollFailed: { error, at: "2026-01-01T10:00:00Z", retryAt: new Date(Date.now() + 45_000).toISOString() } }, { target: "web", down: false, polling: false }];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).includes("/api/factory-status") ? json(status) : json([]))));
  renderWithQuery(<Board />);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toMatch(/^api: the last poll failed\. Next try in 0:4[45]HttpError: GitHub GET \/repos\/a\/b\/issues failed with status 403: \{ "message": "API rate limit exceeded"\}$/);
  expect(within(alert).getByText(/^HttpError/).title).toBe(error);
});

test("clicking a waiting group's name hides its cards and keeps its count; a second click shows them again", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ ticket: "9", title: "Unclear", state: "needs_info" })])));
  renderWithQuery(<Board />);
  await screen.findByText("Unclear");
  const toggle = screen.getByRole("button", { name: "Needs info 1" });
  fireEvent.click(toggle);
  expect([toggle.getAttribute("aria-expanded"), screen.queryByText("Unclear")]).toEqual(["false", null]);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByText("Unclear")).toBeTruthy();
});

test("an empty waiting group is a plain label: no toggle and no Set all to Ready", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({ ticket: "9", run: "r9", title: "Unclear", state: "needs_info" })])));
  renderWithQuery(<Board />);
  await screen.findByText("Unclear");
  const group = (name: string) => within(screen.getByRole("heading", { name }).closest("section")!);
  expect(group("Blocked 0").queryAllByRole("button")).toEqual([]);
  // The third is the card's own Set to Ready, an icon button.
  expect(group("Needs info 1").getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["Needs info 1", "Set all to Ready", "Set to Ready"]);
});

test("Set all to Ready sends Ready for each run in its group only; the groups the factory cannot set to Ready have no button", async () => {
  const f = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method !== "POST" ? json([item({ run: "r1", state: "blocked" }), item({ ticket: "8", run: "r2", state: "blocked" }), item({ ticket: "9", state: "blocked" }), item({ ticket: "10", run: "r3", state: "needs_info" }), item({ ticket: "11", run: "r4", state: "stopped" })]) : json({}),
  );
  vi.stubGlobal("fetch", f);
  renderWithQuery(<Board />);
  const blocked = within((await screen.findByRole("heading", { name: "Blocked 3" })).closest("section")!);
  for (const name of ["Needs approval 0", "Stopped 1"]) expect(within(screen.getByRole("heading", { name }).closest("section")!).queryByRole("button", { name: /Set all to Ready/ })).toBeNull();
  fireEvent.click(blocked.getByRole("button", { name: "Set all to Ready" }));
  fireEvent.click(await screen.findByRole("button", { name: "Set 2 to Ready" }));
  await waitFor(() => expect(f.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url).sort()).toEqual(["/api/runs/r1/ready", "/api/runs/r2/ready"]));
});

test("a card the factory can set to Ready has a Set to Ready button by its Open issue button; a Ready card and the others have none", async () => {
  const f = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method !== "POST" ? json([item({ run: "r1", title: "Stuck on review", state: "blocked" }), item({ ticket: "8", run: "r2", title: "Queued", state: "ready" }), item({ ticket: "9", run: "r3", title: "Busy", state: "running" }), item({ ticket: "10", title: "No run", state: "needs_info" })]) : json({}),
  );
  vi.stubGlobal("fetch", f);
  renderWithQuery(<Board />);
  const card = (title: string) => within(screen.getByText(title).closest("li")!);
  await screen.findByText("Stuck on review");
  expect(["Queued", "Busy", "No run"].map((t) => card(t).queryByRole("button", { name: "Set to Ready" }))).toEqual([null, null, null]);
  const ready = card("Stuck on review").getByRole("button", { name: "Set to Ready" });
  expect(ready.nextElementSibling).toBe(card("Stuck on review").getByRole("link", { name: "Open issue" }));
  fireEvent.click(card("Stuck on review").getByRole("button", { name: "Set to Ready" }));
  fireEvent.click(await screen.findByRole("button", { name: "Set to Ready" }));
  await waitFor(() => expect(f.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => url)).toEqual(["/api/runs/r1/ready"]));
});

test("durations and ages read as people say them", () => {
  expect([0.25, 42, 540, 545, 8400].map(duration)).toEqual(["250 ms", "42 s", "9 m", "9 m 5 s", "2 h 20 m"]);
  const now = Date.parse("2026-11-01T12:00:00Z");
  expect([ago("2026-11-01T11:59:40Z", now), ago("2026-11-01T11:12:00Z", now), ago("2026-10-30T12:00:00Z", now), ago("", now)]).toEqual(["just now", "48 m ago", "2 d ago", undefined]);
});

test("Done shows its ten newest tickets, and Show older shows the rest", async () => {
  const done = Array.from({ length: 12 }, (_, n) => item({ ticket: String(n), title: `T${n}`, state: "done", updatedAt: `2026-11-01T10:${String(n).padStart(2, "0")}:00Z` }));
  vi.stubGlobal("fetch", vi.fn(async () => json(done)));
  window.history.replaceState(null, "", "/?tab=finished");
  renderWithQuery(<Board />);
  expect(await screen.findByText("T11")).toBeTruthy();
  expect(screen.queryByText("T1")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show 2 older" }));
  expect(screen.getByText("T1")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /older/ })).toBeNull();
});

// The segment colors of the progress line, one class per step.
const segments = (name: string) => [...screen.getByRole("img", { name }).children].map((c) => ["bg-foreground", "bg-data", "bg-destructive", "bg-raised"].find((k) => c.classList.contains(k)));

test("the progress line shows how far a run got: ink before, the data hue on a live step, red on a stuck or blocked one", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ ticket: "1", title: "Live", reached: "code-review", stepStartedAt: new Date().toISOString() }),
    item({ ticket: "2", title: "Ended", state: "blocked", reached: "triage" }),
    item({ ticket: "3", title: "Hung", reached: "verify", stuck: true }),
    item({ ticket: "4", title: "Paused", state: "needs_approval", reached: "decision" }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Live");
  const ink = (n: number) => Array(n).fill("bg-foreground");
  const off = (n: number) => Array(n).fill("bg-raised");
  expect(segments("Step 4 of 10, Code review")).toEqual([...ink(3), "bg-data", ...off(6)]);
  expect(segments("Step 2 of 10, Triage")).toEqual([...ink(1), "bg-destructive", ...off(8)]);
  expect(segments("Step 9 of 10, Verify")).toEqual([...ink(8), "bg-destructive", ...off(1)]);
  expect(segments("Step 7 of 10, Decision")).toEqual([...ink(7), ...off(3)]);
});

test("a live step shows its time against the stuck limit, red once over, and nothing without a limit", async () => {
  const ago = (m: number) => new Date(Date.now() - m * 60_000 - 1000).toISOString();
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ ticket: "1", title: "Under", stepStartedAt: ago(12), stepLimit: 30 }),
    item({ ticket: "2", title: "Over", stepStartedAt: ago(45), stepLimit: 30 }),
    item({ ticket: "3", title: "No limit", stepStartedAt: ago(5) }),
  ])));
  renderWithQuery(<Board />);
  const under = await screen.findByText("12 of 30 m");
  const over = screen.getByText("45 of 30 m");
  expect(under.previousElementSibling!.firstElementChild!.className).toMatch(/bg-data/);
  expect(over.previousElementSibling!.firstElementChild!.className).toMatch(/bg-destructive/);
  expect(screen.queryAllByText(/ of \d+ m$/)).toHaveLength(2);
});

test("a target's board shows only its cards, and the search filters them and lives in the URL", async () => {
  window.history.replaceState(null, "", "/boards/api");
  const items = [
    item({ ticket: "12", title: "Fix login", state: "needs_approval" }),
    item({ ticket: "30", title: "Add docs", target: "api", state: "needs_approval" }),
    item({ ticket: "31", title: "Add tests", target: "api", state: "needs_approval" }),
  ];
  vi.stubGlobal("fetch", vi.fn(async () => json(items)));
  renderWithQuery(<Board target="api" />);
  expect(await screen.findByText("Add docs")).toBeTruthy();
  expect(screen.queryByText("Fix login")).toBeNull();
  expect(screen.queryByRole("button", { name: "api" })).toBeNull();
  fireEvent.change(screen.getByRole("searchbox", { name: "Search work items" }), { target: { value: "#31" } });
  expect(window.location.search).toBe("?q=%2331");
  expect(screen.getByText("Add tests")).toBeTruthy();
  expect(screen.queryByText("Add docs")).toBeNull();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "#12" } });
  expect(screen.getByText("No work item matches the filter.")).toBeTruthy();
});

test("the tab title counts what waits for you, stuck runs too, and reads Factory at zero", async () => {
  let rows = [item({ state: "needs_info" }), item({ ticket: "8", stuck: true }), item({ ticket: "9", state: "done" })];
  vi.stubGlobal("fetch", vi.fn(async () => json(rows)));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><Board /></QueryClientProvider>);
  await waitFor(() => expect(document.title).toBe("(2) Factory"));
  rows = [item({ state: "done" })];
  await client.refetchQueries();
  await waitFor(() => expect(document.title).toBe("Factory"));
});

test("/ focuses the search, but not while typing in a field", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([item({})])));
  const { container } = renderWithQuery(<><textarea aria-label="note" /><Board /></>);
  const search = await screen.findByRole("searchbox");
  const note = within(container).getByRole("textbox", { name: "note" });
  note.focus();
  fireEvent.keyDown(note, { key: "/" });
  expect(document.activeElement).toBe(note);
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  container.append(editor);
  editor.focus();
  fireEvent.keyDown(editor, { key: "/" });
  expect(document.activeElement).not.toBe(search);
  note.blur();
  fireEvent.keyDown(document.body, { key: "/" });
  expect(document.activeElement).toBe(search);
});

test("a notification goes out for a new wait for approval or info and a run that turned stuck, not for what already waited", () => {
  const prev = [item({ ticket: "1", state: "needs_info" }), item({ ticket: "2" }), item({ ticket: "3", stuck: true })];
  const next = [item({ ticket: "1", state: "needs_info" }), item({ ticket: "2", title: "Add docs", stuck: true }), item({ ticket: "3", stuck: true }), item({ ticket: "4", title: "New", state: "needs_approval" }), item({ ticket: "5", state: "blocked" })];
  expect(newlyWaiting(prev, next)).toEqual(["Stuck: Add docs", "Needs approval: New"]);
});

test("Refresh asks the server for a fresh board", async () => {
  const f = vi.fn(async (_url: string) => json([item({})]));
  vi.stubGlobal("fetch", f);
  renderWithQuery(<Board />);
  await screen.findByText("Fix login");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(f.mock.calls.map((c) => c[0])).toContain("/api/board?fresh=1"));
});

test("Refresh on one project's board asks the server for that project only", async () => {
  const f = vi.fn(async (_url: string) => json([item({})]));
  vi.stubGlobal("fetch", f);
  renderWithQuery(<Board target="demo" />);
  await screen.findByText("Fix login");
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(f.mock.calls.map((c) => c[0])).toContain("/api/board?fresh=1&target=demo"));
});

test("every card links its issue, and its PR as soon as one exists, also mid-run", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json([
    item({ run: "r1", state: "needs_approval", changeUrl: "http://gl/mr/1" }),
    item({ ticket: "8", title: "Add docs", run: "r2", state: "running", changeUrl: "http://gl/mr/2", url: "http://gl/8" }),
  ])));
  renderWithQuery(<Board />);
  await screen.findByText("Add docs");
  const card = (name: string) => within(screen.getByRole("link", { name }).closest("li")!);
  expect(card("Fix login").getByRole("link", { name: "Open PR" }).getAttribute("href")).toBe("http://gl/mr/1");
  expect(card("Fix login").getByRole("link", { name: "Open issue" }).getAttribute("href")).toBe("http://gl/7");
  expect(card("Add docs").getByRole("link", { name: "Open PR" }).getAttribute("href")).toBe("http://gl/mr/2");
  expect(card("Add docs").getByRole("link", { name: "Open issue" }).getAttribute("href")).toBe("http://gl/8");
});

test("the auto refresh runs every 120 seconds when the input is empty or not a positive number", () => {
  for (const v of ["", "0", "-5", "abc"]) expect(autoRefreshSeconds(v)).toBe(120);
});

test("the auto refresh uses the seconds a person typed", () => {
  expect(autoRefreshSeconds("30")).toBe(30);
});
