import { loadSeams } from "./config";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { QueuedRun } from "./adapters/local-ci";
import { FACTORY_ROOT, SECRET_DIR, STATE_DIR } from "./repo";
import { BUILD_STEPS } from "./steps/run";
import { dropBlockedRuns, dropRunsOf, handler, improveDue, KEEP_RUNS_DAYS, machineHost, nextId, pruneRuns, runImprove, runOne, runShort, stepEnv, takeQueue, targetLock, tickTarget, type Exec, type Live } from "./worker";

const tmp = () => mkdtempSync(join(tmpdir(), "worker-"));
const base = { GL_TOKEN: "glpat-x", FACTORY_DASHBOARD_TOKEN: "dash", TENSORX_API_KEY: "tx" };

// A fake docker: `start -a` ends each step with codes[step] (0 by default). Copying run/ out makes out/run;
// decision's queue copy leaves a finish request, as decision's start() would. record: the run/record.json the steps leave.
function fakeDocker(codes: Record<string, number> = {}, record?: object) {
  const calls: string[][] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const exec: Exec = async (_cmd, args, env) => {
    calls.push(args);
    envs.push(env);
    if (args[0] === "start") return { code: codes[args[2].split("-").slice(2).join("-")] ?? 0, out: "" };
    if (args[0] === "cp" && args[1].endsWith(`:${FACTORY_ROOT}/run`)) {
      mkdirSync(join(args[2], "run"), { recursive: true });
      if (record) writeFileSync(join(args[2], "run", "record.json"), JSON.stringify(record));
    }
    if (args[0] === "cp" && args[1].includes("-decision:")) writeFileSync(join(args[2], "1-a.json"), JSON.stringify({ kind: "finish", target: "gitlab_sample", ticket: "8", buildRun: "7" }));
    return { code: 0, out: "" };
  };
  return { calls, envs, exec, started: () => calls.filter((a) => a[0] === "start").map((a) => a[2].split("-").slice(2).join("-")) };
}
const run = (d: ReturnType<typeof fakeDocker>, runs: string, queue: string, q: QueuedRun = { kind: "build", target: "gitlab_sample", ticket: "8" }) =>
  runOne(q, "7", { exec: d.exec, base, open: machineHost(), image: "factory-worker", lock: targetLock(), runsDir: runs, queueDir: queue });

test("a build run starts each step in its own container, saves run/ and marks it ok after decision, then queues what it asked", async () => {
  const d = fakeDocker(), runs = tmp(), queue = tmp();
  await run(d, runs, queue);
  expect(d.started()).toEqual(BUILD_STEPS);
  const create = d.calls.find((a) => a[0] === "create" && a.includes("factory/steps/triage.ts"))!;
  expect(create).toContain(`factory-run-7:${FACTORY_ROOT}/run`);
  expect(create).toContain(`FACTORY_GITLAB_TOKEN=${SECRET_DIR}/FACTORY_GITLAB_TOKEN`); // a path, never the token
  expect(create.join(" ")).not.toContain("glpat-x");
  // A provider key goes by name only: its value is in docker's env, never on the command line.
  expect(create).toContain("TENSORX_API_KEY");
  expect(create.join(" ")).not.toContain("TENSORX_API_KEY=");
  expect(d.envs[d.calls.indexOf(create)]).toMatchObject({ TENSORX_API_KEY: "tx" });
  expect(existsSync(join(runs, "7", "ok"))).toBe(true);
  expect(readdirSync(queue)).toEqual(["1-a.json"]);
  expect(d.calls.at(-1)).toEqual(["volume", "rm", "-f", "factory-run-7", "factory-ref-7"]);
});

test("a failed step ends the run, and a run whose decision did not pass gets no ok", async () => {
  const d = fakeDocker({ "code-review": 1 }), runs = tmp();
  await run(d, runs, tmp());
  expect(d.started()).toEqual(["event", "triage", "prepare-patch", "code-review"]);
  expect(existsSync(join(runs, "7", "ok"))).toBe(false);
});

// What a run did up to its first decision, the start of a round on its change, and the round's push and block.
const PUSHED = { step: "precommit-gate", data: { passed: true, change: "5" } };
const FIRST = [{ step: "event" }, PUSHED, { step: "decision", data: { kind: "needs_approval", reasons: [] } }];
const BLOCKED = { step: "blocked", data: { reason: "x" } };

test("a round that blocks after its push is saved as a run to go on from, in place of the one before it; one that blocks before it is not", async () => {
  const runs = tmp();
  const round = (steps: object[]) => fakeDocker({ "risk-check": 1 }, { workItem: "g/r#8", steps: [...FIRST, { step: "event" }, ...steps, BLOCKED] });
  savedRun(runs, "2", "g/r#8", true);
  await run(round([]), runs, tmp());
  expect(readdirSync(runs)).toEqual(["2"]);
  await run(round([PUSHED]), runs, tmp());
  expect(readdirSync(runs)).toEqual(["7"]);
  expect(existsSync(join(runs, "7", "ok"))).toBe(true);
});

test("a finish run mounts its build run read-only, and only one the worker marked ok", async () => {
  const runs = tmp();
  const finish = { kind: "finish" as const, target: "gitlab_sample", ticket: "8", change: "3", buildRun: "4" };
  await expect(run(fakeDocker(), runs, tmp(), finish)).rejects.toThrow(/not a finished build run/);
  mkdirSync(join(runs, "4"));
  writeFileSync(join(runs, "4", "ok"), "");
  const d = fakeDocker();
  await run(d, runs, tmp(), finish);
  expect(d.started()).toEqual(["apply", "verify", "result-saved"]);
  expect(d.calls.find((a) => a[0] === "create" && a.includes("factory/steps/apply.ts"))).toContain(`factory-ref-7:${STATE_DIR}/runs:ro`);
});

test("a queued run with a bad value starts nothing", async () => {
  const d = fakeDocker();
  await expect(run(d, tmp(), tmp(), { kind: "build", target: "gitlab_sample", ticket: "8; rm -rf /" })).rejects.toThrow(/FACTORY_WORK_ITEM_IID/);
  expect(d.calls).toEqual([]);
});

test("the event steps of one target run one at a time", async () => {
  const lock = targetLock();
  const order: string[] = [];
  const job = (n: string) => lock("t", async () => { order.push(`${n} in`); await new Promise((r) => setTimeout(r, 5)); order.push(`${n} out`); return true; });
  await Promise.all([job("a"), job("b")]);
  expect(order).toEqual(["a in", "a out", "b in", "b out"]);
});

test("takeQueue takes valid runs oldest first and moves a bad file aside; nextId counts up", () => {
  const q = tmp();
  writeFileSync(join(q, "2.json"), JSON.stringify({ kind: "finish", target: "t", ticket: "9" }));
  writeFileSync(join(q, "1.json"), JSON.stringify({ kind: "build", target: "t", ticket: "8" }));
  writeFileSync(join(q, "3.json"), JSON.stringify({ kind: "deploy", target: "t" }));
  expect(takeQueue(q).map((r) => r.ticket)).toEqual(["8", "9"]);
  expect(readdirSync(q)).toEqual(["3.json.bad"]);
  const runs = tmp();
  expect([nextId(runs), nextId(runs)]).toEqual(["1", "2"]);
});

test("a cancel kills the running step's container and starts no next step", async () => {
  const d = fakeDocker(), live: Live = { cancelled: false };
  const exec: Exec = async (cmd, args, env) => {
    if (args[0] === "start" && args[2].endsWith("-triage")) { live.cancelled = true; await live.kill?.(); return { code: 137, out: "" }; }
    return d.exec(cmd, args, env);
  };
  await runOne({ kind: "build", target: "gitlab_sample", ticket: "8" }, "7", { exec, base, open: machineHost(), image: "factory-worker", lock: targetLock(), runsDir: tmp(), queueDir: tmp(), live });
  expect(d.calls.filter((a) => a[0] === "start").map((a) => a[2])).toEqual(["factory-7-event"]);
  expect(d.calls).toContainEqual(["kill", "factory-7-triage"]);
});

test("the dashboard's calls need its token, and only cancel and dispatch are served", async () => {
  const seen: string[] = [];
  const h = handler("dash", { cancel: async (r) => (seen.push(`cancel ${r}`), r === "7"), dispatch: (t) => (seen.push(`dispatch ${t}`), true) });
  const post = async (url: string, token = "dash", method = "POST") => {
    let code = 0;
    const res = { writeHead: (c: number) => ((code = c), { end: () => {} }) } as never;
    await h({ url, method, headers: { authorization: `Bearer ${token}` } }, res);
    return code;
  };
  expect(await post("/runs/7/cancel", "wrong")).toBe(401);
  expect(await post("/runs/7/cancel")).toBe(204);
  expect(await post("/runs/8/cancel")).toBe(404);
  expect(await post("/runs/7/cancel", "dash", "GET")).toBe(404);
  expect(await post("/dispatch/gitlab_sample")).toBe(202);
  expect(await post("/dispatch/../x")).toBe(404);
  expect(seen).toEqual(["cancel 7", "cancel 8", "dispatch gitlab_sample"]);
});

test("the watcher gets the person's source only when one is given", () => {
  expect(stepEnv(base, { schedule: "watch", target: "gitlab_sample", source: "web" }).CI_PIPELINE_SOURCE).toBe("web");
  expect(stepEnv(base, { schedule: "poll", target: "gitlab_sample" }).CI_PIPELINE_SOURCE).toBeUndefined();
});

test("a step gets the key of every provider in seams.yml, and no other variable", () => {
  const seams = { ...loadSeams(), providers: { other: { name: "other", api: "openai" as const, keyEnv: "OTHER_API_KEY", models: {} } } };
  const e = stepEnv({ ...base, OTHER_API_KEY: "o", CELERIS_API_KEY: "b", UNRELATED: "u" }, { schedule: "poll", target: "gitlab_sample" }, seams);
  expect(e).toMatchObject({ OTHER_API_KEY: "o", CELERIS_API_KEY: "b" });
  expect(e.TENSORX_API_KEY).toBeUndefined();
  expect(e.UNRELATED).toBeUndefined();
});

test("improveDue is true once a week per target and writes the time first", () => {
  const dir = tmp(), day = 86_400_000, t0 = new Date("2026-11-02T06:00:00Z");
  expect(improveDue("t", t0, dir)).toBe(true);
  expect(improveDue("t", new Date(t0.getTime() + 6 * day), dir)).toBe(false);
  expect(improveDue("t", new Date(t0.getTime() + 7 * day), dir)).toBe(true);
  expect(improveDue("t", new Date(t0.getTime() + 8 * day), dir)).toBe(false); // the time moved to day 7
  expect(improveDue("other", t0, dir)).toBe(true); // a second target has its own file
  expect(improveDue("t", new Date(t0.getTime() + 14 * day), dir)).toBe(true);
});

test("an improve step gets FACTORY_SCHEDULE=improve", () => {
  expect(stepEnv(base, { schedule: "improve", target: "gitlab_sample" })).toMatchObject({ FACTORY_SCHEDULE: "improve", FACTORY_PIPELINE: "" });
});

// The improve step clones into <cwd>/run/target, so each job needs a folder of its own: one shared folder would hand a
// later job (or another target) the first clone, and two targets would race on it.
test("each improve job runs in a new working folder that is gone afterwards", async () => {
  const secrets = SECRET_DIR, made = !existsSync(secrets);
  mkdirSync(secrets, { recursive: true });
  const seen: { target: string; cwd: string; script: string; existed: boolean; schedule: string }[] = [];
  const exec: Exec = async (_cmd, args, env, cwd) => {
    mkdirSync(join(cwd!, "run", "target"), { recursive: true }); // what the clone does
    seen.push({ target: env!.FACTORY_TARGET, cwd: cwd!, script: args.at(-1)!, existed: existsSync(cwd!), schedule: env!.FACTORY_SCHEDULE });
    if (seen.length === 3) throw new Error("exec failed");
    return { code: 0, out: "" };
  };
  try {
    await runImprove(exec, base, "a");
    await runImprove(exec, base, "a");
    await expect(runImprove(exec, base, "b")).rejects.toThrow("exec failed");
    expect(new Set(seen.map((s) => s.cwd)).size).toBe(3);
    for (const s of seen) {
      expect(s.existed).toBe(true);
      expect(existsSync(s.cwd)).toBe(false); // removed, also when the step threw
      expect(s.script).toBe(join(FACTORY_ROOT, "factory/steps/improve.ts")); // absolute, since cwd is not the factory root
      expect(s.schedule).toBe("improve");
    }
  } finally {
    if (made) rmSync(secrets, { recursive: true, force: true });
  }
});

test("each tick polls; the hourly tick also retries, watches and starts a due improve job once a week", async () => {
  const secrets = SECRET_DIR, made = !existsSync(secrets);
  mkdirSync(secrets, { recursive: true });
  const runsDir = mkdtempSync(join(tmpdir(), "tick-"));
  const steps: string[] = [];
  const exec: Exec = async (_cmd, args) => (steps.push(args.at(-1)!.replace(/^.*\/|\.ts$/g, "")), { code: 0, out: "" });
  const improved: string[] = [];
  const o = { watch: true, improve: (t: string) => void improved.push(t), now: new Date("2026-11-04T12:00:00Z"), runsDir };
  try {
    await tickTarget(exec, base, "a", 1, o);
    expect(steps).toEqual(["poll"]);
    await tickTarget(exec, base, "a", 60, o);
    expect(steps).toEqual(["poll", "poll", "resume-waiting", "watcher"]);
    expect(improved).toEqual(["a"]);
    await tickTarget(exec, base, "a", 120, { ...o, watch: false });
    expect(steps.slice(4)).toEqual(["poll", "resume-waiting"]);
    expect(improved).toEqual(["a"]); // not due again within the week
    // A failing target is logged, and the tick goes on to the next target.
    const failing: Exec = async () => { throw new Error("docker down"); };
    await expect(tickTarget(failing, base, "a", 1, o)).resolves.toBeUndefined();
  } finally {
    if (made) rmSync(secrets, { recursive: true, force: true });
  }
});

// The fix step gets its plan in the env, may have no target (a plan for the factory repo), and its exit code comes back.
test("runShort fix passes the plan, accepts an empty target and returns the exit code", async () => {
  mkdirSync(SECRET_DIR, { recursive: true });
  let env: Record<string, string> = {};
  const exec: Exec = async (_cmd, _args, e) => { env = e!; return { code: 3, out: "" }; };
  expect(await runShort(exec, base, "fix", "", undefined, tmpdir(), { FACTORY_PLAN: '{"id":"x"}' })).toBe(3);
  expect(env).toMatchObject({ FACTORY_PIPELINE: "fix", FACTORY_TARGET: "", FACTORY_PLAN: '{"id":"x"}' });
  expect(() => stepEnv(base, { schedule: "poll", target: "" })).toThrow(); // other steps still need a target
});

// A saved run as the worker leaves it: run/record.json with its ticket, and `ok` for a build run whose decision passed.
function savedRun(runs: string, id: string, workItem: string, ok: boolean, daysOld = 0, lastStep = "decision") {
  const dir = join(runs, id);
  mkdirSync(join(dir, "run"), { recursive: true });
  writeFileSync(join(dir, "run", "record.json"), JSON.stringify({ workItem, steps: [{ step: "event" }, { step: lastStep }] }));
  if (ok) writeFileSync(join(dir, "ok"), "");
  const t = new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000);
  utimesSync(dir, t, t);
}

test("pruneRuns keeps each ticket's newest run and newest ok build run, and deletes the rest", () => {
  const runs = tmp(), queue = tmp();
  savedRun(runs, "1", "g/r#58", true);
  savedRun(runs, "2", "g/r#58", true);
  savedRun(runs, "3", "g/r#58", false); // the newest run failed: the ok run 2 stays for a resume
  savedRun(runs, "4", "g/r#140", true);
  savedRun(runs, "5", "g/r#140", true);
  savedRun(runs, "6", "", false);
  writeFileSync(join(runs, "last-id"), "6");
  writeFileSync(join(runs, "improve-t"), "x");
  expect(pruneRuns(runs, queue).sort()).toEqual(["1", "4"]);
  expect(readdirSync(runs).sort()).toEqual(["2", "3", "5", "6", "improve-t", "last-id"]);
  expect(pruneRuns(runs, queue)).toEqual([]); // nothing more to delete
});

test("pruneRuns keeps a run a queued run or the caller names, and drops a ticket's last runs after KEEP_RUNS_DAYS", () => {
  const runs = tmp(), queue = tmp();
  savedRun(runs, "1", "g/r#58", true);
  savedRun(runs, "2", "g/r#58", true);
  savedRun(runs, "3", "g/r#58", true);
  savedRun(runs, "4", "g/r#99", true, KEEP_RUNS_DAYS + 1);
  savedRun(runs, "5", "g/r#77", true, KEEP_RUNS_DAYS - 1);
  writeFileSync(join(queue, "1-a.json"), JSON.stringify({ kind: "finish", target: "t", ticket: "58", buildRun: "1" }));
  writeFileSync(join(queue, "2-b.json"), "not json");
  expect(pruneRuns(runs, queue, new Date(), ["2"]).sort()).toEqual(["4"]);
  expect(readdirSync(runs).sort()).toEqual(["1", "2", "3", "5"]);
});

// A blocked run never continues, so nothing reads the saved runs of its ticket again.
test("dropBlockedRuns deletes every run of a ticket whose newest run ended blocked, except one a queued run names", () => {
  const runs = tmp(), queue = tmp();
  savedRun(runs, "1", "g/r#58", true);
  savedRun(runs, "2", "g/r#58", true);
  savedRun(runs, "3", "g/r#58", true, 0, "blocked");
  savedRun(runs, "4", "g/r#140", true, 0, "blocked");
  savedRun(runs, "5", "g/r#140", true); // ready again after the block: the newest run did not block
  savedRun(runs, "6", "g/r#77", true);
  savedRun(runs, "7", "g/r#77", true, 0, "blocked");
  writeFileSync(join(queue, "1-a.json"), JSON.stringify({ kind: "finish", target: "t", ticket: "77", buildRun: "6" }));
  expect(dropBlockedRuns(runs, queue).sort()).toEqual(["1", "2", "3", "7"]);
  expect(readdirSync(runs).sort()).toEqual(["4", "5", "6"]);
  // pruneRuns drops them too, also the run the caller names, which is the run that just blocked.
  savedRun(runs, "8", "g/r#140", true, 0, "blocked");
  expect(pruneRuns(runs, queue, new Date(), ["8"]).sort()).toEqual(["4", "5", "8"]);
});

// A round or a finish run blocked: its record goes on from the build run the factory decided on. The change waits for a person, and a request on it
// starts a round from that build run's saved copy.
test("dropBlockedRuns keeps the newest build run a round can start from when a round blocked, and drops it once the change is merged", () => {
  const runs = tmp(), queue = tmp();
  const blocked = (id: string, ...steps: object[]) => {
    savedRun(runs, id, "g/r#58", true); // the worker marks a blocked run ok too: its last steps skip and end well
    writeFileSync(join(runs, id, "run", "record.json"), JSON.stringify({ workItem: "g/r#58", steps: [{ step: "event" }, ...steps, { step: "blocked", data: { reason: "x" } }] }));
  };
  const decided = { step: "decision", data: { kind: "needs_approval", reasons: [] } };
  savedRun(runs, "1", "g/r#58", true);
  savedRun(runs, "2", "g/r#58", true);
  savedRun(runs, "3", "g/r#58", false); // a round the event step did not start
  blocked("4", decided, { step: "event" });
  expect(dropBlockedRuns(runs, queue).sort()).toEqual(["1", "3", "4"]);
  blocked("5", decided, { step: "event" });
  expect(pruneRuns(runs, queue, new Date(), ["5"])).toEqual(["5"]); // the caller's own run too, as for any block
  blocked("6", { ...decided, data: { kind: "auto" } }, { step: "apply", data: { sha: "landed1" } });
  expect(dropBlockedRuns(runs, queue).sort()).toEqual(["2", "6"]);
});

// A round that blocked after its push: the change names that round, so the next one starts from its copy, and never from the run before it.
test("dropBlockedRuns keeps a round that blocked after its push, also when the round after it blocks before its own push", () => {
  const runs = tmp(), queue = tmp();
  const round = (id: string, ok: boolean, ...steps: object[]) => {
    savedRun(runs, id, "g/r#58", ok);
    writeFileSync(join(runs, id, "run", "record.json"), JSON.stringify({ workItem: "g/r#58", steps: [...FIRST, ...steps, BLOCKED] }));
  };
  savedRun(runs, "2", "g/r#58", true);
  round("3", true, { step: "event" }, PUSHED);
  expect(pruneRuns(runs, queue)).toEqual(["2"]);
  round("4", true, { step: "event" }, PUSHED, BLOCKED, { step: "event" }); // the worker marks it ok too
  expect(pruneRuns(runs, queue)).toEqual(["4"]);
  expect(readdirSync(runs)).toEqual(["3"]);
});

// A paused run is ok too, for its resume. If that resume blocks or dies before a push, the next round starts from the run the change names.
const PAUSES: [string, object[], string][] = [
  ["before its push, the run before it", [{ step: "prepare-patch", data: { sessionId: "s", limit: true } }], "2"],
  ["after its push, that round", [PUSHED, { step: "risk-check", data: { sessionId: "s", stopped: true } }], "3"],
];
test.each(PAUSES)("pruneRuns keeps a round that paused, and once its resume blocks, the run the change names: after a pause %s", (_n, pause, named) => {
  const runs = tmp(), queue = tmp();
  const round = (id: string, ok: boolean, ...steps: object[]) => {
    savedRun(runs, id, "g/r#58", ok);
    writeFileSync(join(runs, id, "run", "record.json"), JSON.stringify({ workItem: "g/r#58", steps: [...FIRST, { step: "event" }, ...pause, ...steps] }));
  };
  savedRun(runs, "2", "g/r#58", true);
  round("3", true);
  pruneRuns(runs, queue);
  expect(readdirSync(runs)).toContain("3");
  round("4", false, { step: "event" }, BLOCKED);
  pruneRuns(runs, queue);
  expect(readdirSync(runs)).toEqual([named]);
});

// The gate step is done, so the resume pushes nothing. Its decision step makes the change name the resumed run (steps/decision.ts).
test("pruneRuns keeps a run that was resumed after its push and decided, when the round after it blocks", () => {
  const runs = tmp(), queue = tmp();
  const save = (id: string, ok: boolean, ...steps: object[]) => {
    savedRun(runs, id, "g/r#58", ok);
    writeFileSync(join(runs, id, "run", "record.json"), JSON.stringify({ workItem: "g/r#58", steps }));
  };
  const paused = [{ step: "event" }, PUSHED, { step: "risk-check", data: { sessionId: "s", stopped: true } }];
  const resumed = [...paused, { step: "event" }, { step: "decision", data: { kind: "needs_approval", reasons: [] } }];
  save("2", true, ...paused);
  save("3", true, ...resumed);
  save("4", false, ...resumed, { step: "event" }, BLOCKED);
  pruneRuns(runs, queue);
  expect(readdirSync(runs)).toEqual(["3"]);
});

test("dropRunsOf deletes every saved run of the work items it gets, except one a queued run names", () => {
  const runs = tmp(), queue = tmp();
  savedRun(runs, "1", "g/r#58", true);
  savedRun(runs, "2", "g/r#58", false);
  savedRun(runs, "3", "g/r#5", true); // another ticket, and another target's ticket with the same number
  savedRun(runs, "4", "g/other#58", true);
  savedRun(runs, "5", "g/r#77", true);
  savedRun(runs, "6", "", false);
  writeFileSync(join(runs, "last-id"), "6");
  writeFileSync(join(queue, "1-a.json"), JSON.stringify({ kind: "finish", target: "t", ticket: "77", buildRun: "5" }));
  expect(dropRunsOf(["g/r#58", "g/r#77"], runs, queue).sort()).toEqual(["1", "2"]);
  expect(readdirSync(runs).sort()).toEqual(["3", "4", "5", "6", "last-id"]);
});

test("savedRuns and pruneRuns go on when another process deletes a run meanwhile", () => {
  const runs = tmp();
  savedRun(runs, "1", "g/r#1", true);
  symlinkSync(join(runs, "gone"), join(runs, "2")); // listed, but not there any more
  expect(pruneRuns(runs, tmp())).toEqual([]);
  expect(readdirSync(runs)).toContain("1");
});

test("a saved run deletes the older runs of its ticket", async () => {
  const runs = tmp(), queue = tmp();
  savedRun(runs, "5", "g/r#8", true);
  savedRun(runs, "6", "g/r#8", true);
  await run(fakeDocker(), runs, queue); // run 7 saves a run/ with no record, so it counts as a ticket of its own
  expect(readdirSync(runs).sort()).toEqual(["6", "7"]);
});
