import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOKS_DIR, TSX_IMPORT, guardReady, runCommand } from "../agents";
import { pumpInbox } from "../inbox";
import { SANDBOX_RULES_PATH, borrowedGit, localCorepackHome, rootReads, sandboxDenyRead, testEnv } from "../sandbox";
import { MAC_LOOKUPS, shellQuote } from "../repo";
import { withBrowserServer } from "../browser-server";
import { startDockerProxy, type DockerProxy } from "../docker-proxy";
import { HARNESS_HOMES, type Harness, type HarnessJob, type HarnessResult, type Provider, type ToolCall } from "../seams";
import type { UsageLimits } from "../run-events";
import type { Effort } from "../model-picks";

export interface ClaudeRun { prompt: string; model: string; effort: Effort; maxTurns: number; cwd: string; resumeSessionId?: string; images?: boolean }
export interface ClaudeResult { sessionId: string; isError: boolean; limitHit: boolean; outOfTurns: boolean; costUsd: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }; contextTokens: number; resultText: string; limits?: UsageLimits }

// The Claude-only part of the settings: permissions and the sandbox flags. The network and read rules every harness shares live in sandbox-rules.json.
export const CLAUDE_SETTINGS_PATH = fileURLToPath(new URL("../../.claude/factory-settings.json", import.meta.url));
// The inbox hook script. The hook's cwd is the target clone, so the path is absolute.
export const INBOX_HOOK = fileURLToPath(new URL("./claude-inbox-hook.ts", import.meta.url));

// The settings the agent runs with: the factory file, a hook from a fixed absolute dir, Read denies for the config dir,
// and the same sandbox rules as install and gate commands. cwd is the target clone.
// With an inbox file, a second hook hands new ticket comments to the agent after every tool call (see claude-inbox-hook.ts).
export function factorySettings(env: NodeJS.ProcessEnv, hooksDir: string, cwd: string, inboxFile?: string, preview = false, platform = process.platform, commands: string[] = [], execPath = process.execPath, uid?: number): any {
  const settings = JSON.parse(readFileSync(CLAUDE_SETTINGS_PATH, "utf8"));
  const rules = JSON.parse(readFileSync(SANDBOX_RULES_PATH, "utf8"));
  // Claude Code reads `./` in a rule from the shell's current folder, which a `cd` moves: after `cd src/lesson`,
  // ticket 148 could not edit src/player. `//` names an absolute path, so the rules hold wherever the shell is.
  const anchor = (rule: string) => rule.replace(/^(\w+)\(\.\//, `$1(/${cwd}/`);
  settings.permissions.allow = settings.permissions.allow.map(anchor);
  settings.permissions.deny = settings.permissions.deny.map(anchor);
  settings.hooks ={ PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: shellQuote(`${hooksDir}/deny-dangerous.sh`) }] }] };
  if (inboxFile) settings.hooks.PostToolUse = [{ hooks: [{ type: "command", command: `node --import ${shellQuote(TSX_IMPORT)} ${shellQuote(INBOX_HOOK)} ${shellQuote(inboxFile)}` }] }];
  // The target's own lint, test and build: an npm or yarn target cannot use the pnpm entries in the file.
  settings.permissions.allow.push(...commands.map((c) => `Bash(${c}*)`));
  if (env.CLAUDE_CONFIG_DIR) settings.permissions.deny.push(`Read(/${env.CLAUDE_CONFIG_DIR}/**)`);
  if (env.HOME) settings.permissions.deny.push(`Read(/${env.HOME}/.*/**)`);
  settings.sandbox.network.allowedDomains = rules.network.allowedDomains;
  settings.sandbox.filesystem = { denyRead: sandboxDenyRead(cwd) };
  // Claude Code's sandbox hides HOME, and the deny above turns into a sandbox deny too. node from nvm (~/.nvm/versions/
  // node/vX) then still starts, but npm, npx and global tools are unreadable: "operation not permitted: npm".
  // allowRead wins over both, for that one install dir only.
  const prefix = dirname(dirname(execPath));
  // Chromium for the screenshots sits under HOME too: local-run.sh's single-process copy, and the macOS default dir its links point to.
  const browsers = [env.PLAYWRIGHT_BROWSERS_PATH, platform === "darwin" && env.HOME ? join(env.HOME, "Library/Caches/ms-playwright") : undefined];
  // A Python target's .venv/bin/python links into uv's Python dir: "Failed to query Python interpreter" without it.
  const uvPython = env.UV_PYTHON_INSTALL_DIR ?? (env.HOME ? join(env.HOME, ".local/share/uv/python") : undefined);
  // uv may take a pyenv Python for the .venv instead of one of its own, such as when pyenv comes first on PATH: the same error.
  // Only the installs, not the rest of ~/.pyenv.
  const pyenvPython = env.PYENV_ROOT ? join(env.PYENV_ROOT, "versions") : env.HOME ? join(env.HOME, ".pyenv/versions") : undefined;
  const reads = [prefix, ...browsers, uvPython, pyenvPython, localCorepackHome(env), env.FACTORY_PNPM_STORE, ...borrowedGit(cwd)].filter((d): d is string => !!d && !!env.HOME && d.startsWith(`${env.HOME}${sep}`));
  if (reads.length) settings.sandbox.filesystem.allowRead = reads;
  // A local run: pnpm reads and writes the shared store (in reads above), and takes its store lock in a fixed dir in /tmp,
  // as the gate's pnpm does. Without them any pnpm install, such as adding a dependency to the lockfile, fails with
  // ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK (ticket 438). pnpm 12 names the lock dir with the uid.
  // The store must be outside the checkout's .cache: withRootReads denies that dir, and no allowRead inside it wins over the deny.
  if (env.FACTORY_PNPM_STORE) {
    const locks = uid === undefined ? [] : [`/tmp/pnpm-store-operation-locks-${uid}`, `/private/tmp/pnpm-store-operation-locks-${uid}`];
    settings.sandbox.filesystem.allowWrite = [env.FACTORY_PNPM_STORE, ...locks];
  }
  // A preview: the author starts the target's dev server. A local run (local-run.sh sets FACTORY_PNPM_STORE): the author's
  // tests reach the Mac's services such as Postgres, as the gate's do (sandboxSettings). Ticket 101 got PermissionError without it.
  if (preview || env.FACTORY_PNPM_STORE) settings.sandbox.network.allowLocalBinding = true;
  // tsx always opens an IPC pipe in TMPDIR (/tmp/claude in the sandbox). macOS allows it through allowUnixSockets;
  // Linux ignores those paths and needs every unix socket allowed. The worker's step containers mount no host socket.
  if (platform === "linux") settings.sandbox.network.allowAllUnixSockets = true;
  // Newer Claude Code names its TMPDIR /tmp/claude-<uid>, so the fixed paths in the file no longer cover tsx's pipe.
  else if (uid !== undefined) settings.sandbox.network.allowUnixSockets.push(`/tmp/claude-${uid}`, `/private/tmp/claude-${uid}`);
  if (platform === "darwin") settings.sandbox.network.allowMachLookup = MAC_LOOKUPS; // file watching, as in sandboxSettings
  return settings;
}

// The agent may run docker, which reaches only the factory's Docker proxy: the proxy decides what passes.
export function allowDocker(settings: any, dockerDir?: string): any {
  if (!dockerDir) return settings;
  settings.sandbox.network.allowUnixSockets.push(dockerDir);
  settings.permissions.allow.push("Bash(docker *)");
  return settings;
}

// The factory checkout around the clone, readable but for what git ignores there (see rootReads).
export function withRootReads(settings: any, root = rootReads()): any {
  const fs = settings.sandbox.filesystem;
  if (root.allowRead.length) fs.allowRead = [...(fs.allowRead ?? []), ...root.allowRead];
  fs.denyRead.push(...root.denyRead);
  return settings;
}

// With images the prompt goes on stdin as one stream-json user message (see claudeInput), since -p takes text only.
// The effort is a flag: a "/effort" line in a print-mode prompt takes the whole prompt as its argument and fails.
export function buildClaudeArgs(r: ClaudeRun & { tools?: "code" | "none" }, settingsPath = CLAUDE_SETTINGS_PATH): string[] {
  return [
    ...(r.images ? ["-p", "--input-format", "stream-json"] : ["-p", r.prompt]),
    "--effort", r.effort,
    "--output-format", "stream-json", "--verbose",
    "--settings", settingsPath,
    "--setting-sources", "user", // do not merge the target repo's own .claude/settings*.json
    "--permission-mode", "dontAsk", "--permission-prompts", "none",
    "--max-turns", String(r.maxTurns), "--model", r.model,
    ...(r.tools === "none" ? ["--tools", ""] : []),
    ...(r.resumeSessionId ? ["--resume", r.resumeSessionId] : []),
  ];
}

// The stdin line for a run with images: the prompt, then each PNG in the order the prompt lists them.
export function claudeInput(prompt: string, images: { data: Buffer }[]): string {
  const blocks = images.map((i) => ({ type: "image", source: { type: "base64", media_type: "image/png", data: i.data.toString("base64") } }));
  return `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }, ...blocks] } })}\n`;
}

// Keep only these variables, and only when they are set. No GitLab, Teams or other secrets.
// The provider's key goes in under the name Claude Code reads.
export function claudeEnv(env: NodeJS.ProcessEnv, provider: Provider): NodeJS.ProcessEnv {
  const oauth = provider.keyEnv === "CLAUDE_CODE_OAUTH_TOKEN";
  const out: NodeJS.ProcessEnv = {
    ...Object.fromEntries(["PATH", "HOME", "LANG", "CLAUDE_CONFIG_DIR", "PLAYWRIGHT_BROWSERS_PATH"].map((k) => [k, env[k]])),
    [oauth ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY"]: env[provider.keyEnv],
    ...(!oauth && provider.baseUrl ? { ANTHROPIC_BASE_URL: provider.baseUrl } : {}),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

// The sandbox hides HOME, so npm's cache (~/.npm) and ~/.gitconfig fail with EPERM: a code agent keeps the cache in the
// clone's run/, which git excludes, and reads no global git config, as the factory's own git calls (repo.ts).
// The sandbox lets the agent write only in the clone, so npm and uv keep their caches there (uv: "Could not acquire lock" in ~/.cache/uv).
// A local run also reads pnpm from the Mac's Corepack cache (localCorepackHome).
export const codeEnv = (job: Pick<HarnessJob, "tools">, cwd: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => {
  if (job.tools !== "code") return {};
  const corepack = localCorepackHome(env);
  const store = env.FACTORY_PNPM_STORE; // local runs: the gate's shared pnpm store (see sandboxed in repo.ts)
  return { ...testEnv(env), npm_config_cache: join(cwd, "run", "npm-cache"), UV_CACHE_DIR: join(cwd, "run", "uv-cache"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...(corepack && { COREPACK_HOME: corepack }), ...(store && { pnpm_config_store_dir: store }) };
};

// Pairs each tool_use (assistant line) with its tool_result (user line) by id. Feed it the stream line by line.
export function toolCalls(now: () => number = Date.now): { line(l: string): ToolCall[] } {
  const open = new Map<string, { name: string; input: string; at: number }>();
  const text = (c: any): string => (typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => x?.text ?? "").join("") : "");
  return {
    line(l) {
      let e: any;
      try { e = JSON.parse(l); } catch { return []; }
      const blocks: any[] = Array.isArray(e?.message?.content) ? e.message.content : [];
      const done: ToolCall[] = [];
      for (const b of blocks) {
        if (e.type === "assistant" && b?.type === "tool_use") open.set(String(b.id), { name: String(b.name), input: JSON.stringify(b.input ?? {}), at: now() });
        if (e.type === "user" && b?.type === "tool_result") {
          const start = open.get(String(b.tool_use_id));
          if (!start) continue;
          open.delete(String(b.tool_use_id));
          done.push({ name: start.name, input: start.input, result: text(b.content), ms: now() - start.at, ok: !b.is_error });
        }
      }
      return done;
    },
  };
}

export function parseStream(jsonl: string, exitCode: number | null = 0): ClaudeResult {
  let result: any;
  let lastUsage: any; // usage of the last model turn
  let retryLimit = false;
  let windows: any; // the last rate_limit_event's plan windows
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "system" && e.subtype === "api_retry" && ["rate_limit", "billing_error"].includes(e.error)) retryLimit = true;
    if (e.type === "result") result = e;
    if (e.type === "rate_limit_event" && e.rate_limit_info?.unifiedWindows) windows = e.rate_limit_info.unifiedWindows;
    if (e.type === "assistant" && e.message?.usage) lastUsage = e.message.usage;
  }
  if (!result) throw new Error("Claude stream has no final result event (cut off?)");
  // An error_max_turns result has no text: name the cause, so a blocked comment says why.
  const text = String(result.result ?? (result.subtype && result.subtype !== "success" ? `The run ended with ${result.subtype} after ${result.num_turns ?? "?"} turns.` : ""));
  const resultError = Boolean(result.is_error);
  // A limit counts only on an error result: a retry the CLI recovered from, or a normal answer that says
  // "usage limit", is not a hit. A plan's used-up window reads "You've hit your 5-hour limit" or "weekly limit".
  const limitHit = resultError && (retryLimit || /usage limit|hit your [\w -]*limit/i.test(text));
  return {
    sessionId: String(result.session_id ?? ""),
    isError: resultError || limitHit || result.subtype !== "success" || exitCode !== 0,
    limitHit,
    outOfTurns: result.subtype === "error_max_turns",
    costUsd: Number(result.total_cost_usd ?? 0),
    tokens: {
      input: Number(result.usage?.input_tokens ?? 0), output: Number(result.usage?.output_tokens ?? 0),
      cacheRead: Number(result.usage?.cache_read_input_tokens ?? 0), cacheWrite: Number(result.usage?.cache_creation_input_tokens ?? 0),
    },
    contextTokens: Number(lastUsage?.input_tokens ?? 0) + Number(lastUsage?.cache_read_input_tokens ?? 0) + Number(lastUsage?.cache_creation_input_tokens ?? 0),
    resultText: text,
    ...(windows?.five_hour && windows?.seven_day && { limits: { fiveHour: limitWindow(windows.five_hour), sevenDay: limitWindow(windows.seven_day) } }),
  };
}

const limitWindow = (w: any) => ({ used: Number(w.utilization ?? 0), resetsAt: new Date(Number(w.resetsAt ?? 0) * 1000).toISOString() });

export const claudeCode: Harness = {
  apis: ["anthropic"],
  home: HARNESS_HOMES["claude-code"],
  images: true,
  async run(job: HarnessJob): Promise<HarnessResult> {
    guardReady(HOOKS_DIR); // fail closed: never start without the command guard
    let cwd = job.cwd;
    let dir = "";
    let pump: ReturnType<typeof pumpInbox> | undefined;
    let docker: DockerProxy | undefined;
    try {
      // Without tools there is nothing to read in the target clone, so run in an empty dir.
      if (job.tools === "none") cwd = mkdtempSync(join(tmpdir(), "claude-empty-"));
      dir = mkdtempSync(join(tmpdir(), "claude-settings-"));
      const path = join(dir, "settings.json");
      // The inbox file sits in the settings dir, outside the clone, so the agent's own commands cannot write to it.
      const inboxFile = job.inbox ? join(dir, "inbox.jsonl") : undefined;
      // A local run with tools reaches Docker through the factory's filter (docker-proxy.ts).
      docker = job.tools === "code" ? await startDockerProxy(cwd, process.env) : undefined;
      writeFileSync(path, JSON.stringify(allowDocker(withRootReads(factorySettings(process.env, HOOKS_DIR, cwd, inboxFile, job.preview, process.platform, job.tools === "code" ? job.commands : [], process.execPath, process.getuid?.())), docker?.dir)));
      if (job.inbox && inboxFile) pump = pumpInbox(job.inbox, inboxFile);
      const run: ClaudeRun & { tools: "code" | "none" } = { prompt: job.prompt, model: job.model.model, effort: job.model.effort ?? "medium", maxTurns: job.maxTurns, cwd, resumeSessionId: job.resume, tools: job.tools, images: Boolean(job.images?.length) };
      const calls = toolCalls();
      const onLine = job.onToolCall && ((l: string) => calls.line(l).forEach(job.onToolCall!));
      // An agent with tools may run the target's Playwright tests: they reach a browser outside the sandbox (see browser-server.ts).
      const { code, out, err } = await withBrowserServer(job.tools === "code" ? cwd : "", process.env, (browser) =>
        runCommand("claude", buildClaudeArgs(run, path), { ...claudeEnv(process.env, job.model.provider), ...codeEnv(job, cwd), ...docker?.vars, ...browser }, cwd, run.images ? claudeInput(job.prompt, job.images!) : undefined, onLine));
      // The hook stops the agent at its next tool call after a stop line. A run that was stopped is never ok.
      const stopped = (await pump?.end()) ?? false;
      pump = undefined;
      try {
        const r = parseStream(out, code);
        return { session: r.sessionId, ok: !r.isError && !stopped, limitHit: r.limitHit, ...(r.outOfTurns && { outOfTurns: true }), stopped, costUsd: r.costUsd, tokens: r.tokens, contextTokens: r.contextTokens, text: r.resultText, ...(r.limits && { limits: r.limits }) };
      } catch (e) { // a stream cut before the result event is a failed run, not a crash
        return { session: "", ok: false, limitHit: false, stopped, costUsd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextTokens: 0, text: `${(e as Error).message} Exit code ${code}. The end of its error output:\n${err.trim() || "(empty)"}` };
      }
    } finally {
      await pump?.end(); // only still set when the run threw
      await docker?.stop();
      if (dir) rmSync(dir, { recursive: true, force: true });
      if (cwd !== job.cwd) rmSync(cwd, { recursive: true, force: true });
    }
  },
};
