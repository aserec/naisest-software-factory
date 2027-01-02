// The factory's outside tools, in factory words. Steps use these types and never a tool's own words.
import type { HarnessName } from "./harnesses";
import type { RunRecord } from "./record";
import type { AgentPlan, ControlState, EventType, FactoryState, RunEvent, Dispatch, UsageLimits } from "./run-events";
import type { Effort } from "./model-picks";

export type TicketRef = string; // opaque to steps; the GitLab adapter uses the iid as text
export type PersonRef = string; // a username
export type ChangeRef = string;
export type { FactoryState }; // in run-events, so the dashboard can import it without the rest of the factory
// The states of an ended run. A person can set the ready state next to one of them, or next to another state:
// a tracker reads the states in STATE_ORDER, so an active run wins over ready, and ready wins over an ended run.
export const ENDED_STATES = ["needs_info", "blocked", "done"] as const satisfies readonly FactoryState[];
export const STATE_ORDER = ["running", "waiting", "stopped", "needs_approval", "ready", ...ENDED_STATES] as const satisfies readonly FactoryState[];
// The label that names the local factory that took a ticket: factory_owner_<factory ID>.
export const OWNER_LABEL = "factory_owner_";
export const ownerOf = (labels: string[]) => labels.find((l) => l.startsWith(OWNER_LABEL))?.slice(OWNER_LABEL.length);
// Progress marks: labels next to the state. A new run removes all but watcher.
export type Mark = "watcher" | "triaged" | "risk_trivial" | "risk_low" | "risk_medium" | "risk_high" | "implemented" | "reviewed" | "checked" | "risk_checked" | "merged" | "reverted";

export interface Ticket {
  ref: TicketRef; title: string; body: string; open: boolean; state?: FactoryState; marks: Mark[];
  ended?: FactoryState; // with state ready: the state of the ended run that a person set ready again
  tags: string[]; // the non-factory labels
  assignees: PersonRef[]; url: string;
  epic?: boolean; // the ticket has sub-tickets: a person splits the work, the factory never starts it
  owner?: string; // the ID of the local factory that took the ticket (owner.ts)
  closedAt?: string; // set by listClosed
}
export interface Comment { author: PersonRef; byFactory: boolean; body: string; at: string; relayed?: true } // relayed: a person's 👍 on a Teams relay comment (relay.ts)

export type FactoryEvent =
  | { kind: "ready"; ticket: TicketRef; actor: PersonRef }
  | { kind: "merged"; ticket: TicketRef; change: ChangeRef; actor: PersonRef }
  | { kind: "command"; ticket: TicketRef; actor: PersonRef; command: "stop" | "resume" }
  | { kind: "request"; ticket: TicketRef; actor: PersonRef; change?: ChangeRef }
  | { kind: "ignored"; reason: "other-project" | "not-added" };

export interface TicketDraft { title: string; body: string; state?: FactoryState; marks: Mark[]; fingerprint: string }

export interface Tracker {
  ticket(ref: TicketRef): Promise<Ticket>;
  setState(ref: TicketRef, state: FactoryState, reason?: string, retryAt?: string): Promise<void>; // reason: what a waiting work item waits for, retryAt: when the factory tries again; only the dashboard event carries them
  clearState(ref: TicketRef): Promise<void>; // removes the state and keeps every mark
  setOwner(ref: TicketRef, owner: string): Promise<void>; // the owner label of this factory ID replaces any other
  mark(ref: TicketRef, mark: Mark): Promise<void>; // adds the mark and keeps every other one
  unmark(ref: TicketRef, mark: Mark): Promise<void>; // removes the mark and keeps every other one
  comment(ref: TicketRef, text: string): Promise<void>;
  assign(ref: TicketRef, person: PersonRef): Promise<void>;
  close(ref: TicketRef): Promise<void>;
  reopen(ref: TicketRef): Promise<void>;
  list(state: FactoryState): Promise<Ticket[]>; // open tickets, oldest first
  listClosed(count: number): Promise<Ticket[]>;
  listOpen(limit: number): Promise<Ticket[]>; // every open work item, newest first; the state is not read on a board
  trusted(actor: PersonRef): Promise<boolean>; // may command the factory; false for the factory itself
  isFactory(actor: PersonRef): Promise<boolean>;
  startedBy(ref: TicketRef): Promise<PersonRef | undefined>;
  comments(ref: TicketRef, since?: string): Promise<Comment[]>; // newest first
  parseEvent(payload: unknown): FactoryEvent;
  create(draft: TicketDraft): Promise<{ ref: TicketRef; url: string }>;
  findOpen(fingerprint: string): Promise<TicketRef | undefined>;
  createdSince(mark: Mark, since: Date): Promise<number>;
  openBlockers(ref: TicketRef): Promise<string[]>; // the open tickets marked as blocking this one; a run waits until each is closed
}

// The target clone. Only step code touches the code host; agents work here with no tokens.
export interface Repo {
  clone(ref: string): Promise<void>;
  // All changes in the clone against the base commit, new files included.
  diff(): Promise<{ text: string; numstat: string }>;
  // A .factory.yml command, inside the sandbox.
  run(cmd: string): Promise<{ ok: boolean; output: string }>;
  // Commits the clone's files on top of the base and force-pushes the branch. Returns the new sha.
  commitAndPush(branch: string, message: string): Promise<string>;
  // Merges the newest commit of the branch into the work tree and makes it the base. Returns the files left with conflict markers.
  mergeBase(branch: string): Promise<string[]>;
  readFile(path: string): string | undefined;
  // A file at the base commit the clone started from, never the work tree the agent edits. Undefined when the path is not there.
  readBase(path: string): Promise<string | undefined>;
  // A small plain file inside the clone, as bytes. Undefined, never a throw, for a missing file, a link, a path that leaves the clone, or a file over maxBytes.
  readBytes(path: string, maxBytes: number): Buffer | undefined;
}

// absent: no workflow of the repo runs on that commit, so no check will come.
export type Checks = "green" | "red" | "running" | "none" | "absent";
export interface Change { ref: ChangeRef; open: boolean; merged: boolean; mergedAt?: string; head: string; landedSha: string; url: string; title: string; body: string; target: string; behind: boolean; conflicts: boolean; closedBy?: PersonRef } // closedBy: who closed it without a merge. behind: the target branch has commits the change lacks. conflicts: the change does not merge cleanly into the target
export interface CodeHost {
  baseBranch(): Promise<string>;
  cloneAt(dir: string): Repo;
  openChange(branch: string, title: string, body: string, ticket?: TicketRef): Promise<{ ref: ChangeRef; url: string }>; // adds the AI line and, with a ticket, the closing line
  change(ref: ChangeRef): Promise<Change>;
  checks(at: { change: ChangeRef; sha: string } | { branch: string; sha: string }): Promise<Checks>;
  merge(ref: ChangeRef, sha: string, message: string): Promise<string>;
  rebase(ref: ChangeRef): Promise<{ ok: true; head: string } | { ok: false; error: string }>; // onto the base branch; returns when the rebase ends
  readFile(path: string): Promise<string | undefined>; // a file at the head of the base branch, through the host API; undefined when it does not exist
  branchDiff(sha: string): Promise<Record<string, string>>; // each file's diff of sha against the base branch, from their merge base; throws on a cut-off diff
  changeOfTicket(ticket: TicketRef): Promise<{ ref: ChangeRef; open: boolean; merged: boolean; url: string } | undefined>; // the newest change, in any state, whose branch starts with changeBranchPrefix(ticket)
  revert(sha: string): Promise<{ ref: ChangeRef; url: string }>;
  commentChange(ref: ChangeRef, text: string): Promise<void>;
  changeComments(ref: ChangeRef, since?: string): Promise<Comment[]>; // people's and the factory's comments, newest first, only those created after since; system notes left out
  changeEdits(ref: ChangeRef, since?: string): Promise<{ author: PersonRef; byFactory: boolean; field: "title" | "body"; at: string }[]>; // edits of the title and the text after since, newest first, from the newest 100; byFactory: made by the token's own user
  changeCommits(ref: ChangeRef): Promise<{ sha: string; byFactory: boolean }[]>; // byFactory: the commit's author email is FACTORY_GIT_EMAIL or the bot account's
  baseCommits(since: string): Promise<{ sha: string; title: string; message: string; at: string }[]>; // the commits on the base branch since, newest first
  recentChanges(since: string): Promise<{ ref: ChangeRef; ticket: TicketRef }[]>; // the open changes of this repo from branches factory/<ticket>-, or factory/<ticket>-- for a ref that is not a number, updated after since, newest first, at most 100, from one listing call; forks left out
  assignChange(ref: ChangeRef, person: PersonRef): Promise<void>;
  attach(name: string, data: Buffer): Promise<string>; // uploads a PNG; returns a link the change text can use in Markdown
  closeChange(ref: ChangeRef): Promise<void>; // closes without merging
}

// The factory's change branches are named factory/<ticket>-<slug> for a number, factory/<ticket>--<slug> for any other ref.
// The trailing dash keeps ticket 12 apart from ticket 123, and the double dash keeps ABC-12 apart from ABC-12-fix.
export const changeBranchPrefix = (ticket: TicketRef) => {
  if (!/^[A-Za-z0-9._-]+$/.test(ticket) || ticket.includes("--") || /^\d+-|^-|-$/.test(ticket)) throw new Error(`Ticket ref "${ticket}" cannot be part of a branch name.`);
  return /^\d+$/.test(ticket) ? `factory/${ticket}-` : `factory/${ticket}--`;
};
export const ticketOfBranch = (branch: string): TicketRef | undefined =>
  (/^factory\/(\d+)-(?!-)/.exec(branch) ?? /^factory\/([A-Za-z0-9._-]+?)--/.exec(branch))?.[1];

// The run is not one the factory started. Never worth a retry.
export class NotFactoryRunError extends Error {}

export type RunKind = "build" | "finish";
// noFinish: nothing runs a finish run that start() queues (a local run its older local-run.sh started), so no run may merge alone.
export interface RunVars { ticket?: TicketRef; change?: ChangeRef; skipApply: boolean; buildRun?: string; run?: string; job?: string; runUrl: string; payload?: unknown; noFinish?: boolean }
export interface CiRunner {
  vars: RunVars;
  secret(name: string): string | undefined; // read once, then gone
  start(run: { kind: RunKind; ticket: TicketRef; change?: ChangeRef; buildRun?: string; skipApply?: boolean }): Promise<string>; // the new run's web URL
  buildRecord(run: string): Promise<RunRecord>; // throws NotFactoryRunError on a failed provenance check
  restoreRun(run: string): Promise<void>;
}

export type Notice = "needs_info" | "needs_approval" | "blocked" | "done" | "waiting" | "watcher_ticket";
export interface Chat { notify(kind: Notice, title: string, lines: string[], url: string): Promise<void> }

export type { JevClient as Judge, JevQuestion, JevAnswer } from "./jev";

// An agent harness: the program that runs a model with tools. Steps give it a job and get a result.
export type ApiStyle = "anthropic" | "openai";
export interface Price { input: number; output: number; cacheRead?: number; cacheWrite?: number } // USD per million tokens
export interface Provider { name: string; api: ApiStyle; baseUrl?: string; keyEnv: string; onlyHarness?: HarnessName; models: Record<string, string>; images?: string[]; prices?: Record<string, Price> } // models: model id -> family; images: model ids that read images
export interface ModelChoice { provider: Provider; model: string; effort?: Effort }
export type Role = "author" | "reviewer" | "writer";
// `until` is how far a poll read (the time of its newest comment), when it read any. `heard` is told how far the agent got:
// the pump calls it when the agent has consumed a poll's news.
export interface Inbox { poll(): Promise<{ comments: string[]; stop: boolean; until?: string }>; heard?(until: string): void }
// One tool the agent used. input and result are text (JSON for input); ms is how long the tool ran.
export interface ToolCall { name: string; input: string; result: string; ms: number; ok: boolean }
export interface HarnessJob { role: Role; prompt: string; model: ModelChoice; cwd: string; tools: "code" | "none"; resume?: string; inbox?: Inbox; maxTurns: number; images?: { name: string; data: Buffer }[]; preview?: boolean; commands?: string[]; onToolCall?: (c: ToolCall) => void } // images: PNGs for the reviewer, in the order the prompt lists them; preview: the author may start the target's preview server on localhost; commands: the target's .factory.yml commands, which the author may run with any arguments; onToolCall is called as each tool finishes, while the agent runs
// `stopped` tells a `@factory stop` from a failure: the inbox found a stop line while the agent ran.
export interface HarnessResult { session: string; ok: boolean; limitHit: boolean; outOfTurns?: boolean; stopped: boolean; costUsd: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; contextTokens: number; text: string; limits?: UsageLimits } // outOfTurns: the run used all its maxTurns before it finished; contextTokens: input plus cache tokens of the last model turn
// The home folder of each harness, by name. Here and not on the adapters, so that sandbox.ts can list them without importing the
// adapters (they import sandbox.ts through agents.ts and repo.ts). The Record keeps it complete: a new harness name fails to compile
// until it has a home. Each adapter reads its own entry; harnesses.test.ts checks that they agree.
export const HARNESS_HOMES: Record<HarnessName, string> = { "claude-code": "claude-home", pi: "pi-home" };
// home: the folder name, next to the clone, that holds the harness's sessions and config. The sandbox denies reads of it.
export interface Harness { readonly apis: ApiStyle[]; readonly home: string; readonly images: boolean; run(job: HarnessJob): Promise<HarnessResult> }

// Error logs. One group is one kind of error; hourly[0] is the last hour, 24 entries.
export interface ErrorGroup { fingerprint: string; message: string; component?: string; hourly: number[]; firstSeen: string; lastSeen: string; samples: string[]; stack?: string; link: string }
export interface LogSource { errors(since: Date): Promise<ErrorGroup[]> }

// The factory's run dashboard. The factory sends events and reads the switches and requests a person set there.
export type { RunEvent, ControlState, Dispatch, SwitchName, AgentPlan, PlanState } from "./run-events";
export interface Dashboard {
  send(e: RunEvent): void; // never throws, never waits
  flush(): Promise<void>; // at most 5 s
  control(target: string, run?: string): Promise<ControlState>; // throws when the dashboard cannot be reached
  requestDone(id: string, outcome: "done" | "refused" | "cancelled"): Promise<void>;
  polling(target: string, on: boolean, failed?: { error: string; retryAt: string }): Promise<void>; // a poll tick starts (true) or ends (false), for the menu's spinner; failed: the tick threw, and the next poll comes at retryAt. Never throws
  dispatches(target: string): Promise<Dispatch[]>; // pending dispatches from outside systems, oldest first
  dispatchDone(id: string, workItem?: string): Promise<void>; // workItem: the url of the ticket it opened
  plans(): Promise<AgentPlan[]>; // approved plans no worker has claimed yet, oldest first
  planUpdate(id: string, state: "running" | "done" | "failed", result?: string): Promise<boolean>; // false when the dashboard refused the move, such as a second claim
  history(target: string, since: string, types: EventType[]): Promise<RunEvent[]>; // past events of the target at or after `since`, oldest first, at most HISTORY_LIMIT; throws when the dashboard cannot be reached or answers with an error
}
