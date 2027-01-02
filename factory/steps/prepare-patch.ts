import { wrapRequest } from "../agents";
import { emit } from "../emit";
import { errText } from "../errors";
import { parseFactoryFile } from "../config";
import { withPort } from "../factory-file";
import { runFacts } from "../record";
import { localPath, localSection } from "../local-instructions";
import { writeShooter } from "../proof";
import { maskSecrets } from "../rules";
import type { FactoryCommands } from "../types";
import { NEXT, agent, agentCommands, controls, rootLine, switchOn, CONTINUE, facts, install, isMain, modelRow, prompt, runPort, runStep, save, ticketRef, ticketText, type StepContext, type StepOutcome } from "./context";
import { block, stopReason, stopped, waiting } from "./run";
import { MAX_UNCHANGED } from "../loops";

export const previewLine = (c: FactoryCommands) =>
  c.preview
    ? `Preview: start the app with \`${c.preview}\`. It serves ${c.previewUrl}. ${c.login ? `Login: this repo logs seeded users in with \`${c.login}\`. Read it to learn the user names.` : "Login: this repo has no login command."}`
    : "Preview: this repo has no preview command. Take no screenshots; prove the change with tests only.";

// The task of a round whose merge has conflicts: the fixed request, the files the merge left with markers, and what the base branch did since the run began.
async function conflictsText(ctx: StepContext, base: string, files: string[]): Promise<string> {
  // The commits only help the agent: a failed read is logged and the round goes on without them.
  const commits = await ctx.codeHost.baseCommits(ctx.record.startedAt).catch((e) => (console.log(`Reading the commits of ${base} failed: ${errText(e)}`), []));
  return [
    prompt("conflicts").replaceAll("{base}", base).trimEnd(),
    files.length ? `Files with conflict markers:\n${files.map((f) => `- \`${f}\``).join("\n")}` : `No file has conflict markers, but the code host still saw conflicts. Check that your change still works on the new \`${base}\`.`,
    commits.length ? `Commits of \`${base}\` since your run began, newest first:\n${commits.slice(0, 20).map((c) => `- ${c.title}`).join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
}

// A round with conflicts takes resolve and resolveTest from the base branch as it is now: a change opened before the target had them
// gets them too, and a change cannot write its own. What they run is the merged code, with the change that an earlier round reviewed.
async function resolveCommands(ctx: StepContext): Promise<Pick<FactoryCommands, "resolve" | "resolveTest">> {
  const file = (await controls(ctx)).settings?.factoryFile ?? (await ctx.repo.readBase(".factory.yml"));
  let c: FactoryCommands | undefined;
  try {
    c = file ? parseFactoryFile(file) : undefined;
  } catch (e) {
    console.log(`The commands of the base branch are not valid, so this round has no resolve command: ${errText(e)}`);
  }
  return { resolve: c?.resolve, resolveTest: c?.resolveTest };
}

// The files that hold git's conflict markers. A file too big to read here counts as one without them.
const marked = (ctx: StepContext, files: string[]) => files.filter((f) => /^(<{7}|>{7}) /m.test(ctx.repo.readBytes(f, 5_000_000)?.toString("utf8") ?? ""));

// Runs the target's resolve command on the merged files. left: the files that still need the author. A file is resolved when the merge left
// markers in it and it has none now, so a conflict with no markers, such as a file one side deleted, is always left.
async function runResolve(ctx: StepContext, files: string[], command: string) {
  const had = marked(ctx, files);
  const r = await ctx.repo.run(command);
  const left = files.filter((f) => !had.includes(f) || marked(ctx, [f]).length > 0);
  // A command that failed resolved nothing. One that only renamed the file did not either: its markers are still in the diff.
  const nothing = !r.ok || (!left.length && /^\+(<{7}|>{7}) /m.test((await ctx.repo.diff()).text));
  return { ...r, left: nothing ? files : left };
}

// What a command the factory ran on the merged files said, for the author.
const said = (command: string, r: { ok: boolean; output: string }) =>
  `The factory ran \`${command}\` on the merged files${r.ok ? ". Keep what it changed" : ", and it failed. Fix what it says, then run it again"}. Its output:\n\n${r.output.slice(-3000)}`;

export async function run(ctx: StepContext): Promise<StepOutcome> {
  if (!(await switchOn(ctx, "prepare_patch"))) return stopped("prepare-patch", { reason: "switch off prepare_patch" });
  const base = await ctx.codeHost.baseBranch();
  await ctx.repo.clone(base);
  // A resumed run continues the session that hit the limit, in the clone restored from that pipeline.
  // A round start resumes the author's saved session with the round's requests instead.
  const resumeSessionId = facts(ctx).resumeSession("prepare-patch");
  const round = facts(ctx).roundStart ? facts(ctx).openRound : undefined;
  const requests = round && !round.conflicts ? round.requests.map((q) => wrapRequest(q.author, q.body)).join("\n\n") : undefined;
  // Every round merges the base branch into the restored clone before install: the author sees the current code, and install the merged lockfile.
  // Saved in the round: when a network error runs this step again, the second merge finds no conflicts but the markers are still there.
  // Only the first try may end with no author. The clone of a later one, run by a network error or by hand, may hold work that nobody reviewed.
  const first = !round?.conflictedFiles;
  if (round) round.conflictedFiles = [...new Set([...(round.conflictedFiles ?? []), ...(await ctx.repo.mergeBase(base))])];
  const conflicted = round && (round.conflicts || round.conflictedFiles?.length) ? round : undefined;
  // Read the commands before the agent runs, so the agent cannot change what the gate runs.
  // A resumed clone or a round's restored clone holds the agent's edits, so it uses the saved commands.
  // raw keeps {port} for the record; commands has this run's port.
  let raw: FactoryCommands | undefined;
  if (resumeSessionId || facts(ctx).roundStart) {
    raw = runFacts(ctx.record).commands;
    if (!raw) return block("The factory could not resume this run: the record has no saved .factory.yml commands.");
    if (conflicted) raw = { ...raw, ...(await resolveCommands(ctx)) };
  } else {
    // The Settings page's commands; a target with none there still reads .factory.yml from the repo.
    const factoryFile = (await controls(ctx)).settings?.factoryFile ?? ctx.repo.readFile(".factory.yml");
    if (!factoryFile) return block("The target has no .factory.yml commands. Set them on the dashboard's Settings page.");
    raw = parseFactoryFile(factoryFile);
  }
  const commands = withPort(raw, runPort());
  let conflicts: string | undefined;
  if (conflicted) {
    const notes: string[] = [];
    const files = conflicted.conflictedFiles ?? [];
    let left = files;
    const r = await ctx.repo.run(commands.install);
    // Markers in a manifest or the lockfile make install fail. The author resolves them first; the gate installs again and blocks if they still fail.
    if (!r.ok) notes.push(`The install command failed on the merged files, so the dependencies may be missing. Resolve the conflicts in the package manifests and the lockfile first, and keep the entries of both sides. You cannot run install; the gate runs it again.\n\n${r.output.slice(-1500)}`);
    else if (files.length && commands.resolve && commands.resolveTest) {
      const resolve = await runResolve(ctx, files, commands.resolve);
      left = resolve.left;
      notes.push(said(commands.resolve, resolve));
      // What a person asked for or wrote in the ticket needs an agent to read it.
      const alone = first && !left.length && !requests && !conflicted.edited;
      const test = alone ? await ctx.repo.run(commands.resolveTest) : undefined;
      if (test?.ok) {
        await ctx.tracker.mark(ticketRef(ctx), "implemented");
        // In place of the gate's checks. A failed one is not sent: nobody runs it again, so the run page would keep it red.
        emit(ctx, "gate_check", { command: commands.resolveTest, exitCode: 0, outputTail: test.output });
        // Last, when nothing can fail any more: a second try of this step needs the author.
        Object.assign(conflicted, { resolved: true, answer: `\`\`\`\n${maskSecrets(resolve.output).trim().slice(-1500)}\n\`\`\`` });
        save(ctx, "prepare-patch", { sessionId: facts(ctx).session, commands: raw });
        return NEXT;
      }
      if (test) notes.push(said(commands.resolveTest, test));
    }
    if (left.length || !requests) conflicts = [await conflictsText(ctx, base, left), ...notes].join("\n\n");
  } else {
    const stop = await install(ctx, commands);
    if (stop) return stop;
  }
  // What the author does needs a review, also when a person runs this step again on a round that resolve resolved.
  // Written before the author starts: if this process dies, the next one knows that it is not the first try.
  const open = facts(ctx).openRound;
  if (open) {
    delete open.resolved;
    ctx.keep?.();
  }
  writeShooter(ctx.dir, commands);
  // em-nucleo 159 ran out at 250 turns at xhigh effort. At max effort, 517 and 160 ran out at 400 turns.
  const job = { tools: "code", maxTurns: 500, cwd: ctx.dir, commands: agentCommands(commands), ...(commands.preview && { preview: true }) } as const;
  const author = modelRow(ctx).author;
  // A new session has no memory: it gets the repo's instructions and the ticket, then the requests if this is a round.
  const fresh = async () => `${prompt("prepare")}${localSection(await ctx.repo.readBase(localPath("author")))}\n\n${rootLine(ctx.dir)}\n\n${previewLine(commands)}\n\n${await ticketText(ctx)}${requests ? `\n\n${requests}` : ""}${conflicts ? `\n\n${conflicts}` : ""}`;
  // A resumed session already has the repo's instructions, and a round's session already has the ticket.
  const text = !resumeSessionId ? await fresh() : ([requests && `${prompt("request")}\n${requests}`, conflicts].filter(Boolean).join("\n\n") || CONTINUE);
  let r = await agent(ctx, "author", author, { ...job, prompt: text, resume: resumeSessionId });
  // The saved session cannot be loaded: do the round in a new session. One that ran out of turns was loaded.
  if ((requests || conflicts) && resumeSessionId && !r.ok && !r.stopped && !r.limitHit && !r.outOfTurns) r = await agent(ctx, "author", author, { ...job, prompt: await fresh() });
  // An author that comes back with no change is asked once more in its session. The second answer with no change blocks, with that answer.
  for (let asks = 1; ; asks++) {
    if (r.stopped) return stopped("prepare-patch", { session: r.session, reason: stopReason(ctx), commands: raw });
    if (r.limitHit) return waiting("prepare-patch", r.session, raw);
    if (!r.ok) return block(`The author run failed: ${r.text.slice(0, 2000)}`);
    if ((await ctx.repo.diff()).text.trim()) break;
    if (asks >= MAX_UNCHANGED) return block(`The author changed no code after ${MAX_UNCHANGED} asks. Its last answer: ${r.text.slice(0, 2000)}`);
    r = await agent(ctx, "author", author, { ...job, resume: r.session, prompt: `Your run changed no code. Its answer: ${r.text.slice(0, 2000)}\n\nChange the code so the ticket is done. If the ticket cannot be done in this repo, say why in one paragraph.` });
  }
  // The round's comment shows the author's whole answer; the post cuts it. A round finished after a pause (CONTINUE) keeps its answer too.
  if (facts(ctx).openRound) ctx.record = { ...ctx.record, requestRounds: ctx.record.requestRounds?.map((x, i, all) => (i === all.length - 1 ? { ...x, answer: r.text } : x)) };
  save(ctx, "prepare-patch", { sessionId: r.session, commands: raw });
  await ctx.tracker.mark(ticketRef(ctx), "implemented");
  return NEXT;
}

export const main = () => runStep("prepare-patch", run);
if (isMain(import.meta.url)) await main();
