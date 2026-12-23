import { md } from "../conversation";
import { formatResult, need } from "../record";
import { NEXT, facts, isMain, notify, runStep, save, ticketRef, type StepContext, type StepOutcome } from "./context";
import { endRun } from "./run";

export async function run(ctx: StepContext): Promise<StepOutcome> {
  const ref = ticketRef(ctx);
  const f = facts(ctx);
  const changeUrl = f.changeUrl ?? (await ctx.codeHost.change(need(ctx.ci.vars.change, "change"))).url;
  // No event step: apply went on without the record of a run, whose cost and rounds would all show as zero.
  const text = f.eventAt ? formatResult(ctx.record, changeUrl, ctx.ci.vars.runUrl, new Date()) : `Merge request: ${changeUrl}\nMerged by: a person\nRun details: none, the factory has no saved record of the run`;
  save(ctx, "result-saved", {});
  // Each "Label: value" line becomes a list item. A JSON value goes in a closed block below the list.
  // The author's summary is free text, so a value that starts with "{" may not be JSON: it stays a list item.
  const parse = (v: string): unknown => { try { return JSON.parse(v); } catch { return undefined; } };
  const rows = text.split("\n").map((l) => /^([^:]+): (.*)$/.exec(l) ?? [l, l, ""]).map(([, k, v]) => ({ k, v, parsed: v.startsWith("{") ? parse(v) : undefined }));
  const items = rows.filter((r) => r.parsed === undefined).map((r) => `- **${r.k}:** ${r.v}`);
  const json = rows.filter((r) => r.parsed !== undefined).map((r) => `<details><summary>${r.k}</summary>\n\n\`\`\`json\n${JSON.stringify(r.parsed, null, 2)}\n\`\`\`\n\n</details>`);
  await ctx.tracker.comment(ref, md("✅", "Done", items.join("\n"), ...json));
  await ctx.tracker.close(ref);
  await ctx.tracker.setState(ref, "done");
  endRun(ctx, "done");
  await notify(ctx, "done", text.split("\n"), changeUrl);
  return NEXT;
}

export const main = () => runStep("result-saved", run);
if (isMain(import.meta.url)) await main();
