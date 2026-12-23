// Fallback for a webhook that did not fire: a schedule every minute starts build runs for
// tickets in the ready state. It sets no state. The build's event step re-checks the live state and
// claims the run, as it does for a webhook.
import { errText } from "../errors";
import { makeContext } from "../compose";
import type { TicketRef } from "../seams";
import { isMain, takeSnapshot, controls, type StepContext } from "./context";
import { pollRequests, replyOnChanges } from "./requests";
import { ACTIVE_STATES, activeRuns, limitResetAt, maxRuns, mayStart, readyActor } from "./run";
import { dropClosedRuns, endClosedRuns, finishCancelledStops, finishMerged, handleReadyRequests, handleRequests, restartDeadRuns, resumeRelayed, resumeSwitchedOff } from "./poller";
import type { CiRunner } from "../seams";
import { resumeWaiting } from "./resume-waiting";

const startable = async (ctx: StepContext) => (await ctx.tracker.list("ready")).filter((t) => !t.epic); // decideStart refuses an epic too
// A plan window (5-hour or 7-day) is used up and has not reset yet.
const limitSpent = (c: Awaited<ReturnType<typeof controls>>) => limitResetAt(c.limits) !== undefined;

// `skip`: tickets this poll started already (handleRequests).
export async function pollReady(ctx: StepContext, skip: TicketRef[] = []): Promise<TicketRef[]> {
  const c = await controls(ctx);
  if (!c.switchOn("new_runs")) return [];
  // The agents share one plan token: a run started with its 5-hour window used up only waits for the reset.
  const five = c.limits?.fiveHour;
  if (five && five.used >= 1 && Date.parse(five.resetsAt) > Date.now()) {
    const waiting = (await startable(ctx)).length;
    if (waiting) console.error(`${waiting} ready ticket(s) wait: the 5-hour usage limit is used up until ${five.resetsAt}`);
    return [];
  }
  const active = await activeRuns(ctx, skip); // skip: the runs this tick started or resumed already
  const limit = maxRuns(ctx);
  const free = limit - active;
  if (free <= 0) {
    // stderr, so local-factory.sh's list stays clean; a stall must not look like a hang in its log.
    const waiting = (await startable(ctx)).length;
    if (waiting) console.error(`${waiting} ready ticket(s) wait: ${active} runs are at work (running or stopped), the limit is ${limit}`);
    return [];
  }
  // A pending restart owns its ticket: handleRequests starts it, also after a failed start.
  const restarting = (await controls(ctx)).requests.filter((r) => r.kind === "restart" && !r.outcome).map((r) => r.ticket);
  const start: TicketRef[] = [];
  for (const t of await startable(ctx)) {
    if (start.length >= free) break;
    if ((t.state && ACTIVE_STATES.includes(t.state)) || skip.includes(t.ref) || restarting.includes(t.ref)) continue;
    // One failed ticket must not stop the poller: it is logged and tried again next minute.
    try {
      // The event step would refuse an untrusted person's start. Skip it here, or it takes a free slot every minute.
      const { actor } = await readyActor(ctx, t.ref, (await ctx.tracker.startedBy(t.ref)) ?? "");
      if (!(await mayStart(ctx, actor, t))) { console.error(`Ticket ${t.ref} waits: ${actor ? `${actor} may not start runs` : "no one set it ready on the board's Factory: Ready column"}`); continue; }
      const blockers = await ctx.tracker.openBlockers(t.ref);
      if (blockers.length) { console.error(`Ticket ${t.ref} waits: blocked by ${blockers.join(", ")}, still open`); continue; }
      await ctx.ci.start({ kind: "build", ticket: t.ref });
      start.push(t.ref);
    } catch (e) {
      console.log(`Start of ticket ${t.ref} failed: ${errText(e)}`);
    }
  }
  return start;
}

// Tests pass their own context.
export async function main(ctx?: StepContext) {
  if (process.env.FACTORY_SCHEDULE !== "poll") throw new Error("FACTORY_SCHEDULE must be poll");
  ctx = { ...(ctx ?? (await makeContext(process.env))) };
  if (!process.argv.includes("--list")) return tick(ctx);
  // --seen: local-factory.sh skips the poll while a listed entry waits for a slot. The control read alone is the
  // dashboard's heartbeat, so the factory does not show as down. A dashboard it cannot reach fails the call.
  if (process.argv.includes("--seen")) return void (await ctx.dashboard.control(ctx.target.name, ctx.record.runId));
  // --alive=a,b: the tickets local-factory.sh runs right now. Their running state is a live run, not a dead one.
  const alive = process.argv.find((a) => a.startsWith("--alive="))?.slice("--alive=".length).split(",").filter(Boolean) ?? [];
  // local-factory.sh: the same tick, but the runs it starts print as a list the script runs on this machine, and the log goes to stderr.
  // A build prints as ticket[:build run[:change]]: a round (requests or conflicts) or a resume restores that build run.
  // A finish run prints as finish:ticket:build run:change:skip apply (1 or empty), such as the one after a person's merge.
  const list: string[] = [];
  // --finish: the loop runs finish runs. An older loop would read the line as a ticket, so without it they are refused.
  const finish = process.argv.includes("--finish");
  const start: CiRunner["start"] = async (r) => {
    if (r.kind === "finish" && finish) list.push(["finish", r.ticket, r.buildRun ?? "", r.change ?? "", r.skipApply ? "1" : ""].join(":"));
    else if (r.kind === "build") list.push([r.ticket, r.buildRun, r.change].filter(Boolean).join(":"));
    else throw new Error(`local-factory.sh runs build and finish runs only, so it cannot start this ${r.kind} run`);
    return "";
  };
  const log = console.log;
  console.log = console.error;
  try {
    await tick({ ...ctx, ci: { ...ctx.ci, start } }, true, alive);
  } finally {
    console.log = log;
  }
  console.log(list.join(" "));
}

const POLL_EVERY_MS = 60_000;

// One poll: the work of the minute, in this order.
async function tick(ctx: StepContext, idle = false, alive: TicketRef[] = []) {
  takeSnapshot(ctx); // one read of the dashboard for the whole tick
  await ctx.dashboard.polling(ctx.target.name, true);
  let failed: { error: string; retryAt: string } | undefined;
  try {
    // Cancelled stops first, so a restart never meets the running state of a cancelled run.
    console.log(`Stopped tickets whose pipeline the dashboard cancelled: ${(await finishCancelledStops(ctx, idle, alive)).join(", ") || "none"}`);
    // After the stops: a dead run a person asked to stop stays stopped. Only local-factory.sh is idle: no run but `alive` is in progress.
    const revived = idle ? await restartDeadRuns(ctx, alive) : [];
    if (idle) console.log(`Started again the tickets whose local run died: ${revived.join(", ") || "none"}`);
    console.log(`Ended runs whose work item or change a person closed: ${(await endClosedRuns(ctx)).join(", ") || "none"}`);
    // Before finishMerged: no finish run this tick starts can miss its build run.
    if (idle) console.log(`Deleted the saved runs of closed tickets: ${(await dropClosedRuns(ctx, alive)).join(", ") || "none"}`);
    console.log(`Started finish runs for changes a person merged: ${(await finishMerged(ctx)).join(", ") || "none"}`);
    console.log(`Set ready the tickets the dashboard asked for: ${(await handleReadyRequests(ctx)).join(", ") || "none"}`);
    const asked = await handleRequests(ctx);
    const handled = [...revived, ...asked, ...alive]; // started already: no later poller starts them again
    takeSnapshot(ctx); // handleRequests answered requests: pollReady must see the new outcomes, as before
    console.log(`Started runs the dashboard asked for: ${asked.join(", ") || "none"}`);
    const answered = await pollRequests(ctx, handled);
    console.log(`Started request rounds or set ready for tickets: ${answered.join(", ") || "none"}`);
    try {
      console.log(`Replied to requests on changes of tickets: ${(await replyOnChanges(ctx, [...handled, ...answered])).join(", ") || "none"}`);
    } catch (e) {
      console.log(`Replies on changes failed: ${errText(e)}`);
    }
    // local-factory.sh runs no hourly retry: its poll resumes runs paused at the usage limit, once no plan window is used up.
    // Before pollReady, so a paused run gets its slot back before a new run takes it.
    if (idle) {
      const resumed = limitSpent(await controls(ctx)) ? [] : await resumeWaiting(ctx, handled);
      handled.push(...resumed);
      console.log(`Resumed runs that waited for the usage limit: ${resumed.join(", ") || "none"}`);
    }
    console.log(`Started build runs for tickets: ${(await pollReady(ctx, handled)).join(", ") || "none"}`);
    const switched = await resumeSwitchedOff(ctx, handled);
    console.log(`Resumed runs a switch stopped: ${switched.join(", ") || "none"}`);
    console.log(`Resumed runs on a confirmed Teams resume: ${(await resumeRelayed(ctx, [...handled, ...switched])).join(", ") || "none"}`);
  } catch (e) {
    // The dashboard shows the error and counts down to the next poll: local-factory.sh and the CI schedule poll each target every minute.
    failed = { error: errText(e), retryAt: new Date(Date.now() + POLL_EVERY_MS).toISOString() };
    throw e;
  } finally {
    await ctx.dashboard.polling(ctx.target.name, false, failed);
    await ctx.dashboard.flush(); // send() only queues: the restart's run_end must go out before the process ends
  }
}
if (isMain(import.meta.url)) await main();
