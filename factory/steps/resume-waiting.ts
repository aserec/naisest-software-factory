// Every hour: resume runs that stopped at the agent's usage limit (state waiting). It starts a build run
// with the run that hit the limit. That build's event step loads the record, checks it and resumes.
import { makeContext } from "../compose";
import { conversation } from "../conversation";
import type { TicketRef } from "../seams";
import { isMain, switchOn, type StepContext } from "./context";
import { activeRuns, applyOutcome, block, maxRuns } from "./run";

// `skip`: tickets whose run is alive or that this poll started already.
export async function resumeWaiting(ctx: StepContext, skip: TicketRef[] = []): Promise<TicketRef[]> {
  if (!(await switchOn(ctx, "retry"))) return [];
  // Only the runs at work (activeRuns), the ones this tick started already (skip) and the ones it resumes here count against the limit.
  const waiting = await ctx.tracker.list("waiting");
  let working = await activeRuns(ctx, skip);
  const started: TicketRef[] = [];
  for (const { ref } of waiting) {
    if (working >= maxRuns(ctx)) break;
    if (skip.includes(ref)) continue;
    const note = await conversation(ctx).newest(ref, "waiting");
    if (note?.kind === "networkWait") continue; // its job tries the step again itself
    const run = note?.run;
    if (!run) {
      await applyOutcome({ ...ctx, ci: { ...ctx.ci, vars: { ...ctx.ci.vars, ticket: ref } } }, block("The factory could not resume this run: it found no waiting-run comment from the factory. Add factory_ready to start again."));
      continue;
    }
    await ctx.ci.start({ kind: "build", ticket: ref, buildRun: run });
    started.push(ref);
    working++;
  }
  return started;
}

export async function main() {
  if (process.env.FACTORY_SCHEDULE !== "retry") throw new Error("FACTORY_SCHEDULE must be retry");
  console.log(`Resumed tickets: ${(await resumeWaiting(await makeContext(process.env))).join(", ") || "none"}`);
}
if (isMain(import.meta.url)) await main();
