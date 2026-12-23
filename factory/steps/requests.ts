// A `@factory` request from a trusted person starts a round on a ticket that waits for a person, or gets a reply.
import { errText } from "../errors";
import { conversation, later, md, refusal, stateReply } from "../conversation";
import { emit } from "../emit";
import type { Change, ChangeRef, FactoryState, Ticket, TicketRef } from "../seams";
import { ENDED, facts, passes, save, type StepContext, type StepOutcome } from "./context";
import { buildRunOf } from "./change-text";
import { ACTIVE_STATES, block, continueAt } from "./run";
import { withRequests } from "./triage";
import { buildTriageState } from "../triage";

// The open change of a ticket whose change has conflicts with the base branch, when no conflict round has run since the base branch last moved.
// ponytail: reads the change every poll for every waiting ticket (two GitHub calls each). Fine for a few waiting tickets.
export async function conflictsDue(ctx: StepContext, ref: TicketRef): Promise<Change | undefined> {
  const found = await ctx.codeHost.changeOfTicket(ref);
  if (!found?.open) return undefined;
  const change = await ctx.codeHost.change(found.ref);
  if (!change.conflicts) return undefined;
  const last = await conversation(ctx).newest(ref, "conflictRound");
  if (last?.kind === "conflictRound" && (await ctx.codeHost.baseCommits(last.at)).length === 0) return undefined;
  return change;
}

// needs_approval: start a round, for requests or else for conflicts with the base branch. blocked, with a change the factory had decided on: that
// change waits for a person again, so the next poll starts a round on it. Any other blocked, and needs_info: ready again, as if the newest author added
// factory_ready. The new run starts at triage, which reads the requests and the answer.
// running: nothing, the inbox has it. ready: nothing, triage reads it. Any other state: one reply on the work item.
export async function answerRequests(ctx: StepContext, t: Ticket): Promise<"started" | "replied" | "none"> {
  if (t.state === "running" || t.state === "ready") return "none";
  const conv = conversation(ctx);
  const { requests, change } = await conv.requests(t.ref, t.state !== "needs_approval");
  if (requests.length === 0) {
    const conflicted = t.state === "needs_approval" ? await conflictsDue(ctx, t.ref) : undefined;
    if (!conflicted) return "none";
    const buildRun = buildRunOf(conflicted.body);
    if (!buildRun) throw new Error(`Ticket ${t.ref} waits for a person, but its change has no build run`);
    await ctx.ci.start({ kind: "build", ticket: t.ref, buildRun, change: conflicted.ref });
    return "started";
  }
  if (t.state === "needs_approval") {
    const buildRun = change && buildRunOf((await ctx.codeHost.change(change.ref)).body);
    if (!buildRun) throw new Error(`Ticket ${t.ref} waits for a person, but its change has no build run`);
    // ponytail: a slow queue can start the same round twice; requestRound stops the second quietly.
    // The change marks this build as a round build: event.ts sends it to requestRound, never to resume.
    await ctx.ci.start({ kind: "build", ticket: t.ref, buildRun, change: change.ref });
    return "started";
  }
  // As in restartDeadRuns: with no triaged mark the run that blocked was a new run, which was to build the change again.
  const left = t.state === "blocked" && t.marks.includes("triaged") ? await conv.deadRun(t.ref) : undefined;
  if (left?.decided) {
    // The requests of a round that blocked in its event step are still unread. Only one written after the block is a person's word to go on:
    // without this check the same round would block again every minute.
    const blockedAt = (await conv.newest(t.ref, "blocked"))?.at;
    if (later(blockedAt, requests.at(-1)!.at) === blockedAt) return "none";
    await waitAgain(ctx, t.ref, left.cursor); // the round checks every request for injection before an agent reads one
    return "started";
  }
  if (t.state === "blocked" || t.state === "needs_info") {
    // The poller starts the ready ticket; readyActor takes the factory's ready as this person's.
    const last = requests.at(-1)!;
    // Like a round: one flagged request refuses all, with the cursor line so the next poll does not ask the judge again.
    // A judge that fails throws: pollRequests logs it and the next poll tries again.
    for (const r of requests) {
      if (await conv.isInjection(r)) {
        await conv.write(t.ref, refusal(requests.map((x) => x.author), last.at));
        return "replied";
      }
    }
    const answered = t.state === "needs_info";
    const text = answered ? `The factory read the answer of @${last.author} and takes the work item up again at triage.` : `The factory starts again for the request of @${last.author}.`;
    // State first: a failed state change leaves the cursor before this request, so the next poll tries again.
    await ctx.tracker.setState(t.ref, "ready");
    await conv.write(t.ref, { kind: "readyFor", text: md("▶️", answered ? "Answer read" : "Starting again", text), person: last.author, cursor: last.at });
    return "started";
  }
  const authors = [...new Set(requests.map((r) => r.author))];
  await conv.write(t.ref, { kind: "cursor", text: md("💬", "Request not taken up", ...authors.map((a) => stateReply(a, t.state))), at: requests.at(-1)!.at });
  return "replied";
}

// At most one round per tick, for the oldest ticket that waits for a person; then replies for stopped and waiting tickets.
// `skip`: tickets this poll started already.
export async function pollRequests(ctx: StepContext, skip: TicketRef[] = []): Promise<TicketRef[]> {
  const started: TicketRef[] = [];
  for (const state of ["needs_approval", "stopped", "waiting", "blocked", "needs_info"] as FactoryState[]) {
    for (const t of await ctx.tracker.list(state)) {
      if (skip.includes(t.ref) || (state === "needs_approval" && started.length > 0)) continue;
      // One failed ticket must not stop the poller: it is logged and tried again next minute.
      // stderr, so the --list poll's stdout stays the list local-factory.sh runs.
      try {
        if ((await answerRequests(ctx, t)) === "started") started.push(t.ref);
      } catch (e) {
        console.error(`Request of ticket ${t.ref} failed: ${errText(e)}`);
      }
    }
  }
  return started;
}

// A round or a finish run died or blocked on a change that waited for a person. The change waits again as it was, and the next poll starts a round for
// what that run left undone. The note first: with the state first, a failed note would leave the requests read.
export async function waitAgain(ctx: StepContext, ref: TicketRef, cursor: string): Promise<void> {
  await conversation(ctx).write(ref, { kind: "roundLost", cursor });
  await ctx.tracker.setState(ref, "needs_approval");
}

// Starting a round means a `@factory` request on a change that waits for a person; the event step runs this for the poller's build.
// ponytail: the poller starts the same round build every minute until this step sets factory_running or writes a cursor line, and
// the event job runs one at a time per target: the second build finds no needs_approval and stops quietly. Add a start marker if that is too noisy.
// A round that loses the network here ends with no block and no wait: its ticket still waits for a person, so the next poll starts the same round again.
export async function requestRound(ctx: StepContext, ref: TicketRef, buildRun: string, changeRef: ChangeRef): Promise<StepOutcome> {
  const loaded = ctx.record;
  try {
    return await startRound(ctx, ref, buildRun, changeRef);
  } catch (e) {
    if (!passes(e)) throw e;
    console.log(`The round of ticket ${ref} lost the network, and the next poll starts it again: ${errText(e)}`);
    // Once the record has the round, the ticket may say running. With the network still down this fails too: then restartDeadRuns finds the ticket.
    if (ctx.record !== loaded) await conversation(ctx).deadRun(ref).then((d) => waitAgain(ctx, ref, d.cursor)).catch((err) => console.log(`Ticket ${ref} could not go back to waiting: ${errText(err)}`));
    save(ctx, "event", { start: false, reason: "network", ticket: ref, error: errText(e, 500) });
    return ENDED;
  }
}

async function startRound(ctx: StepContext, ref: TicketRef, buildRun: string, changeRef: ChangeRef): Promise<StepOutcome> {
  const noStart = (reason: string, error?: string) => (save(ctx, "event", { start: false, reason, ticket: ref, ...(error ? { error } : {}) }), ENDED);
  const t = await ctx.tracker.ticket(ref);
  if (t.state !== "needs_approval") return noStart("not-waiting");
  // A late duplicate: a round already ran and its change names a newer build run.
  const current = await ctx.codeHost.change(changeRef);
  if (buildRunOf(current.body) !== buildRun) return noStart("stale-build");
  // The badge before the guards below: a conflicted change shows it also when no round starts or a request round runs.
  if (current.conflicts) emit(ctx, "change_state", { conflicts: true });
  // An empty record: the build run was never saved (local runs before local-run.sh saved them), so there is nothing to continue.
  const saved = ctx.record.workItem !== "";
  const why = saved && facts(ctx).cannotContinue(`${ctx.target.projectPath}#${ref}`, buildRun);
  if (why) return block(`The factory could not start a round: ${why}. Add factory_ready to start again.`);
  // Requests wait for a change that is open. A noStart stop writes nothing: there is nothing to answer.
  const conv = conversation(ctx);
  // A conflict round's cursor: no request was unread up to here. A request written during the reads below stays new.
  const readAt = new Date().toISOString();
  const { requests, change } = await conv.requests(ref);
  // No request: a conflict round, when the change has conflicts no round has tried since the base branch moved.
  const conflicts = !!change && requests.length === 0 && !!(await conflictsDue(ctx, ref));
  if (!change || (requests.length === 0 && !conflicts)) return noStart("no-request");
  const newest = conflicts ? readAt : requests.at(-1)!.at;
  const authors = [...new Set(requests.map((r) => r.author))].map((a) => `@${a}`).join(" ");
  // The change stays open and waiting, so a person can still merge it. The cursor line, or for conflicts the conflict note, stops the poller from asking again.
  if (!saved || change.ref !== facts(ctx).change) {
    const why = saved ? `The open change ${change.ref} is not the change of pipeline ${buildRun}.` : `It has no saved copy of pipeline ${buildRun}.`;
    const text = md("⚠️", "Round not started", `${conflicts ? "" : `${authors} `}The factory could not start a round. ${why} The change still waits for a person.`);
    await conv.write(ref, conflicts ? { kind: "conflictRound", text } : { kind: "cursor", text, at: newest });
    return noStart(saved ? "change-mismatch" : "no-saved-run");
  }
  // From here the ticket gets a refusal with a cursor line or starts running, so the poller does not start the same round again.
  // A judge that fails refuses nothing and writes no cursor: the next poll tries again.
  // The ticket as it is now: a person may have edited it while the change waited, for example to record a decision the requests ask for.
  // The round's agents read this text, not the copy from the first run's triage. An edited text is checked like a request.
  const fresh = buildTriageState(t.title, withRequests(t, [...(await conv.itemRequests(ref)), ...(ctx.record.changeRequests ?? [])]), t.tags);
  const edited = !ctx.record.ticket || ctx.record.ticket.title !== fresh.title || ctx.record.ticket.description !== fresh.description;
  try {
    const checks = edited ? [...requests, { author: "the ticket's text", body: `${fresh.title}\n\n${fresh.description}` }] : requests;
    for (const r of checks) {
      // One request, or an edited ticket, that looks like an injection refuses the whole round.
      if (await conv.isInjection(r)) {
        await conv.write(ref, refusal(requests.map((r) => r.author), newest, " The change still waits for a person."));
        return noStart("injection");
      }
    }
  } catch (e) {
    console.log(`Judge failed for the requests of ticket ${ref}: ${errText(e)}`);
    return noStart("judge-error", errText(e, 500));
  }
  await ctx.ci.restoreRun(buildRun);
  const base = conflicts ? await ctx.codeHost.baseBranch() : "";
  for (const m of ["implemented", "reviewed", "checked", "risk_checked"] as const) if (t.marks.includes(m)) await ctx.tracker.unmark(ref, m);
  const rounds = [...(ctx.record.requestRounds ?? []), { cursor: newest, requests, ...(conflicts && { conflicts: true as const, ...(edited && { edited: true as const }) }), costAtStart: ctx.record.costUsd, tokensAtStart: ctx.record.tokens ?? { input: 0, output: 0 } }];
  ctx.record = { ...ctx.record, ticket: { title: fresh.title, description: fresh.description }, rounds: { review: 0, gate: 0 }, requestRounds: rounds };
  const next = await continueAt(ctx, ref, "needs_approval", "prepare-patch", { fromPipeline: buildRun, sessionId: facts(ctx).session, round: rounds.length });
  // The note last: it marks the requests and the conflicts as taken up. A start that fails before it leaves them unread for the next round.
  await conv.write(ref, conflicts
    ? { kind: "conflictRound", text: md("🔀", "Conflict round", `The change has conflicts with \`${base}\`. The factory merges \`${base}\` into it and resolves them in a new round.`) }
    : { kind: "cursor", text: md("🔁", "New round", `The factory started another round for the requests of ${authors}.`), at: newest });
  return next;
}

export const REPLY_WINDOW_MS = 10 * 60_000;

// One reply on the change of a work item in a state that has no other path (pollRequests answers the states it lists, the inbox running).
// ponytail: one listing call and at most 100 changes a minute; a request older than 10 minutes when the poller was down gets no reply. Widen REPLY_WINDOW_MS or page further if that bites.
// `skip`: tickets this poll started or answered, and the runs at work.
export async function replyOnChanges(ctx: StepContext, skip: TicketRef[] = []): Promise<TicketRef[]> {
  const since = new Date(Date.now() - REPLY_WINDOW_MS).toISOString();
  const conv = conversation(ctx);
  const replied: TicketRef[] = [];
  for (const { ref, ticket } of await ctx.codeHost.recentChanges(since)) {
    if (skip.includes(ticket)) continue;
    try {
      const requests = await conv.unanswered(ref, ticket, since);
      if (requests.length === 0) continue;
      const t = await ctx.tracker.ticket(ticket);
      if (t.state && [...ACTIVE_STATES, "ready", "blocked", "needs_info"].includes(t.state)) continue;
      const newest = requests.reduce<string | undefined>((a, x) => later(a, x.at), undefined)!;
      const authors = [...new Set(requests.map((x) => x.author))];
      await conv.writeOnChange(ref, { kind: "cursor", text: md("💬", "Request not taken up", ...authors.map((a) => stateReply(a, t.state))), at: newest });
      replied.push(ticket);
    } catch (e) {
      console.log(`Reply on change ${ref} failed: ${errText(e)}`);
    }
  }
  return replied;
}
