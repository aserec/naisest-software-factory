// The real Repo: the target clone the agent works in, plus a git dir that only the factory controls.
// The factory never runs git with the clone's own .git: a hostile .git/config there could leak the token
// (insteadOf, extraHeader) or run code (fsmonitor, diff.external, textconv, filters, hooks).
import { setTimeout as wait } from "node:timers/promises";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { SANDBOX_RULES_PATH, localCorepackHome, sandboxDenyRead, testEnv } from "./sandbox";
import { SRT } from "./srt";
import { withBrowserServer } from "./browser-server";
import { startDockerProxy, type DockerProxy } from "./docker-proxy";
import { DEFAULT_PORT } from "./factory-file";
import type { Repo } from "./seams";

// One word for sh, safe for spaces, quotes and backslashes.
export const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// Paths come from this file's place, not from env, which a trigger caller can set.
// The factory checkout's .git may hold CI_JOB_TOKEN in its remote URL; the runner keeps File-type variables in <project dir>.tmp.
export const FACTORY_GIT_EMAIL = "factory@noreply.invalid"; // the author of every commit the factory makes with a person's token; the bot account has its own email
export const FACTORY_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
// Local state inside the checkout, in its git-ignored .cache: the sandbox's rootReads hides it from the agents.
// Secret files: the worker and the local scripts write them to .cache/tmp. A GitLab job gets them from its runner, in <project dir>.tmp.
export const STATE_DIR = `${FACTORY_ROOT}/.cache`;
export const SECRET_DIR = `${STATE_DIR}/tmp`;
export const GITLAB_SECRET_DIR = `${FACTORY_ROOT}.tmp`;

// With timeoutMs the command gets its own process group. Past the limit the whole group is killed, and once the command
// ends any process it left in its group is killed too, so a hung test (ticket 556) cannot hold a run forever.
export function sh(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs?: number): Promise<{ code: number | null; out: string }> {
  return new Promise((done, fail) => {
    const p = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: timeoutMs !== undefined });
    let out = "";
    const killGroup = () => {
      try {
        process.kill(-p.pid!, "SIGKILL");
      } catch {} // the group is already gone
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => ((out += `\n[factory] stopped after ${timeoutMs / 60000} min with no end\n`), killGroup()), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("error", (e) => (clearTimeout(timer), fail(e)));
    p.on("close", (code) => {
      clearTimeout(timer);
      if (timeoutMs !== undefined) killGroup();
      done({ code, out });
    });
  });
}

// Kills whatever listens on port, with its process group. A dev server that a killed run left behind answers no request,
// and Playwright's reuseExistingServer waits on it forever (ticket 556). Nothing of this run listens there yet.
// The factory's own group is never killed. A missing lsof or ps just skips it.
export async function freePort(port: string): Promise<void> {
  await killWithGroups(await listOut(["lsof", "-ti", `tcp:${port}`, "-sTCP:LISTEN"]).then(toIds));
}

// Kills every server that listens from a working dir inside dir, with its process group. An author's own e2e run can
// leave its servers behind, and the gate's tests then find their ports taken (em-nucleo 120: a fake backend, the webapp
// and Storybook, 10 failed rounds). Nothing of the gate command listens yet. A missing lsof just skips it.
export async function freeListenersIn(dir: string): Promise<void> {
  const pids = toIds(await listOut(["lsof", "-ti", "-iTCP", "-sTCP:LISTEN"]));
  if (!pids.length) return;
  const root = realpathSync(dir);
  // -F pn prints one "p<pid>" line, then its "n<cwd>" line.
  const lines = (await listOut(["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-F", "pn"])).split("\n");
  const inside: number[] = [];
  let pid = 0;
  for (const line of lines) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && (line.slice(1) === root || line.slice(1).startsWith(root + sep))) inside.push(pid);
  }
  await killWithGroups(inside);
}

const listOut = async (args: string[]) => (await sh(args[0], args.slice(1), "/", { PATH: process.env.PATH }).catch(() => ({ out: "" }))).out;
const toIds = (out: string) => out.split(/\s+/).filter(Boolean).map(Number);

// The factory's own group is never killed. A missing ps just kills the pid alone.
async function killWithGroups(pids: number[]): Promise<void> {
  if (!pids.length) return;
  const [own] = toIds(await listOut(["ps", "-o", "pgid=", "-p", String(process.pid)]));
  for (const pid of pids) {
    const [group] = toIds(await listOut(["ps", "-o", "pgid=", "-p", String(pid)]));
    try {
      process.kill(group && group !== own ? -group : pid, "SIGKILL");
    } catch {} // it ended by itself
  }
}

// Sandbox settings for install and gate commands: the shared network allowlist, no /proc,
// writes only to the clone, a throwaway HOME and /tmp.
// A local run (store set) also gets the pnpm store, /private/tmp (the real /tmp on macOS, which srt does not follow)
// and local port binding (Next's Turbopack starts its PostCSS workers on a local port).
// ponytail: local binding also lets sandboxed code reach services on the developer's localhost. Local runs only.
export const MAC_LOOKUPS = ["com.apple.FSEvents"];

// dockerDir: the factory's Docker proxy (docker-proxy.ts), never the real Docker socket.
export function sandboxSettings(dir: string, home: string, store?: string, platform = process.platform, dockerDir?: string) {
  const rules = JSON.parse(readFileSync(SANDBOX_RULES_PATH, "utf8"));
  // macOS: Node's fs.watch needs the FSEvents service. Without it Next's dev server gets EMFILE on every watch and serves only 404s.
  const docker = dockerDir ? [dockerDir] : [];
  const sockets = platform === "linux" ? { allowAllUnixSockets: true } : { allowUnixSockets: ["/tmp/claude", "/private/tmp/claude", ...docker], allowMachLookup: MAC_LOOKUPS };
  return {
    network: { allowedDomains: rules.network.allowedDomains, deniedDomains: [], ...sockets, ...(store && { allowLocalBinding: true }) },
    filesystem: { denyRead: sandboxDenyRead(dir), allowWrite: [dir, home, "/tmp", ...(store ? [store, "/private/tmp"] : [])], denyWrite: [] },
  };
}

// The longest one target command (install, lint, test, build) may take. em-nucleo's pnpm test took 55 to 57 min alone on
// 2026-12-21, and two runs at once make it slower, so 60 would cut it.
const COMMAND_LIMIT_MS = 120 * 60_000;

// A local run's Playwright browsers, linked into a dir under the throwaway HOME. A target whose install runs
// `playwright install` finds them there: its download host is not on the allowlist (ticket 58). Playwright takes a lock in
// this dir and deletes browsers it thinks nobody uses, so it gets links and never the Mac's own dir.
function linkBrowsers(home: string, from = ""): Record<string, string> {
  if (!from || !existsSync(from)) return {};
  const dir = join(home, "ms-playwright");
  mkdirSync(dir);
  for (const name of readdirSync(from).filter((n) => !n.startsWith("."))) symlinkSync(join(from, name), join(dir, name));
  return { PLAYWRIGHT_BROWSERS_PATH: dir };
}

// Runs a target command (install, lint, test, build) inside @anthropic-ai/sandbox-runtime.
async function sandboxed(cmd: string, dir: string, env: NodeJS.ProcessEnv) {
  // ponytail: local runs only (local-run.sh sets it; the CI job env list never passes it). One shared store, so an
  // install script of one run can change what a later run installs. CI gets a new VM per job and never uses it.
  const store = env.FACTORY_PNPM_STORE;
  if (store && !isAbsolute(store)) throw new Error("FACTORY_PNPM_STORE must be an absolute path");
  const home = mkdtempSync(join(tmpdir(), "gate-home-"));
  const settings = join(home, "srt-settings.json"); // srt reads it once, before the command starts
  let docker: DockerProxy | undefined;
  try {
    // A local run reaches Docker through the factory's filter, so the target's install can start its services (`docker compose up`).
    docker = await startDockerProxy(dir, env);
    writeFileSync(settings, JSON.stringify(sandboxSettings(dir, home, store, process.platform, docker?.dir)));
    // srt on macOS denies writes to every .idea, .vscode and .git/hooks under its cwd, and some packages ship an .idea dir
    // (iconv-lite 0.6.3). Local runs start srt in the throwaway HOME, so those rules cover HOME and not the clone.
    // The factory never uses the clone's own .git, so the clone loses nothing it relies on.
    const script = store ? `cd ${shellQuote(dir)} && ${cmd}` : cmd;
    // The target's Playwright tests reach a browser outside the sandbox (see browser-server.ts).
    const corepack = localCorepackHome(env);
    const browsers = store ? linkBrowsers(home, env.PLAYWRIGHT_BROWSERS_PATH) : {};
    // ponytail: local runs only. A CI job gets a new VM, so nothing is left on its port.
    if (store) {
      await freePort(env.FACTORY_PORT || DEFAULT_PORT);
      await freeListenersIn(dir);
    }
    return await withBrowserServer(dir, env, (browser) => sh(SRT, ["--settings", settings, "-c", script], store ? home : dir, { ...testEnv(env), PATH: env.PATH, LANG: env.LANG, HOME: home, ...(store && { pnpm_config_store_dir: store }), ...(corepack && { COREPACK_HOME: corepack }), ...docker?.vars, ...browsers, ...browser }, COMMAND_LIMIT_MS));
  } finally {
    await docker?.stop();
    rmSync(home, { recursive: true, force: true });
  }
}

// gitDir is ours. The clone at dir is only used as a work tree.
// The server's own trouble, not a refused push: worth a second try.
const TRANSIENT_PUSH = /fatal error in|Internal Server Error|RPC failed|remote end hung up|early EOF|Could not resolve host|Connection (timed out|reset)|\b50[234]\b/;

export function gitRepo(dir: string, gitDir: string, url: string, token: string, env: NodeJS.ProcessEnv, retryMs = 5000, email = FACTORY_GIT_EMAIL): Repo {
  // The token goes in a header through env, so it is never written to any config file.
  const auth = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`oauth2:${token}`).toString("base64")}` };
  const base = { PATH: env.PATH, HOME: env.HOME, LANG: env.LANG, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "-c", "diff.external=", "-c", "commit.gpgsign=false"];
  const git = async (args: string[], extra: NodeJS.ProcessEnv = {}, cwd = dir) => {
    const r = await sh("git", [...safe, ...args], cwd, { ...base, ...extra });
    if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-")) ?? ""} failed: ${r.out.slice(-500)}`);
    return r.out;
  };
  // A local run's shared copy of the target (local-run.sh sets FACTORY_GIT_CACHE): one bare repo per target with the branch's
  // history, updated before each clone. Clones borrow its objects (git alternates), so a run downloads and saves only what is
  // new. em-nucleo is 450 MB: each run kept it twice, and once more per mergeBase. No sandbox may write there, and it holds no
  // token. It keeps every object (gc.pruneExpire never), as a saved run may still need one.
  // Only a shortcut: when the update fails the clone gets the rest from the server, and clone() goes on without a damaged copy.
  const sharedRepo = async (ref: string): Promise<string | undefined> => {
    const cache = env.FACTORY_GIT_CACHE;
    if (!cache) return undefined;
    if (!isAbsolute(cache)) throw new Error("FACTORY_GIT_CACHE must be an absolute path");
    const shared = join(cache, `${basename(url, ".git")}-${createHash("sha256").update(url).digest("hex").slice(0, 8)}.git`);
    // What a killed run left: a half-made copy, or a lock that would stop every later update.
    const stale = (path: string) => {
      if ((statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) < Date.now() - 3_600_000) rmSync(path, { recursive: true, force: true });
    };
    const update = (to: string) => git(["-c", "maintenance.autoDetach=false", "-c", "gc.autoDetach=false", "--git-dir", to, "fetch", "-q", "--no-tags", url, `+refs/heads/${ref}:refs/heads/${ref}`], auth, ".");
    try {
      mkdirSync(cache, { recursive: true });
      for (const n of readdirSync(cache)) if (n.startsWith("new-")) stale(join(cache, n));
      stale(join(shared, `refs/heads/${ref}.lock`));
      if (existsSync(shared)) await update(shared);
      else {
        const made = mkdtempSync(join(cache, "new-"));
        try {
          await git(["init", "-q", "--bare", made], {}, ".");
          await git(["--git-dir", made, "config", "gc.pruneExpire", "never"], {}, ".");
          await update(made);
          try {
            renameSync(made, shared);
          } catch (e) {
            if (!existsSync(shared)) throw e; // else a parallel run made it first: that one serves
          }
        } finally {
          rmSync(made, { recursive: true, force: true });
        }
      }
    } catch (e) {
      console.log(`The shared copy of the target was not updated: ${String(e).slice(0, 300)}`);
    }
    return existsSync(shared) ? shared : undefined;
  };
  const ours = ["--git-dir", gitDir, "--work-tree", dir];
  const who = { GIT_AUTHOR_NAME: "Software Factory", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: "Software Factory", GIT_COMMITTER_EMAIL: email };
  return {
    async clone(ref) {
      if (existsSync(dir)) return;
      const download = async (shared?: string) => {
        await git(["clone", "--depth", "1", "--branch", ref, ...(shared ? ["--reference", shared] : []), url, dir], auth, ".");
        // Our git dir takes the exact commit the clone got: a second clone of the branch could get a newer one.
        // The clone is fresh here, so its .git is still the one git wrote.
        const sha = (await git(["rev-parse", "HEAD"])).trim();
        await git(["init", "-q", "--bare", gitDir], {}, ".");
        if (shared) writeFileSync(join(gitDir, "objects/info/alternates"), `${shared}/objects\n`);
        await git(["--git-dir", gitDir, "fetch", "-q", "--depth", "1", url, sha], auth);
        await git(["--git-dir", gitDir, "update-ref", "--no-deref", "HEAD", sha]);
      };
      const shared = await sharedRepo(ref);
      try {
        await download(shared);
      } catch (e) {
        if (!shared) throw e;
        console.log(`The clone from the shared copy failed, so this run downloads the whole target: ${String(e).slice(0, 300)}`);
        for (const d of [dir, gitDir]) rmSync(d, { recursive: true, force: true });
        await download();
      }
      // A bare clone has no index. Start it from the base commit, so `add -A` keeps tracked files under ignored paths and submodules.
      await git([...ours, "read-tree", "HEAD"]);
      appendFileSync(join(gitDir, "info/exclude"), "\n/run/\n"); // run/test-changes.md is a note, not part of the change. Root only: src/run/ is code
      // The agent writes its notes and proof here. A missing run/ made an agent take run/ for the factory's own folder.
      mkdirSync(join(dir, "run/proof"), { recursive: true });
    },
    async diff() {
      await git([...ours, "add", "-A"]);
      // --text: a `-diff` in the agent's .gitattributes would otherwise hide every line from the review, the secret scan and the size rule.
      const d = ["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv"];
      return { text: await git([...ours, ...d, "HEAD"]), numstat: await git([...ours, ...d, "--numstat", "-z", "-M", "HEAD"]) };
    },
    async run(cmd) {
      const r = await sandboxed(cmd, dir, env);
      // The step's log: a CI job log, or on a local run the copy runStep sends with step_end.
      process.stdout.write(`$ ${cmd}\n${r.out}${r.out.endsWith("\n") ? "" : "\n"}`);
      return { ok: r.code === 0, output: r.out };
    },
    // HEAD of our git dir stays the base commit. The new commit goes only to the branch on the server.
    async commitAndPush(branch, message) {
      await git([...ours, "add", "-A"]);
      const tree = (await git([...ours, "write-tree"])).trim();
      const sha = (await git([...ours, "commit-tree", tree, "-p", "HEAD", "-m", message], who)).trim();
      // Force: a re-run replaces the earlier factory attempt on this factory-owned branch.
      // A force push of the same commit can run twice, so GitHub's passing server errors are tried again (ticket 451 lost
      // its run to "remote: fatal error in commit_refs_rules").
      for (let attempt = 1; ; attempt++) {
        try {
          await git(["--git-dir", gitDir, "push", "--force", url, `${sha}:refs/heads/${branch}`], auth);
          return sha;
        } catch (e) {
          if (attempt === 3 || !TRANSIENT_PUSH.test(String(e))) throw e;
          await wait(retryMs * attempt);
        }
      }
    },
    // A three-way merge of the old base, the work tree and the branch's newest commit, in our git dir only. The shallow clone
    // has no shared history, so the branch's tree gets the old base (HEAD) as a made-up parent: then git finds HEAD as the
    // merge base by itself. `merge-tree --merge-base` would say so directly, but it needs git 2.40 and the runner has 2.39.
    // Conflicted files keep git's markers.
    async mergeBase(branch) {
      // The base is a detached HEAD and no ref, so git would tell the server it has nothing and download the whole target again.
      await git(["--git-dir", gitDir, "fetch", "-q", "--depth", "1", "--negotiation-tip=HEAD", url, `refs/heads/${branch}`], auth);
      const theirs = (await git(["--git-dir", gitDir, "rev-parse", "FETCH_HEAD"])).trim();
      await git([...ours, "add", "-A"]);
      const mine = (await git([...ours, "commit-tree", (await git([...ours, "write-tree"])).trim(), "-p", "HEAD", "-m", "work tree"], who)).trim();
      // Exit 1 means conflicts, with the tree still written. -z: the tree, the conflicted paths, an empty field, then git's messages.
      const onOld = (await git(["--git-dir", gitDir, "commit-tree", `${theirs}^{tree}`, "-p", "HEAD", "-m", branch], who)).trim();
      const r = await sh("git", [...safe, "--git-dir", gitDir, "merge-tree", "--write-tree", "--name-only", "-z", mine, onOld], dir, base);
      if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-tree failed: ${r.out.slice(-500)}`);
      const [tree, ...files] = r.out.split("\0\0")[0].split("\0");
      if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error(`git merge-tree gave no tree: ${r.out.slice(0, 500)}`);
      await git([...ours, "read-tree", "-u", "--reset", tree]);
      await git(["--git-dir", gitDir, "update-ref", "--no-deref", "HEAD", theirs]);
      return files.filter(Boolean);
    },
    // Reads from our git dir, so nothing the agent wrote in the work tree can change the answer.
    async readBase(path) {
      try {
        // LC_ALL=C: the check below reads git's English message, whatever LANG the runner has.
        return await git(["--git-dir", gitDir, "show", `HEAD:${path}`], { LC_ALL: "C" });
      } catch (e) {
        if (/does not exist|exists on disk, but not in/.test(String(e))) return undefined;
        throw e;
      }
    },
    // The agent writes the clone, so a link there could point at a secret file. Read only plain files inside it.
    readFile(path) {
      const full = join(dir, path);
      if (!existsSync(full)) return undefined;
      if (lstatSync(full).isSymbolicLink() || !realpathSync(full).startsWith(realpathSync(dir) + sep)) throw new Error(`Refused to read ${path}: it is a link or it leaves the clone`);
      return readFileSync(full, "utf8");
    },
    // Same checks as readFile. A refused file is not an error here: the proof shows without that image.
    readBytes(path, maxBytes) {
      try {
        const full = join(dir, path);
        if (!existsSync(full) || lstatSync(full).isSymbolicLink() || !realpathSync(full).startsWith(realpathSync(dir) + sep)) return undefined;
        const st = statSync(full);
        return st.isFile() && st.size <= maxBytes ? readFileSync(full) : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
