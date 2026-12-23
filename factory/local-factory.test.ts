// The local loop as it runs on a Mac: the real local-factory.sh starts the real local-run.sh, in a factory of its own under a
// HOME of its own. Only `node` is a stand-in: a poll prints what the test says, and a step writes what the real one leaves in run/.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { TSX_IMPORT } from "./agents";

const HERE = fileURLToPath(new URL("..", import.meta.url));
const step = (name: string, data = {}) => JSON.stringify({ step: name, data });
const record = (...steps: string[]) => `echo '{"workItem":"g/r#'"$FACTORY_WORK_ITEM_IID"'","steps":[${steps.join(",")}]}' > run/record.json`;
const PUSHED = step("precommit-gate", { passed: true, change: "5" });
const DECIDED = step("decision", { kind: "needs_approval", reasons: [] });
const DIES = "kill -9 $PPID"; // ends local-run.sh there, as a reboot would
const ENDS = "touch run/stop"; // the steps after it skip, as runStep leaves it when a run pauses or does not start

// Runs the loop until every poll is used up and no run is at work. `polls`: one line of shell per poll, which prints its entries; $first
// is the number of the first run. `steps`: shell in place of what a step does, in the first run or in run number `nth`. `bin`: more commands
// that stand in for the Mac's.
function loop(polls: string[], { steps = {}, nth = 1, bin = {} }: { steps?: Record<string, string>; nth?: number; bin?: Record<string, string> } = {}) {
  const home = mkdtempSync(join(tmpdir(), "loop-"));
  const root = join(home, "factory"), runs = join(root, ".cache/runs");
  const put = (path: string, text: string, mode?: number) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), text, { mode }); };
  for (const f of ["local-factory.sh", "local-run.sh"]) put(`factory/${f}`, readFileSync(join(HERE, f), "utf8"), 0o755);
  put("factory/targets/t.yml", "maxRuns: 2\n");
  put("factory/package.json", '{"type":"module"}');
  put("factory/factory/worker.ts", `export * from ${JSON.stringify(join(HERE, "factory/worker.ts"))};\n`);
  put("polls", polls.map((p) => `${p}\n`).join(""));
  // A round's event step, with the real adapter: it puts back the run/ of the build run its change names, or fails.
  put("restore.mts", `import { makeLocalCi } from ${JSON.stringify(join(HERE, "factory/adapters/local-ci.ts"))};
await makeLocalCi({ FACTORY_PIPELINE: "build", FACTORY_TARGET: "t" }, "/", { queue: "/none", runs: ${JSON.stringify(runs)} }).restoreRun(process.env.FACTORY_BUILD_PIPELINE_ID!);\n`);
  const node = `
runs="${runs}" first=$(ls "${runs}" 2>/dev/null | head -1)
case "$*" in
  *poll.ts*) line=$(head -1 "${home}/polls"); sed -i '' 1d "${home}/polls"; eval "$line"; exit 0 ;;
  *record.json*) exec "${process.execPath}" "$@" ;;
  *pruneRuns*) shift 2; exec "${process.execPath}" --import "${TSX_IMPORT}" "$@" ;;
  *factory/steps/*) [ ! -f run/stop ] || exit 0 ;;
  *) exit 0 ;;
esac
name=$(basename "$(printf '%s\\n' "$@" | grep factory/steps/)" .ts)
if [ "$FACTORY_RUN_ID" = "$(ls "$runs" | sed -n ${nth}p)" ]; then case "$name" in
${Object.entries(steps).map(([n, sh]) => `  ${n}) ${sh}; exit 0 ;;`).join("\n")}
esac; fi
case "$name" in
  event) [ -z "$FACTORY_BUILD_PIPELINE_ID" ] || "${process.execPath}" --import "${TSX_IMPORT}" "${home}/restore.mts" || exit 1
    mkdir -p run/target; ${record(step("event"))} ;;
  precommit-gate) echo "$FACTORY_RUN_ID" >> run/target/work; ${record(step("event"), PUSHED)} ;;
  decision) ${record(step("event"), PUSHED, DECIDED)} ;;
esac`;
  // The pause between two polls: it waits for the runs at work, or until one of them makes the file "poll", and ends the loop after the last poll.
  const sleep = `n=0; while ls "${root}"/slots/*/pid >/dev/null 2>&1 && ! rm "${home}/poll" 2>/dev/null && [ $n -lt 400 ]; do /bin/sleep 0.05; n=$((n + 1)); done
[ -s "${home}/polls" ] || kill -TERM $PPID`;
  for (const [name, body] of Object.entries({ node, sleep, ...bin })) put(`bin/${name}`, `#!/bin/sh\n${body}\n`, 0o755);
  const r = spawnSync("bash", [join(root, "local-factory.sh"), "run"], {
    encoding: "utf8", timeout: 100_000,
    env: { PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home, GL_TOKEN: "x", FACTORY_DASHBOARD_TOKEN: "x" },
  });
  // Each saved run, oldest first: its number, whether a later run may go on from it, which runs worked on its clone, and its author's session.
  const saved = readdirSync(runs).filter((n) => /^\d+$/.test(n)).sort().map((run) => {
    const lines = (f: string) => { const path = join(runs, run, "run", f); return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : []; };
    return { run, ok: existsSync(join(runs, run, "ok")), work: lines("target/work"), session: lines("claude-home/session") };
  });
  return { saved, log: r.stdout + r.stderr };
}
const onMac = test.skipIf(process.platform !== "darwin"); // a CI image may have no rsync

// The change names the dead run, and only its slot has what that run pushed. Ticket 9 takes the slot before the round starts in another.
// In the risk check it dies while the second poll reads: only keep_pushed before that start can still keep it.
const CUT_COPY = `for to; do :; done; [ ! -f "$HOME/cut" ] || exec /usr/bin/rsync "$@"; touch "$HOME/cut"; mkdir -p "$to/target"; ${DIES}`;
const DIES_IN_POLL = `touch "$HOME/poll"; while [ ! -f "$HOME/reads" ]; do /bin/sleep 0.05; done; ${DIES}`;
const READS = 'touch "$HOME/reads"; while [ -f "$HOME/factory/slots/t-1/pid" ]; do /bin/sleep 0.05; done';
onMac.each([
  ["in the risk check", { steps: { "risk-check": DIES_IN_POLL } }],
  ["while its copy is saved", { bin: { rsync: CUT_COPY } }],
  // A run resumed after its gate step pushes nothing, and its decision step makes the change name it.
  ["while its copy is saved, after a resume that only had to decide", { steps: { "precommit-gate": 'echo "$FACTORY_RUN_ID" >> run/target/work', decision: record(step("event"), DECIDED) }, bin: { rsync: CUT_COPY } }],
])("a round goes on with what the run before it pushed, when that run died %s", (_n, o) => {
  const { saved, log } = loop(["echo 8", `${READS}; echo 9 8:$first:5`], o);
  const dead = saved[0].run;
  const round = saved.find((s) => s.run !== dead && s.work.includes(dead));
  expect(round?.work, log).toEqual([dead, round?.run]);
  expect(round?.ok).toBe(true);
}, 120_000);

// A person merged the dead run's change. The poll starts its finish run with the run's record only when it finds the copy (savedRunOf in
// steps/poller.ts). Here ticket 9 starts only then.
onMac("the first poll after a run died past its push finds the copy of that run", () => {
  const { saved, log } = loop(["echo 8", '[ ! -f "$runs/$first/ok" ] || echo 9'], { steps: { "risk-check": DIES } });
  expect(saved, log).toHaveLength(2);
}, 120_000);

// The author has written code, and nothing is pushed yet. The poll prints a paused run it resumes with no change.
onMac.each([
  ["reached the usage limit", { sessionId: "s", limit: true }],
  ["read @factory stop", { sessionId: "s", stopped: true, switchOff: false }],
])("a run whose author %s goes on with its code and its session", (_n, pause) => {
  const author = `mkdir -p run/claude-home; echo "$FACTORY_RUN_ID" | tee run/claude-home/session >> run/target/work; ${record(step("event"), step("prepare-patch", pause))}; ${ENDS}`;
  const { saved, log } = loop(["echo 8", "echo 8:$first"], { steps: { "prepare-patch": author } });
  const [paused, resumed] = saved;
  expect(resumed, log).toEqual({ run: expect.any(String), ok: true, work: [paused.run, resumed?.run], session: [paused.run] });
}, 120_000);

// Its change still names the run before it. Marked ok, this one would be the ticket's newest one, and pruneRuns would delete the other. The event
// step starts no round for an injection, a stale build or no request, and that run saves only its record.
onMac.each([
  ["dies before its push", { "code-review": DIES }],
  // Its record still holds the push of the run it went on from.
  ["dies after a gate step it skipped", { "precommit-gate": record(step("event"), PUSHED, DECIDED, step("event")), "risk-check": DIES }],
  ["the event step does not start", { event: `${record(step("event", { start: false, reason: "no-request" }))}; ${ENDS}` }],
])("a round that %s is no run to go on from", (_n, steps) => {
  const { saved, log } = loop(["echo 8", "echo 8:$first:5", "echo 9"], { steps, nth: 2 });
  expect(saved.map((s) => s.ok), log).toEqual([true, false, true]);
}, 120_000);

// The step fails, so local-run.sh ends there. Ticket 9 runs next, and the end of its run deletes the saved runs no ticket can continue from.
onMac.each([
  ["in the gate step", "precommit-gate", 'echo "$FACTORY_RUN_ID" >> run/target/work; '],
  ["in the risk check", "risk-check", ""],
])("a round goes on with what the round before it pushed, when that round blocked %s after its push", (_n, at, work) => {
  const blocks = `${work}echo "$FACTORY_RUN_ID" > "$HOME/blocked"; ${record(step("event"), PUSHED, DECIDED, step("event"), PUSHED, step("blocked", { reason: "x" }))}; exit 1`;
  const { saved, log } = loop(["echo 8", "echo 8:$first:5", "echo 9", 'echo "8:$(cat "$HOME/blocked"):5"'], { steps: { [at]: blocks }, nth: 2 });
  const last = saved.at(-1)!;
  expect(last.work, log).toEqual([expect.any(String), expect.any(String), last.run]);
  expect(last.ok).toBe(true);
  expect(log.match(/== decision/g), log).toHaveLength(3); // the round that blocked ran no step after it
}, 120_000);

onMac("a saved run that was deleted does not come back from the slot it ran in", () => {
  const { saved, log } = loop(["echo 8", 'rm -rf "$runs/$first"; echo 9']);
  expect(saved, log).toHaveLength(1);
}, 120_000);

onMac("a run that waits for its checks goes on to its end while another ticket starts", () => {
  const { saved, log } = loop(["echo 8", "echo 9"], { steps: { "risk-check": 'touch "$HOME/poll"; while [ ! -d "$HOME/factory/slots/t-2/run" ]; do /bin/sleep 0.05; done' } });
  expect(log).not.toContain("ended with an error");
  expect(saved.map((s) => s.ok), log).toEqual([true, true]);
}, 120_000);
