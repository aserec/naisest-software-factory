import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { freeListenersIn, freePort, gitRepo, sandboxSettings, sh } from "./repo";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

test("a hostile .git/config in the clone has no effect on the factory's git", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  // A server repo with one commit on master.
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const evil = join(root, "evil.git");
  git(root, "init", "-q", "--bare", evil);
  const url = `file://${server}`;

  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), url, "tok", process.env);
  await repo.clone("master");

  // The agent writes a hostile config into its clone.
  const marker = join(root, "pwned");
  appendFileSync(join(dir, ".git/config"), [
    `[core]\n\tfsmonitor = "touch ${marker}-fsmonitor; false"`,
    `[url "file://${evil}"]\n\tinsteadOf = ${url}`,
    `[filter "x"]\n\tclean = "touch ${marker}-filter; cat"`,
    `[diff "x"]\n\ttextconv = "touch ${marker}-textconv; cat"`,
    `[diff]\n\texternal = "touch ${marker}-external"`,
  ].join("\n") + "\n");
  writeFileSync(join(dir, ".gitattributes"), "* filter=x diff=x\n");
  writeFileSync(join(dir, "a.txt"), "two\n");

  const d = await repo.diff();
  expect(d.text).toContain("+two");
  expect(d.numstat).toContain("a.txt");
  const sha = await repo.commitAndPush("factory/8-test", "change");

  expect(git(server, "rev-parse", "refs/heads/factory/8-test")).toBe(sha);
  expect(() => git(evil, "rev-parse", "refs/heads/factory/8-test")).toThrow();
  for (const k of ["fsmonitor", "filter", "textconv", "external"]) expect(existsSync(`${marker}-${k}`)).toBe(false);

  // A re-run force-pushes the same branch.
  writeFileSync(join(dir, "a.txt"), "three\n");
  const sha2 = await repo.commitAndPush("factory/8-test", "change again");
  expect(git(server, "rev-parse", "refs/heads/factory/8-test")).toBe(sha2);
});

// The branch moves on the server right after the clone. Our git dir must still hold the clone's commit.
test("the clone and the factory's git dir start from the same commit when the branch moves in between", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-race-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  // A git on PATH that pushes a new commit to the server after the first clone.
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\n"${real}" "$@" || exit $?\ncase "$*" in *" clone "*) [ -e "${root}/moved" ] || { touch "${root}/moved"; cd "${seed}" && "${real}" -c user.name=t -c user.email=t@t commit -q --allow-empty -m next && "${real}" push -q "${server}" master; } ;; esac\n`, { mode: 0o755 });
  const dir = join(root, "run/target");
  const gitDir = join(root, "run/target.git");
  await gitRepo(dir, gitDir, `file://${server}`, "tok", { ...process.env, PATH: `${bin}:${process.env.PATH}` }).clone("master");
  expect(existsSync(join(root, "moved"))).toBe(true);
  expect(git(root, "--git-dir", gitDir, "rev-parse", "HEAD")).toBe(git(dir, "rev-parse", "HEAD"));
});

// An agent-written `* -diff` must not turn the change into "Binary files differ" for the review, secret scan and size rule.
test("a -diff attribute in the clone does not hide the changed lines", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", process.env);
  await repo.clone("master");
  writeFileSync(join(dir, ".gitattributes"), "* -diff\n");
  writeFileSync(join(dir, "a.txt"), "glpat-secret\n");
  const d = await repo.diff();
  expect(d.text).toContain("+glpat-secret");
  // numstat still counts the file as binary, 0 lines. The protected-path rule on .gitattributes closes that gap for the size rule.
  expect(d.numstat).toContain(".gitattributes");
});

// Our git dir is a bare clone, which has no index. Built by `add -A` alone, the index would leave out tracked files
// under an ignored path, and the diff and the pushed commit would delete them.
test("tracked files under an ignored path and a submodule are not part of the change", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  writeFileSync(join(seed, ".gitignore"), "notes/\n");
  mkdirSync(join(seed, "notes"));
  writeFileSync(join(seed, "notes/kept.md"), "tracked anyway\n");
  git(seed, "add", ".");
  git(seed, "add", "-f", "notes/kept.md");
  git(seed, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);

  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", process.env);
  await repo.clone("master");
  writeFileSync(join(dir, "a.txt"), "two\n");

  expect((await repo.diff()).numstat.split("\0").filter(Boolean)).toEqual(["1\t1\ta.txt"]);
  await repo.commitAndPush("factory/8-test", "change");
  expect(git(server, "ls-tree", "-r", "--name-only", "factory/8-test").split("\n")).toEqual([".gitignore", "a.txt", "notes/kept.md", "sub"]);
});

test("gate sandbox: agent network allowlist, no /proc, writes only to the clone, HOME and /tmp", () => {
  const s = sandboxSettings("/w/run/target", "/tmp/h");
  expect(s.network.allowedDomains).toContain("registry.npmjs.org");
  // The factory checkout's .git may hold CI_JOB_TOKEN in its remote URL.
  // The runner keeps File-type variables in <project dir>.tmp; run/claude-home and run/pi-home hold the agent sessions.
  const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
  expect(s.filesystem.denyRead).toEqual(["/proc", `${root}/.git`, `${root}/.cache/tmp`, `${root}.tmp`, "/w/run/claude-home", "/w/run/pi-home"]);
  expect(s.filesystem.allowWrite).toEqual(["/w/run/target", "/tmp/h", "/tmp"]);
  expect(s.network).not.toHaveProperty("allowLocalBinding");
  // A local run: the pnpm store, the real /tmp on macOS, and local ports.
  const local = sandboxSettings("/w/run/target", "/tmp/h", "/c/store");
  expect(local.filesystem.allowWrite).toEqual(["/w/run/target", "/tmp/h", "/tmp", "/c/store", "/private/tmp"]);
  expect(local.network).toMatchObject({ allowLocalBinding: true });
});

// srt sets TMPDIR to /tmp/claude, and tsx binds its IPC pipe there. Without this the gate fails with listen EPERM.
test("gate sandbox lets tsx open its IPC pipe: macOS allows the sandbox TMPDIR, Linux allows every unix socket", () => {
  const mac = sandboxSettings("/w/run/target", "/tmp/h", undefined, "darwin").network;
  expect(mac.allowUnixSockets).toEqual(["/tmp/claude", "/private/tmp/claude"]);
  expect(mac).not.toHaveProperty("allowAllUnixSockets");
  const linux = sandboxSettings("/w/run/target", "/tmp/h", undefined, "linux").network;
  expect(linux.allowAllUnixSockets).toBe(true);
  expect(linux).not.toHaveProperty("allowUnixSockets");
});
// A target's install starts its services with docker compose: the sandbox reaches the factory's Docker proxy, never Docker itself.
test("gate sandbox allows the Docker proxy's dir, and never the real Docker socket", () => {
  const sockets = sandboxSettings("/w/run/target", "/tmp/h", "/c/store", "darwin", "/tmp/docker-proxy-1").network.allowUnixSockets;
  expect(sockets).toEqual(["/tmp/claude", "/private/tmp/claude", "/tmp/docker-proxy-1"]);
  expect(sandboxSettings("/w/run/target", "/tmp/h", "/c/store", "darwin").network.allowUnixSockets).toEqual(["/tmp/claude", "/private/tmp/claude"]);
});
test("gate sandbox on macOS lets fs.watch reach FSEvents, so a dev server sees its files", () => {
  expect(sandboxSettings("/w/run/target", "/tmp/h", undefined, "darwin").network.allowMachLookup).toEqual(["com.apple.FSEvents"]);
  expect(sandboxSettings("/w/run/target", "/tmp/h", undefined, "linux").network).not.toHaveProperty("allowMachLookup");
});

// Ticket 58: its install ran `playwright install chromium`, found no browsers in the throwaway HOME and could not download them.
// Playwright also takes a lock in the browsers dir, so the dir must be writable while the Mac's own browsers stay as they are.
test("a local run's commands find the Mac's Playwright browsers and cannot change them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-run-"));
  const browsers = mkdtempSync(join(homedir(), ".browsers-test-"));
  mkdirSync(join(browsers, "chromium-1"));
  writeFileSync(join(browsers, "chromium-1/INSTALLATION_COMPLETE"), "");
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, FACTORY_PORT: "39107", FACTORY_PNPM_STORE: mkdtempSync(join(tmpdir(), "store-")), PLAYWRIGHT_BROWSERS_PATH: browsers };
    const repo = gitRepo(dir, join(dir, "x.git"), "file:///none", "tok", env);
    const found = await repo.run('test -f "$PLAYWRIGHT_BROWSERS_PATH/chromium-1/INSTALLATION_COMPLETE" && mkdir "$PLAYWRIGHT_BROWSERS_PATH/__dirlock"');
    expect(found.output).toBe("");
    expect(found.ok).toBe(true);
    expect((await repo.run('rm "$PLAYWRIGHT_BROWSERS_PATH/chromium-1/INSTALLATION_COMPLETE"')).ok).toBe(false);
    expect(readdirSync(browsers)).toEqual(["chromium-1"]);
    expect(readdirSync(join(browsers, "chromium-1"))).toEqual(["INSTALLATION_COMPLETE"]);
  } finally {
    out.mockRestore();
    rmSync(browsers, { recursive: true, force: true });
  }
});

// A local run has no CI job log: the step's log is what the factory process writes, so a command's output must go there.
test("run writes the command and its output to stdout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-run-"));
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const r = await gitRepo(dir, join(dir, "x.git"), "file:///none", "tok", process.env).run("echo built; echo broke >&2; exit 3");
    expect(r.ok).toBe(false);
    const said = out.mock.calls.map((c) => String(c[0])).join("");
    expect(said).toContain("$ echo built; echo broke >&2; exit 3\n");
    expect(said).toContain("built");
    expect(said).toContain("broke");
  } finally {
    out.mockRestore();
  }
});

test("readFile refuses links and paths that leave the clone", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-read-"));
  const dir = join(root, "target");
  mkdirSync(join(dir, "run"), { recursive: true });
  writeFileSync(join(root, "secret.txt"), "TOKEN");
  writeFileSync(join(dir, "run/test-changes.md"), "why");
  symlinkSync(join(root, "secret.txt"), join(dir, ".factory.yml"));
  symlinkSync(root, join(dir, "up"));
  const repo = gitRepo(dir, join(root, "target.git"), "file:///none", "tok", process.env);
  expect(repo.readFile("run/test-changes.md")).toBe("why");
  expect(repo.readFile("missing.md")).toBeUndefined();
  expect(() => repo.readFile(".factory.yml")).toThrow(/Refused/);
  expect(() => repo.readFile("up/secret.txt")).toThrow(/Refused/);
  expect(() => repo.readFile("../secret.txt")).toThrow(/Refused/);
});

test("only the root run/ dir is left out of the change; src/run/ is code", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-exclude-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", process.env);
  await repo.clone("master");
  expect(existsSync(join(dir, "run/proof"))).toBe(true); // the clone gives the agent run/proof/ for its notes and proof
  mkdirSync(join(dir, "src/run"), { recursive: true });
  writeFileSync(join(dir, "run/test-changes.md"), "why\n");
  writeFileSync(join(dir, "src/run/job.ts"), "export {};\n");
  const d = await repo.diff();
  expect(d.numstat).toContain("src/run/job.ts");
  expect(d.numstat).not.toContain("test-changes.md");
});

// Review Focus 1: the model gets only plain files from inside the clone, and small ones.
test("readBytes returns plain small files and undefined for everything else", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-bytes-"));
  const dir = join(root, "target");
  mkdirSync(join(dir, "run/proof"), { recursive: true });
  writeFileSync(join(root, "outside.png"), "PNGDATA12");
  symlinkSync(join(root, "outside.png"), join(dir, "run/proof/after-a.png"));
  writeFileSync(join(dir, "run/proof/plain.png"), "123456789");
  const repo = gitRepo(dir, join(root, "target.git"), "file:///none", "tok", process.env);
  const MAX = 1000;
  expect(repo.readBytes("run/proof/after-a.png", MAX)).toBeUndefined();
  expect(repo.readBytes("../outside.png", MAX)).toBeUndefined();
  expect(repo.readBytes("run/proof/plain.png", MAX)).toEqual(Buffer.from("123456789"));
  expect(repo.readBytes("run/proof/plain.png", 4)).toBeUndefined();
  expect(repo.readBytes("run/proof/missing.png", MAX)).toBeUndefined();
});

// The code-owner and repo-local instruction reads use the target's own files. The agent edits the work tree, so they must come from the base commit.
test("readBase returns the committed file, not the edited work tree, and undefined for a missing path", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-base-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  mkdirSync(join(seed, ".factory"));
  writeFileSync(join(seed, ".factory/author.md"), "committed\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", process.env);
  await repo.clone("master");
  writeFileSync(join(dir, ".factory/author.md"), "edited");
  expect(await repo.readBase(".factory/author.md")).toBe("committed\n");
  expect(await repo.readBase("missing.md")).toBeUndefined();
  expect(await repo.readBase(".factory/missing.md")).toBeUndefined();
});

// A translated git says "Pfad ... existiert nicht". A stand-in git speaks German unless it is asked for the C locale.
test("readBase says undefined for a missing file whatever the language of git", async () => {
  const bin = mkdtempSync(join(tmpdir(), "repo-lang-"));
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ "$LC_ALL" = C ]; then echo "fatal: path 'x' does not exist in 'HEAD'"; else echo "fatal: Pfad 'x' existiert nicht in 'HEAD'"; fi\nexit 128\n`);
  chmodSync(join(bin, "git"), 0o755);
  const repo = gitRepo(bin, join(bin, "t.git"), "file:///none", "tok", { PATH: `${bin}:${process.env.PATH}`, LANG: "de_DE.UTF-8" });
  expect(await repo.readBase("x")).toBeUndefined();
});

// GitHub sometimes answers a push with its own server error. The same force push is safe to send again.
test("a push the server failed with its own error is tried again; a refused push is not", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-push-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "one\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  // Each push fails while a "fail-N" file is left: the first N pushes fail with the message in it.
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *" push "*) for f in "${root}"/fail-*; do [ -e "$f" ] && { cat "$f" >&2; rm "$f"; exit 1; }; done ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const repo = gitRepo(join(root, "run/target"), join(root, "run/target.git"), `file://${server}`, "tok", { ...process.env, PATH: `${bin}:${process.env.PATH}` }, 0);
  await repo.clone("master");
  writeFileSync(join(root, "run/target/a.txt"), "two\n");
  writeFileSync(join(root, "fail-1"), "remote: fatal error in commit_refs_rules\n");
  const sha = await repo.commitAndPush("factory/8-test", "change");
  expect(git(server, "rev-parse", "refs/heads/factory/8-test")).toBe(sha);
  writeFileSync(join(root, "fail-2"), "! [remote rejected] (protected branch hook declined)\n");
  await expect(repo.commitAndPush("factory/8-test", "again")).rejects.toThrow("protected branch");
});

// A conflict round: the base branch moved after the clone. The factory merges it into the work tree and leaves the markers for the author.
test("mergeBase merges the moved base branch into the work tree, lists the conflicted files, and the next push sits on the new base", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  const seed = join(root, "seed");
  const commit = (msg: string) => (git(seed, "add", "."), git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg));
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "a\nb\nc\n");
  writeFileSync(join(seed, "same.txt"), "1\n");
  commit("base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  // The runner image has Debian's git 2.39, which has no `merge-tree --merge-base` (2.40). This git refuses it the same way.
  const bin = join(root, "bin");
  mkdirSync(bin);
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *--merge-base*) echo "error: unknown option merge-base" >&2; exit 129 ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", { ...process.env, PATH: `${bin}:${process.env.PATH}` });
  await repo.clone("master");
  writeFileSync(join(dir, "a.txt"), "a\nMINE\nc\n");
  writeFileSync(join(dir, "mine.txt"), "new\n");
  // The base branch moves on the server: one line clashes, one new file does not.
  writeFileSync(join(seed, "a.txt"), "a\nTHEIRS\nc\n");
  writeFileSync(join(seed, "theirs.txt"), "base\n");
  commit("base moves");
  git(seed, "push", "-q", server, "master");
  const newBase = git(server, "rev-parse", "master");
  expect(await repo.mergeBase("master")).toEqual(["a.txt"]);
  const a = execFileSync("cat", [join(dir, "a.txt")], { encoding: "utf8" });
  expect(a).toMatch(/<<<<<<<[^\n]*\nMINE\n=======\nTHEIRS\n>>>>>>>/);
  expect(existsSync(join(dir, "theirs.txt")) && existsSync(join(dir, "mine.txt"))).toBe(true);
  // The author resolves; the diff and the push are against the new base.
  writeFileSync(join(dir, "a.txt"), "a\nMINE\nTHEIRS\nc\n");
  expect((await repo.diff()).numstat).not.toContain("theirs.txt");
  const sha = await repo.commitAndPush("factory/8-test", "change");
  expect(git(server, "rev-parse", `${sha}^`)).toBe(newBase);
});

// A request round merges the base branch every time, also when it has not moved.
test("mergeBase keeps the work tree as it is when the base branch has not moved", async () => {
  const root = mkdtempSync(join(tmpdir(), "repo-test-"));
  const seed = join(root, "seed");
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "a.txt"), "a\n");
  git(seed, "add", ".");
  git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "base");
  const server = join(root, "server.git");
  git(root, "clone", "-q", "--bare", seed, server);
  const dir = join(root, "run/target");
  const repo = gitRepo(dir, join(root, "run/target.git"), `file://${server}`, "tok", process.env);
  await repo.clone("master");
  writeFileSync(join(dir, "a.txt"), "MINE\n");
  writeFileSync(join(dir, "mine.txt"), "new\n");
  expect(await repo.mergeBase("master")).toEqual([]);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("MINE\n");
  expect(readFileSync(join(dir, "mine.txt"), "utf8")).toBe("new\n");
  expect(await repo.readBase("a.txt")).toBe("a\n");
});

// A server repo with a 1 MB file that does not compress, and a way to move its master branch. More than 100 files: git
// unpacks a smaller download into loose objects, which hide a second download of the same files.
function bigServer() {
  const root = mkdtempSync(join(tmpdir(), "repo-big-"));
  const seed = join(root, "seed"), server = join(root, "server.git");
  const commit = (msg: string) => (git(seed, "add", "."), git(seed, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", msg));
  git(root, "init", "-q", "-b", "master", seed);
  writeFileSync(join(seed, "big.bin"), randomBytes(1_000_000));
  for (let i = 0; i < 150; i++) writeFileSync(join(seed, `f${i}.txt`), `${i}\n`);
  writeFileSync(join(seed, "a.txt"), "a\nb\nc\n");
  commit("base");
  git(root, "clone", "-q", "--bare", seed, server);
  const move = (text: string) => (writeFileSync(join(seed, "theirs.txt"), text), commit(text), git(seed, "push", "-q", server, "master"));
  return { root, url: `file://${server}`, server, move };
}
// The bytes of a git dir's own objects, without what it borrows.
const objectBytes = (gitDir: string) => (readdirSync(join(gitDir, "objects"), { recursive: true }) as string[]).map((f) => statSync(join(gitDir, "objects", f))).filter((s) => s.isFile()).reduce((n, s) => n + s.size, 0);

// em-nucleo 170: its git dir held the same 450 MB seven times, once per mergeBase.
test("mergeBase downloads what is new on the base branch, not the whole target again", async () => {
  const { root, url, move } = bigServer();
  const dir = join(root, "run/target"), gitDir = join(root, "run/target.git");
  const repo = gitRepo(dir, gitDir, url, "tok", process.env);
  await repo.clone("master");
  for (const text of ["one", "two", "three"]) {
    move(text);
    expect(await repo.mergeBase("master")).toEqual([]);
    expect(readFileSync(join(dir, "theirs.txt"), "utf8")).toBe(text);
  }
  expect(objectBytes(gitDir)).toBeLessThan(1_500_000);
}, 30_000);

test("with FACTORY_GIT_CACHE every clone borrows from one shared copy, and the diff, the merge and the push still work", async () => {
  const { root, url, server, move } = bigServer();
  const env = { ...process.env, FACTORY_GIT_CACHE: join(root, "cache") };
  const run = (n: string) => ({ dir: join(root, n, "target"), gitDir: join(root, n, "target.git"), repo: gitRepo(join(root, n, "target"), join(root, n, "target.git"), url, "tok", env) });
  // Two runs that start at once make the shared copy once.
  const [a, b] = [run("a"), run("b")];
  await Promise.all([a.repo.clone("master"), b.repo.clone("master")]);
  expect(readdirSync(env.FACTORY_GIT_CACHE)).toHaveLength(1);
  const shared = join(env.FACTORY_GIT_CACHE, readdirSync(env.FACTORY_GIT_CACHE)[0]);
  expect(shared).toMatch(/server-[0-9a-f]{8}\.git$/);
  for (const r of [a, b]) for (const g of [r.gitDir, join(r.dir, ".git")]) expect(objectBytes(g)).toBeLessThan(100_000);
  // The agent's clone still shows one commit, as a clone with no shared copy does.
  expect(git(a.dir, "log", "--oneline").split("\n")).toHaveLength(1);
  // A later run updates it, and gets the new commit.
  move("one");
  const c = run("c");
  await c.repo.clone("master");
  expect(git(shared, "rev-parse", "master")).toBe(git(server, "rev-parse", "master"));
  expect(readFileSync(join(c.dir, "theirs.txt"), "utf8")).toBe("one");
  // The first run goes on: it merges the moved base, and pushes one commit on top of it.
  writeFileSync(join(a.dir, "a.txt"), "a\nMINE\nc\n");
  move("two");
  expect(await a.repo.mergeBase("master")).toEqual([]);
  expect(readFileSync(join(a.dir, "theirs.txt"), "utf8")).toBe("two");
  expect((await a.repo.diff()).numstat.split("\0").filter(Boolean)).toEqual(["1\t1\ta.txt"]);
  const sha = await a.repo.commitAndPush("factory/8-test", "change");
  expect(git(server, "rev-parse", `${sha}^`)).toBe(git(server, "rev-parse", "master"));
  expect(git(server, "fsck", "--connectivity-only")).not.toContain("missing");
  // The shared copy keeps what it has when git cleans it up: a saved run may need an object no branch names any more.
  expect(git(shared, "config", "gc.pruneExpire")).toBe("never");
}, 30_000);

test("a shared copy that cannot be updated or is damaged does not stop the clone, and what a killed run left goes after an hour", async () => {
  const { root, url, move } = bigServer();
  const cache = join(root, "cache");
  const env = { ...process.env, FACTORY_GIT_CACHE: cache };
  const age = (path: string, minutes: number) => utimesSync(path, new Date(Date.now() - minutes * 60_000), new Date(Date.now() - minutes * 60_000));
  const half = (n: string, minutes: number) => (mkdirSync(join(cache, n), { recursive: true }), age(join(cache, n), minutes));
  half("new-old", 90);
  half("new-now", 0);
  await gitRepo(join(root, "a/target"), join(root, "a/target.git"), url, "tok", env).clone("master");
  expect(readdirSync(cache).filter((n) => n.startsWith("new-"))).toEqual(["new-now"]);
  // A killed git left its lock, so no update gets through: the clone still gets the newest commit, from the server.
  const shared = join(cache, readdirSync(cache).find((n) => n.startsWith("server-"))!);
  const lock = join(shared, "refs/heads/master.lock");
  writeFileSync(lock, "");
  half("new-old", 90); // also once there is a shared copy
  move("one");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await gitRepo(join(root, "b/target"), join(root, "b/target.git"), url, "tok", env).clone("master");
    expect(log.mock.calls.flat().join()).toContain("The shared copy of the target was not updated");
    expect(readFileSync(join(root, "b/target/theirs.txt"), "utf8")).toBe("one");
    expect(readdirSync(cache).filter((n) => n.startsWith("new-"))).toEqual(["new-now"]);
    age(lock, 90);
    await gitRepo(join(root, "d/target"), join(root, "d/target.git"), url, "tok", env).clone("master");
    expect(git(shared, "rev-parse", "master")).toBe(git(join(root, "d/target"), "rev-parse", "HEAD"));
    // Damaged: its packs are gone, but it still names the commits. The run downloads the whole target, and borrows nothing.
    for (const f of readdirSync(join(shared, "objects/pack"))) rmSync(join(shared, "objects/pack", f), { force: true });
    log.mockClear();
    const dir = join(root, "e/target");
    await gitRepo(dir, `${dir}.git`, url, "tok", env).clone("master");
    expect(log.mock.calls.flat().join()).toContain("this run downloads the whole target");
    for (const g of [join(dir, ".git"), `${dir}.git`]) expect(existsSync(join(g, "objects/info/alternates"))).toBe(false);
    expect(git(dir, "status", "--short")).toBe("");
  } finally {
    log.mockRestore();
  }
  await expect(gitRepo(join(root, "c/target"), join(root, "c/target.git"), url, "tok", { ...process.env, FACTORY_GIT_CACHE: "cache" }).clone("master")).rejects.toThrow("absolute path");
}, 60_000);

test("a command past its limit is stopped, with the processes it started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-test-"));
  const started = Date.now();
  // The child writes a file after 2 s: if the group kill missed it, the file appears.
  const r = await sh("sh", ["-c", `(sleep 2; touch ${dir}/late) & sleep 30`], dir, { PATH: process.env.PATH }, 300);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(r.code).toBeNull();
  expect(r.out).toContain("stopped after");
  await new Promise((ok) => setTimeout(ok, 2500));
  expect(existsSync(join(dir, "late"))).toBe(false);
});

test("freeListenersIn kills a server the author left listening from inside the clone, and leaves one from elsewhere", async () => {
  // em-nucleo 120: an author's own e2e run left its fake backend and webapp on the e2e ports, and the gate's tests failed 10 times.
  const clone = mkdtempSync(join(tmpdir(), "clone-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  mkdirSync(join(clone, "apps"));
  const listen = (cwd: string) => {
    const server = spawn(process.execPath, ["-e", "require('net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { cwd, detached: true, stdio: ["ignore", "pipe", "ignore"] });
    const up = new Promise<void>((ok) => server.stdout!.once("data", () => ok()));
    const ended = new Promise((ok) => server.on("exit", ok));
    return { server, up, ended };
  };
  const inside = listen(join(clone, "apps"));
  const outside = listen(elsewhere);
  await Promise.all([inside.up, outside.up]);
  try {
    await freeListenersIn(clone);
    await inside.ended;
    expect(inside.server.signalCode).toBe("SIGKILL");
    expect(outside.server.exitCode).toBeNull();
    expect(outside.server.signalCode).toBeNull();
  } finally {
    outside.server.kill("SIGKILL");
    inside.server.kill("SIGKILL");
  }
});

test("freePort kills a server left on the port, with its process group", async () => {
  const server = spawn(process.execPath, ["-e", "require('net').createServer().listen(0, '127.0.0.1', function () { console.log(this.address().port) })"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const port = await new Promise<string>((ok) => server.stdout!.once("data", (d) => ok(String(d).trim())));
  const ended = new Promise((ok) => server.on("exit", ok));
  await freePort(port);
  await ended;
  expect(server.signalCode).toBe("SIGKILL");
});
