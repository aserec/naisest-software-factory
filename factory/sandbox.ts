// The sandbox rules shared by the agent and by install and gate commands.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTarget } from "./config";
import { DEFAULT_PORT } from "./factory-file";
import { HARNESS_HOMES, type Harness } from "./seams";

// Absolute paths in the factory checkout. Never relative to the agent cwd, which is the target clone.
export const SANDBOX_RULES_PATH = fileURLToPath(new URL("./sandbox-rules.json", import.meta.url));
const RULES = JSON.parse(readFileSync(SANDBOX_RULES_PATH, "utf8"));
export const ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

// The target's testEnv for the commands the gate and the author run, with {ticket} replaced by the ticket and {port} by the
// run's own port, as in .factory.yml. A target whose tests start servers gives each its port with a digit in front (1{port}).
// Local runs share the Mac's services: ticket 123's tests got the Postgres test database that ticket 116's branch had
// migrated, and every database test failed on an unknown alembic revision. A database per ticket keeps branches apart.
// ponytail: the per-ticket databases stay on the Mac; drop them by hand if they pile up.
export function testEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  if (!env.FACTORY_TARGET) return {};
  const vars = loadTarget(env.FACTORY_TARGET).testEnv ?? {};
  return Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v.replaceAll("{ticket}", env.FACTORY_WORK_ITEM_IID || "none").replaceAll("{port}", env.FACTORY_PORT || DEFAULT_PORT)]));
}

// A local run's Corepack cache: the Mac's own, read-only. Every sandbox gets a throwaway HOME, and Corepack cannot download
// a pnpm binary through the sandbox's proxy ("fetch failed"), so a target with packageManager pnpm@N failed its install (ticket 457).
// ponytail: the target's pnpm version must already be in this cache; run `corepack install` in the target on the Mac if not.
// CI (no FACTORY_PNPM_STORE) keeps Corepack's own cache under the sandbox HOME.
export const localCorepackHome = (env: NodeJS.ProcessEnv): string | undefined =>
  env.FACTORY_PNPM_STORE && env.HOME ? (env.COREPACK_HOME ?? join(env.HOME, ".cache/node/corepack")) : undefined;

// A harness's home and session dir for one run, next to the clone.
export const harnessHome = (h: Harness, cwd: string) => join(dirname(cwd), h.home);

// What no sandboxed command (agent Bash, install, gate) may read: /proc (from sandbox-rules.json), the factory checkout's .git (it may hold
// CI_JOB_TOKEN in its remote URL), the secret file dirs <ROOT>/.cache/tmp and the GitLab runner's <project dir>.tmp, every harness home (sessions and config).
// local-factory.sh runs each parallel run in <ROOT>/slots/<slot>: a run there may not read the other slots' harness homes either.
export const SLOTS_DIR = join(ROOT, "slots");
const slotRuns = (cwd: string, slots: string) => {
  if (!cwd.startsWith(slots + "/")) return [];
  try { return readdirSync(slots).map((s) => join(slots, s, "run")); } catch { return []; }
};
export const sandboxDenyRead = (cwd: string, slots = SLOTS_DIR) => [...RULES.filesystem.denyRead, `${ROOT}/.git`, `${ROOT}/.cache/tmp`, `${ROOT}.tmp`,
  ...[dirname(cwd), ...slotRuns(cwd, slots)].flatMap((run) => Object.values(HARNESS_HOMES).map((h) => join(run, h)))];

// The shared git copy a local run's clone borrows from (sharedRepo in repo.ts): without the read every git command in the
// clone fails. Read from the factory's own git dir next to the clone, which no agent can write, and never from the clone's .git.
export const borrowedGit = (cwd: string): string[] => {
  try { return [dirname(readFileSync(`${cwd}.git/objects/info/alternates`, "utf8").trim())]; } catch { return []; }
};

// The clone is <ROOT>/run/target. With blockReadsOutsideWorkingDirectories, a tool that looks for config up the tree
// (browserslist in a vite build, tsconfig) gets EPERM on ROOT's files and fails. So the agent may read ROOT, but not what
// git ignores there: .env files, certificates, .cache (the dashboard db), deploy/runner. run/ and slots/ hold the clones.
// These denies win over an allowRead inside them, so what an agent must read (pnpm store, shared git copy) is outside the checkout.
// ponytail: a checkout without git (a factory image) gets no ROOT read, as before; add a fixed list if one needs it.
export function rootReads(root = ROOT): { allowRead: string[]; denyRead: string[] } {
  let ignored: string[];
  try {
    ignored = execFileSync("git", ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } }).split("\n");
  } catch {
    return { allowRead: [], denyRead: [] };
  }
  const deny = ignored.filter((p) => p && p !== "run/" && p !== "slots/" && !p.endsWith("node_modules/")).map((p) => join(root, p).replace(/\/$/, ""));
  return { allowRead: [root], denyRead: deny };
}
