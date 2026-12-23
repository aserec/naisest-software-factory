import { eventsOfType, STATES, type ControlRequest, type FactoryState, type RunEvent } from "software-factory/run-events";

// The one place that reads a run's state: what it is in, what a person may do, and whether it is stuck.
// Pure, so the server (db.request, the routes) and the run page read the same answer.

export type Action = ControlRequest["kind"]; // stop | resume | restart | ready
// since and inner time the open round: a gate runs patch rounds inside it, and each round gets its own limit (run 556's
// gate was called stuck 10 s into its fourth round, 50 min after the gate first started).
export interface LastStep { step: string; startedAt: string; ended: boolean; since: string; inner?: string }

export interface RunView {
  state?: FactoryState; // the run's newest label_change, else the fallback
  ended: boolean; // the run has a run_end event, and no step started after it
  paused: boolean; // halted before a final state and waits to go on
  stuck: boolean; // the last step runs past its limit, and the run is neither ended nor paused
  lastStep?: LastStep;
  cancelled: boolean; // a pipeline cancel ended the run's stop request
  restarted: boolean; // a restart of this run is done
  pending: Action[]; // requests that wait for the factory; a cancelled stop does not count
  actions: Action[]; // what a person may request now
  refusals: Partial<Record<Action, string>>; // why each action that is not in `actions` is refused
}

export interface RunViewInput {
  events: RunEvent[]; // of the run, oldest first; other event types are ignored
  requests?: ControlRequest[]; // of the run
  newer?: boolean; // a newer run of the same work item exists
  limits?: Record<string, number>; // minutes per step; a step without a limit is never stuck
  now?: Date;
  fallback?: FactoryState; // the work item's tracker state, for a run that sent no label_change
}

// The states of a run that halted before a final state and waits to go on.
const PAUSED: FactoryState[] = ["needs_approval", "needs_info", "stopped", "blocked", "waiting"];
const ACTIONS: Action[] = ["stop", "resume", "restart", "ready"];

/** The last step after one more event. A patch runs inside code review or the gate, and a code review inside the gate, so the outer step stays the last step. */
export function trackStep(last: LastStep | undefined, e: { type: string; step?: string; at: string }): LastStep | undefined {
  const nested = e.step === "patch" || (e.step === "code-review" && last?.step === "precommit-gate" && !last.ended);
  if (e.type === "step_start" && !nested) return { step: e.step ?? "", startedAt: e.at, ended: false, since: e.at };
  if (e.type === "step_end" && last && last.step === (e.step ?? "")) return { ...last, ended: true };
  if (nested && last && !last.ended) return { ...last, since: e.at, inner: e.type === "step_start" ? e.step : undefined };
  return last;
}

// A step that starts after the run's end: a person's request started a round on the change of a blocked run, and a round keeps the run's ID.
export const reopens = (e: { type: string; at: string }, endedAt: string | undefined): boolean => e.type === "step_start" && endedAt !== undefined && e.at > endedAt;

// The limit of the round that runs now: the nested step's while one runs, else the step's own.
export const stepLimit = (l: LastStep, limits: Record<string, number>): number | undefined => limits[l.inner ?? l.step];

// The one place that reads a label_change state. Rows saved before the factory dropped the prefix hold the tracker's label name, factory_<state>.
export const labelState = (to: string) => STATES.find((s) => s === to.replace(/^factory_/, ""));

export function runView({ events, requests = [], newer = false, limits = {}, now = new Date(), fallback }: RunViewInput): RunView {
  let state: FactoryState | undefined;
  let lastStep: LastStep | undefined;
  let endedAt: string | undefined;
  for (const e of events) {
    if (e.type === "label_change") state = labelState(e.data.to);
    else if (e.type === "run_end") endedAt = e.at;
    else {
      if (reopens(e, endedAt)) endedAt = undefined;
      lastStep = trackStep(lastStep, e);
    }
  }
  const ended = endedAt !== undefined;
  state ??= fallback;
  const paused = !!state && PAUSED.includes(state);
  const limit = lastStep && stepLimit(lastStep, limits);
  const stuck = !ended && !paused && !!lastStep && !lastStep.ended && limit !== undefined && now.getTime() - Date.parse(lastStep.since) > limit * 60_000;

  const cancelled = requests.some((r) => r.kind === "stop" && r.outcome === "cancelled");
  const restarted = requests.some((r) => r.kind === "restart" && r.outcome === "done");
  const pending = requests.filter((r) => !r.doneAt && r.outcome !== "cancelled").map((r) => r.kind);
  const refusal = (kind: Action): string | undefined => {
    if (requests.some((r) => r.kind === kind && !r.doneAt)) return "already requested";
    // Ready starts a new run on a blocked ticket or answers a question, both after run_end, so it skips the ended check.
    if (kind === "ready") {
      if (restarted) return "run already restarted";
      if (pending.length) return "a request is already waiting";
      if (newer) return "run is not the ticket's newest run";
      return state === "blocked" || state === "needs_info" ? undefined : "work item is not blocked or waiting for info";
    }
    if (ended) return "run already ended";
    if (restarted) return "run already restarted"; // a done restart ended this run: a new run carries on
    if (pending.length) return "a request is already waiting";
    if (kind === "stop") return state === "running" ? undefined : "run is not running";
    // The poller acts on the work item, not the run, so only the work item's newest run may be acted on.
    if (newer) return "run is not the ticket's newest run";
    // A run ended by a pipeline cancel saved nothing to resume from, but it can be restarted.
    if (cancelled) return kind === "resume" ? "the run was cancelled, use Restart" : undefined;
    return state === "stopped" ? undefined : "run is not stopped";
  };
  const refusals: RunView["refusals"] = {};
  const actions = ACTIONS.filter((k) => {
    const why = refusal(k);
    if (why) refusals[k] = why;
    return !why;
  });
  return { state, ended, paused, stuck, lastStep, cancelled, restarted, pending, actions, refusals };
}

// Older runs sent no reason. A step that ended waiting paused at the usage limit or after every network try, and the events cannot tell which.
export const PAUSED_STEP = "Waiting for the usage limit or the network. The step paused, and the factory tries again every hour. The issue's last comment says which one.";

// What a waiting run waits for, from its events: the reason of its newest label_change, or for an older run whose step paused, PAUSED_STEP.
// Undefined when the run is not waiting or its events do not tell.
export function waitingReason(events: RunEvent[]): string | undefined {
  const change = eventsOfType(events, "label_change").at(-1);
  if (!change || labelState(change.data.to) !== "waiting") return undefined;
  if (change.data.reason) return change.data.reason;
  return events.some((e) => e.type === "step_end" && e.data.outcome === "waiting" && e.at >= change.at) ? PAUSED_STEP : undefined;
}

// When the factory next tries a waiting run: the retryAt of its newest label_change, while that change set waiting.
export function waitingRetryAt(events: RunEvent[]): string | undefined {
  const change = eventsOfType(events, "label_change").at(-1);
  return change && labelState(change.data.to) === "waiting" ? change.data.retryAt : undefined;
}

// GitHub's message when a call is refused for the budget. The same words as the factory's retry.
const RATE_LIMIT = /API rate limit exceeded|secondary rate limit|rate limit already exceeded/i;

// The gate's checks passed, and the run was then marked blocked only because GitHub was over its rate limit.
// The code is on the branch. The run waits for a person, it is not blocked.
export function needsApprovalAfterGreenGate(events: readonly RunEvent[]): boolean {
  const end = eventsOfType(events, "run_end").at(-1);
  if (end?.data.outcome !== "blocked" || !RATE_LIMIT.test(end.data.reason ?? "")) return false;
  const started = events.filter((e) => e.type === "step_start" && e.step === "precommit-gate").at(-1);
  if (!started) return false;
  const checks = eventsOfType(events, "gate_check").filter((e) => e.at >= started.at && e.at <= end.at);
  return checks.length > 0 && checks.every((e) => e.data.exitCode === 0);
}
