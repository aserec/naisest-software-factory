import type { TargetSettings } from "../run-events";
// Fake world for the step flow tests. Every outside tool is an in-memory fake that records what the steps did.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Finding } from "../agents";
import { PROOF_DIR, PROOF_FILE } from "../proof";
import { loadRouter, loadSeams, loadTarget } from "../config";
import { FAKE_FACTORY, fakeChat, fakeCi, fakeCodeHost, fakeDashboard, fakeHarness, fakeJudge, fakeTracker } from "../fakes";
import { addStep, loadRecord, newRecord, runFacts, type RunRecord, type StepData, type StepName } from "../record";
import type { Checks, FactoryEvent, FactoryState, Harness, HarnessResult, JevAnswer, PersonRef, Repo, RunKind } from "../seams";
import { HARNESS_NAMES, type HarnessName } from "../harnesses";
import type { Risk } from "../types";
import { runStep, type StepContext, type StepOutcome } from "./context";
import { noteText, newestNote, type Read, type ReadKind } from "../conversation";
import { applyOutcome, BUILD_STEPS, FINISH_STEPS } from "./run";
import * as event from "./event";
import * as triage from "./triage";
import * as preparePatch from "./prepare-patch";
import * as codeReview from "./code-review";
import * as precommitGate from "./precommit-gate";
import type { CommitMessage } from "./precommit-gate";
import * as riskCheck from "./risk-check";
import * as decision from "./decision";
import * as apply from "./apply";
import * as verify from "./verify";
import * as resultSaved from "./result-saved";

export const B: Finding = { blocking: true, file: "src/List.tsx", text: "the list never shows the spinner" };

export const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const TEST = { name: "list-spinner", command: "pnpm test:unit", before: { exit: 1, tail: "1 failed" }, after: { exit: 0, tail: "1 passed" } };
export const TEST_PROOF = { visual: false, screens: [], tests: [TEST] };
export const VISUAL_PROOF = {
  visual: true,
  screens: [{ name: "list page", reach: "http://localhost:3000/list", width: 1280, before: "before-list-1280.png", after: "after-list-1280.png" }],
  tests: [TEST],
  video: { name: "teacher opens the list", file: "list.webm" },
};

type Status = "success" | "failed" | "running" | "none" | "absent"; // absent: no workflow runs on the commit
export interface WorldOptions {
  settings?: TargetSettings; // the target's Settings page values in the dashboard's control answer; without it, 5 agent rounds keep the block tests short
  jev1?: { risk?: Risk; injectionYes?: number; clarity?: number } | "throw";
  jev2?: "pass" | "throw";
  reviews?: Finding[][];
  gate?: "green" | "red";
  lintFails?: number; // the first n lint runs fail
  prepare?: "ok" | "limit" | "stop"; // what the first author run does; the author runs after it go on
  fixLimit?: boolean; // the first fix run hits the usage limit
  fixStop?: boolean; // the first fix run finds @factory stop
  factoryFile?: string; // .factory.yml in the clone
  numstat?: string;
  diffText?: string;
  testChanges?: string;
  commitFile?: string; // run/commit-message.md; undefined for no file
  state?: FactoryState | null; // the ticket's live state; null for none
  otherRuns?: number; // other tickets in the running state
  payload?: unknown;
  actorLevel?: number; // below 30 the actor may not command the factory
  mrState?: "opened" | "merged";
  existingMr?: boolean;
  mrPipeline?: "success" | "failed" | "absent";
  mainPipeline?: Status;
  baseBranch?: string;
  mrTarget?: string; // the branch the change targets; default the base branch
  title?: string; // the ticket title
  proof?: unknown; // run/proof/proof.json: the manifest object or raw text; null for no file
  images?: Record<string, Buffer>; // files in run/proof/; default a PNG for every image the manifest names and the video's first frame
  attachFails?: number; // the first n image uploads fail
  mrHead?: string; // the change's head; default the reviewed head5
  behind?: number; // how many times develop moves ahead of the change
  rebaseFails?: boolean;
  conflicts?: boolean; // the change has conflicts with the base branch
  conflictedFiles?: string[]; // what repo.mergeBase leaves with markers
  diffs?: Record<string, Record<string, string>>; // the change's diff by sha; any other sha gets DIFF
  baseFiles?: Record<string, string>; // files at the base commit, for repo.readBase
  files?: Record<string, string>; // files at the head of the base branch, for codeHost.readFile
  dedupe?: { verdict?: "same" | "overlaps" | "different"; confidence?: number; closest?: string; injectionYes?: number } | "throw"; // the duplicate check's answers; default different
  writerText?: string; // the writer agent's reply
  writerThrows?: boolean; // the writer agent's call throws
  runs?: Map<string, RunRecord>; // another world's ci.runs: this world resumes or finishes runs that world saved
}

export const COMMIT: CommitMessage = {
  title: "feat(list): show a spinner while the list loads",
  message: "feat(list): show a spinner while the list loads\n\n- Show a spinner in src/List.tsx.\n\nTicket: https://tracker.example/8\nFactory run 41: https://ci.example/runs/41\nThis was generated by AI in the software factory.",
};
export const BOT = FAKE_FACTORY;
export const mrEvent = (actor: PersonRef = "dev"): FactoryEvent => ({ kind: "merged", ticket: "8", change: "5", actor });
const READY: FactoryEvent = { kind: "ready", ticket: "8", actor: "dev" };
const CHECKS: Record<Status, Checks> = { success: "green", failed: "red", running: "running", none: "none", absent: "absent" };
const DEDUPE = ["dedupe", "closest", "candidates_injection"];
const TRIAGE = ["injection", "type", "risk", "clarity", "effort"];

export function fakeWorld(o: WorldOptions = {}) {
  const reviews = [...(o.reviews ?? [[]])];
  const tracker = fakeTracker([
    { ref: "8", title: o.title ?? "Add a loading state", body: "Show a spinner while the list loads.", state: o.state === null ? undefined : (o.state ?? "ready") },
    { ref: "7", title: "An older ticket" },
    { ref: "9", title: "Another ticket" },
    { ref: "10", title: "A newer ticket" },
    ...Array.from({ length: o.otherRuns ?? 0 }, (_, i) => ({ ref: String(20 + i), state: "running" as const })),
  ]);
  tracker.startedBy = async () => "dev";
  tracker.trusted = async (actor) => actor !== FAKE_FACTORY && (o.actorLevel ?? 30) >= 30;
  const ticket = tracker.tickets.get("8")!;
  const host = fakeCodeHost({
    baseBranch: o.baseBranch,
    target: o.mrTarget,
    head: o.mrHead ?? "head5",
    landedSha: "manual789",
    existing: o.existingMr,
    merged: o.mrState === "merged",
    changeChecks: CHECKS[o.mrPipeline ?? "success"],
    branchChecks: CHECKS[o.mainPipeline ?? "success"],
    attachFails: o.attachFails,
    behind: o.behind,
    rebaseFails: o.rebaseFails,
    conflicts: o.conflicts,
    diffs: o.diffs,
    files: o.files,
  });
  // Merging closes the ticket, as "Closes #8" does.
  const merge = host.merge;
  host.merge = async (ref, sha, message) => {
    const landed = await merge(ref, sha, message);
    ticket.open = false;
    return landed;
  };
  const ci = fakeCi({ runs: o.runs, vars: { payload: o.payload ?? READY, run: "1", runUrl: "https://ci.example/runs/1" } });
  const chat = fakeChat();
  let dedupeAsked = 0;
  const judge = fakeJudge((q): JevAnswer => {
    if (DEDUPE.includes(q.id)) {
      if (o.dedupe === "throw") throw new Error("Celeris Jev call failed: HTTP 400");
      const d = o.dedupe ?? {};
      if (q.id === "dedupe") dedupeAsked++;
      const v: Record<string, JevAnswer["value"]> = { dedupe: d.verdict ?? "different", closest: d.closest ?? "9", candidates_injection: (d.injectionYes ?? 0.05) >= 0.5 };
      return { id: q.id, value: v[q.id], probability: q.id === "candidates_injection" ? (d.injectionYes ?? 0.05) : 0.9, confidence: q.id === "dedupe" ? (d.confidence ?? 0.95) : 0.9 };
    }
    if (TRIAGE.includes(q.id)) {
      if (o.jev1 === "throw") throw new Error("Celeris Jev call failed: HTTP 400");
      const t = o.jev1 ?? {};
      const p = t.injectionYes ?? 0.05;
      const v: Record<string, JevAnswer["value"]> = { injection: p >= 0.5, type: "feature", risk: t.risk ?? "low", clarity: t.clarity ?? 8, effort: 4 };
      return { id: q.id, value: v[q.id], probability: q.id === "injection" ? p : 0.9, confidence: 0.9 };
    }
    if (o.jev2 === "throw") throw new Error("Celeris Jev call failed: HTTP 503");
    const v: Record<string, JevAnswer["value"]> = { diff_risk: 3, scope: true, sensitive: false };
    return { id: q.id, value: v[q.id], probability: q.id === "sensitive" ? 0.05 : 0.95, confidence: 0.95 };
  });
  // The reviewer answers with the next review in the queue, as JSON text.
  const limit: Partial<HarnessResult> = { session: "sess-limit", ok: false, limitHit: true, text: "usage limit reached" };
  const stop: Partial<HarnessResult> = { session: "sess-stop", ok: false, stopped: true, text: "" };
  let prepared = false;
  let fixes = 0; // each author fix adds a line to the diff, as a real fix changes the code
  const harness = fakeHarness((job) => {
    if (job.role === "reviewer") return { text: JSON.stringify(reviews.shift() ?? []), toolCalls: [{ name: "Read", input: "{}", result: "x", ms: 1, ok: true }] };
    if (job.role === "writer" && o.writerThrows) throw new Error("writer harness crashed");
    if (job.role === "writer") return { text: o.writerText ?? "Does this belong in #9, or is it a separate change? This one also asks for a spinner." };
    if ((o.prepare === "limit" || o.prepare === "stop") && !job.resume && !prepared) return ((prepared = true), o.prepare === "limit" ? limit : stop);
    if (o.fixLimit && job.resume) return limit;
    if (o.fixStop && job.resume) return stop;
    if (job.role === "author" && job.resume) fixes++;
    return { session: "sess-1", costUsd: 0.1, tokens: { input: 100, output: 20, cacheRead: 7, cacheWrite: 3 }, contextTokens: 110, toolCalls: [{ name: "Read", input: '{"file_path":"a.ts"}', result: "text", ms: 12, ok: true }], text: "1. Which list?" };
  });
  const ran: string[] = [];
  let lintFails = o.lintFails ?? 0;
  let commitMessage = "";
  const proof = o.proof === undefined ? TEST_PROOF : o.proof;
  const proofText = proof === null ? undefined : typeof proof === "string" ? proof : JSON.stringify(proof);
  const frame = (proof as any)?.video ? [(proof as any).video.file.replace(/\.webm$/, "-01.png")] : []; // the first frame record.sh cuts
  const names = [...((proof as any)?.screens ?? []).flatMap((s: any) => [s.before, s.after]).filter(Boolean), ...frame];
  const images = o.images ?? Object.fromEntries(names.map((n: string) => [n, PNG]));
  const cloned: string[] = [];
  const mergedBase: string[] = [];
  const repo: Repo = {
    clone: async (ref) => void cloned.push(ref),
    diff: async () => ({ text: (o.diffText ?? "diff --git a/src/List.tsx b/src/List.tsx\n+  if (loading) return <Spinner />;") + "\n+// fix".repeat(fixes), numstat: o.numstat ?? "10\t2\tsrc/List.tsx\0" }),
    run: async (cmd) => (ran.push(cmd), { ok: o.gate !== "red" && !(cmd === "pnpm lint" && lintFails-- > 0), output: `ran ${cmd}` }),
    readBase: async (path) => o.baseFiles?.[path],
    readBytes: (path) => (path.startsWith(PROOF_DIR) ? images[path.slice(PROOF_DIR.length)] : undefined),
    commitAndPush: async (_b, message) => ((commitMessage = message), "head5"),
    mergeBase: async (branch) => (mergedBase.push(branch), o.conflictedFiles ?? []),
    readFile: (path) =>
      path === PROOF_FILE ? proofText : path === ".factory.yml" ? (o.factoryFile ?? "install: pnpm install --frozen-lockfile\nlint: pnpm lint\ntest: pnpm test:unit\nbuild: pnpm build\n") : path === "run/test-changes.md" ? o.testChanges : path === "run/commit-message.md" ? o.commitFile : undefined,
  };
  const seams = loadSeams();
  // The router's reviewer reads images in these tests, whatever seams.yml lists.
  const router = loadRouter(undefined, seams);
  seams.providers[router.low.reviewer.provider].images = [router.low.reviewer.model];
  const harnesses = {} as Record<HarnessName, Harness>;
  for (const n of HARNESS_NAMES) harnesses[n] = harness;
  const ctx: StepContext = {
    tracker, codeHost: host, ci, judge, chat, dashboard: fakeDashboard({ settings: o.settings ?? { thresholds: { maxAgentRounds: 5 } } }),
    harnesses,
    seams,
    record: newRecord(),
    target: loadTarget("gitlab_sample", { defaultApprover: "approver" }),
    router,
    dir: join(mkdtempSync(join(tmpdir(), "run-")), "target"), // emit writes events.jsonl in its parent
    repo,
    sleep: async () => {},
  };

  const w = {
    tracker, host, ci, chat, judge, harness, ran, ctx,
    // A change of ticket 8 that waits for a person, opened by an earlier build run.
    openChange: (body = "Factory run 41: https://ci.example/runs/41") => void host.openChange("factory/8-add-a-loading-state", "Add a loading state", body, "8"),
    get states() { return ticket.state ? [ticket.state] : []; },
    get workItemComments() { return tracker.posted.map((p) => p.text); },
    get mrComments() { return host.mrComments; },
    get mrDescription() { return host.mrDescription; },
    get mrTitle() { return host.mrTitle; },
    get mrOpened() { return host.mrOpened; },
    get merged() { return host.merged; },
    get mergedSha() { return host.mergedSha; },
    get revertOpened() { return host.revertOpened; },
    get cloned() { return cloned; },
    get mergedBase() { return mergedBase; },
    get mainPipelineRef() { return host.mainPipelineRef; },
    get commitMessage() { return commitMessage; },
    get cards() { return chat.sent; },
    get assigned() { return ticket.assignees.length > 0 || host.assigned.length > 0; },
    get closed() { return !ticket.open; },
    get finishTriggered() { return ci.finishTriggered; },
    get finishVars() { return ci.finishVars; },
    get restored() { return ci.restored; },
    get claudeRuns() { return harness.jobs.filter((j) => j.role !== "reviewer"); },
    get claudeCalls() { return this.claudeRuns.length; },
    get reviewsRun() { return harness.jobs.filter((j) => j.role === "reviewer").length; },
    get jevAsked() { return judge.asked; },
    get dedupeAsked() { return dedupeAsked; },
    get record() { return this.ctx.record; },
  };
  const p = o.payload as FactoryEvent | undefined;
  if (p?.kind === "merged") w.openChange();
  return w;
}

type World = ReturnType<typeof fakeWorld>;
// Each step's module, in the order of STEPS.
const MODULES: Record<string, { run(ctx: StepContext): Promise<StepOutcome> }> = {
  event, triage, "prepare-patch": preparePatch, "code-review": codeReview, "precommit-gate": precommitGate, "risk-check": riskCheck, decision, apply, verify, "result-saved": resultSaved,
};

// Like runStep without its files: the job names the step, and the step's outcome is applied before the next one.
async function runSteps(w: World, names: readonly string[]) {
  for (const name of names) {
    w.ctx.job = name;
    if ((await applyOutcome(w.ctx, await MODULES[name].run(w.ctx))).kind !== "next") break;
  }
  return w;
}
// A build pipeline whose decision job ended well (no job failed; a stopped or waiting run counts, its jobs skip) leaves
// its record with the CI, under its run ID, for the pipeline that continues it. A pipeline that threw leaves none,
// and a finish pipeline never does: the real CIs refuse both (gitlab: no successful decision job; local-ci: no `ok` file).
// One that threw after its push does (drain): runOne in worker.ts and keep_pushed in local-factory.sh mark that run ok.
const keep = (w: World, record: RunRecord) => void (w.ci.vars.run && w.ci.save(w.ci.vars.run, record));
export async function runBuildPipeline(w: World) {
  await runSteps(w, BUILD_STEPS);
  keep(w, w.ctx.record);
  return w;
}
// The build pipeline as CI runs it: one runStep per job, with the record passed through dir.
export async function runBuildJobs(w: World, dir = mkdtempSync(join(tmpdir(), "jobs-"))) {
  for (const name of BUILD_STEPS) await runStep(name, MODULES[name].run, { dir, make: () => w.ctx });
  keep(w, loadRecord(dir));
  return w;
}

// Runs the pipelines the steps and the pollers started, oldest first, as CI would: each gets its own variables (as the
// trigger sets them), a new run dir, and one runStep per job of its kind. The record it loads is the one its buildRun saved.
// A pipeline that starts more pipelines (decision starts finish) gets them run too. `only`: run the queued pipelines of
// that kind and leave the rest queued, to look at one pipeline alone.
export async function drain(w: World, only?: RunKind) {
  const next = () => {
    const i = w.ci.queue.findIndex((q) => !only || q.kind === only);
    return i < 0 ? undefined : w.ci.queue.splice(i, 1)[0];
  };
  for (let q = next(); q; q = next()) {
    w.ci.vars = { skipApply: !!q.skipApply, runUrl: `https://ci.example/runs/${q.run}`, run: q.run, ticket: q.ticket, change: q.change, buildRun: q.buildRun };
    w.ctx.dashboardStop = undefined; // a new process has not seen the dashboard's stop
    const dir = mkdtempSync(join(tmpdir(), "pipeline-"));
    try {
      for (const name of q.kind === "build" ? BUILD_STEPS : FINISH_STEPS) await runStep(name, MODULES[name].run, { dir, make: () => w.ctx });
    } catch (e) {
      if (q.kind === "build" && runFacts(loadRecord(dir)).pushed) keep(w, loadRecord(dir));
      throw e;
    }
    if (q.kind === "build") keep(w, loadRecord(dir));
  }
  return w;
}

// The scheduled jobs' view: tickets by state. Each waiting ticket's comment points to run 100 + ticket,
// and starting a build from that run "resumes" the session saved there.
export function fakeCtx(o: { ready?: number[]; waiting?: { iid: number; sessionId: string }[]; running: number; noteAuthor?: PersonRef; nonDeveloper?: number[] }) {
  const world = fakeWorld({ state: null });
  const waiting = o.waiting ?? [];
  const t = world.tracker;
  const add = (ref: string, state: FactoryState) => t.tickets.set(ref, { ...t.tickets.get("9")!, ref, state });
  for (const ref of o.ready ?? []) add(String(ref), "ready");
  for (const { iid } of waiting) add(String(iid), "waiting");
  for (let i = 0; i < o.running; i++) add(`r${i}`, "running");
  // Person user-<ticket> set the ticket ready. Tickets in nonDeveloper were set ready by a Reporter.
  t.startedBy = async (ref) => `user-${ref}`;
  t.trusted = async (actor) => !(o.nonDeveloper ?? []).some((n) => actor === `user-${n}`);
  t.comments = async (ref) => [{ author: o.noteAuthor ?? FAKE_FACTORY, byFactory: !o.noteAuthor, body: noteText({ kind: "waiting", run: String(100 + Number(ref)) }), at: "2026-10-29T00:00:00Z" }];
  const resumed: string[] = [];
  const start = world.ci.start;
  world.ci.start = async (run) => {
    const url = await start(run);
    const from = waiting.find((x) => String(100 + x.iid) === run.buildRun);
    if (from) resumed.push(from.sessionId);
    return url;
  };
  return Object.assign(world.ctx, { resumed, world });
}

// The finish run gets the ticket and change from its variables, and starts with the build record.
export function runFinishPipeline(w: World, o: { decision?: "auto" | "needs_approval"; skipApply?: boolean; smoke?: string; workItemIid?: string; mrIid?: string } = {}) {
  w.ci.vars = { ...w.ci.vars, payload: undefined, ticket: o.workItemIid ?? "8", change: o.mrIid ?? "5", skipApply: !!o.skipApply };
  w.tracker.tickets.get("8")!.state = "running";
  w.openChange();
  // Typed by the steps' own data types, so these fixtures cannot drift from what the build run saves.
  let r = { ...newRecord(), workItem: "acme/web/gitlab_sample#8" };
  const add = <K extends StepName>(step: K, d: StepData[K]) => void (r = addStep(r, step, d));
  add("event", { ticket: "8" });
  add("prepare-patch", { sessionId: "sess-1", commands: { install: "i", lint: "l", test: "t", build: "b", ...(o.smoke ? { smoke: o.smoke } : {}) } });
  add("precommit-gate", { passed: true, rounds: 1, branch: "factory/8-fix", sha: "head5", change: "5", changeUrl: "https://host.example/changes/5", images: {}, uploadFailed: [], commit: COMMIT });
  add("risk-check", { headSha: "head5", checks: "green", rules: [] });
  add("decision", o.decision === "needs_approval" ? { kind: "needs_approval", reasons: [] } : { kind: "auto" });
  w.ctx.record = r;
  return runSteps(w, FINISH_STEPS);
}

// What a comment the factory wrote says, read back through the conversation module.
export const noteIn = <K extends ReadKind>(body: string, kind: K): Read<K> | undefined => newestNote([{ author: FAKE_FACTORY, byFactory: true, body, at: "" }], kind);
export const cursorOf = (body: string) => noteIn(body, "cursor")?.cursor;
