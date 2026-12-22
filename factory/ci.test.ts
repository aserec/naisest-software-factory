// Trigger callers can set any CI variable. Every factory job must start node and pnpm through `env -i`
// with a fixed allowlist, so NODE_OPTIONS, npm_config_*, PATH and the like never reach them.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { loadSeams, providerKeys } from "./config";
import { stepIndex } from "./run-events";
import { BUILD_STEPS, STEPS as RUN_STEPS } from "./steps/run";
import { main as watcher } from "./steps/watcher";

const ci = parse(readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8"));
const STEPS = [...RUN_STEPS, "poll", "resume-waiting", "dispatch", "watcher", "improve"];
const PATH = "PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const passed = (name: string) => `${name}="$${name}"`;
const STEP_ENV = [
  "env -i", PATH, "HOME=/root", 'CLAUDE_CONFIG_DIR="$PWD/run/claude-home"', "PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
  ...["CI_SERVER_URL", "CI_PROJECT_ID", "CI_PIPELINE_ID", "CI_PIPELINE_URL", "CI_COMMIT_REF_NAME", "CI_JOB_IMAGE", "CI_PIPELINE_SOURCE", "CI_JOB_ID"].map(passed),
  ...["FACTORY_PIPELINE", "FACTORY_TARGET", "FACTORY_WORK_ITEM_IID", "FACTORY_MR_IID", "FACTORY_BUILD_PIPELINE_ID", "FACTORY_SKIP_APPLY", "FACTORY_SCHEDULE"].map(passed),
  // File variables: only their paths pass.
  ...["TRIGGER_PAYLOAD", "FACTORY_GITLAB_TOKEN", "TEAMS_WEBHOOK_URL", "SLACK_WEBHOOK_URL", "FACTORY_DASHBOARD_TOKEN", "FACTORY_TRIGGER_TOKEN"].map(passed),
  ...providerKeys(loadSeams()).map(passed),
].join(" ");
// The one copy of the allowlist: a shell function in .factory's before_script, which every step's script calls.
const FACTORY_ENV = `factory_env() { ${STEP_ENV} "$@"; }`;
const INSTALL = `env -i ${PATH} HOME=/root CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm install --frozen-lockfile --filter software-factory`;

test("no pipeline starts until FACTORY_RUNNER says a factory runner exists", () => {
  expect(ci.workflow.rules).toEqual([{ if: "$FACTORY_RUNNER" }]);
});

test("every factory job starts its step through the env -i allowlist", () => {
  const jobs = Object.keys(ci).filter((k) => !k.startsWith(".") && ["build", "finish", "factory"].some((t) => ci[k]?.extends === `.${t}`));
  expect(jobs.sort()).toEqual([...STEPS].sort());
  expect(ci[".factory"].before_script).toEqual([INSTALL, FACTORY_ENV]);
  expect(ci[".factory"].variables).toBeUndefined();
  for (const job of jobs) {
    expect(ci[job].before_script, job).toBeUndefined();
    expect(ci[job].script, job).toEqual([`factory_env node --import tsx factory/steps/${job}.ts`]);
  }
  // No job keeps an inline copy of the allowlist, and every provider key passes through the shared one.
  const text = readFileSync(new URL("../.gitlab-ci.yml", import.meta.url), "utf8");
  for (const key of providerKeys(loadSeams())) expect(text.split(passed(key)).length - 1, key).toBe(1);
  expect(text.split("env -i PATH=").length - 1).toBe(2); // the install line and factory_env
});

test("every target names the .factory image, the runner image with Chromium", () => {
  const image = ci[".factory"].image as string;
  expect(image).toMatch(/\/ceresa\/software-factory\/job[:@]/);
  // The samples, and the local targets of this machine when it has some.
  for (const dir of ["../targets/", "./fixtures/targets/"]) {
    for (const f of readdirSync(new URL(dir, import.meta.url)).filter((f) => f.endsWith(".yml"))) {
      expect(parse(readFileSync(new URL(`${dir}${f}`, import.meta.url), "utf8")).jobImage, f).toBe(image);
    }
  }
});

// The step order lives in STEPS. The CI stages and local-run.sh copy it and must not drift.
test(".gitlab-ci.yml and local-run.sh run the steps in the order of STEPS", () => {
  expect((ci.stages as string[]).filter((s) => stepIndex(s) >= 0)).toEqual(RUN_STEPS);
  for (const step of RUN_STEPS) expect(ci[step].stage, step).toBe(step);
  const local = readFileSync(new URL("../local-run.sh", import.meta.url), "utf8");
  expect(/^steps=\((.*)\)$/m.exec(local)?.[1].split(" ")).toEqual(BUILD_STEPS);
});

// A round's event step restores the earlier run's run/, its run-id file too. The run's own number must win before any later step,
// or a resume after a failed step would save over the earlier run that the change still names.
test("local-run.sh writes its own run number again right after the event step", () => {
  const local = readFileSync(new URL("../local-run.sh", import.meta.url), "utf8");
  const loop = local.slice(local.indexOf('for step in "${steps[@]}"'));
  expect(loop).toMatch(/\[ "\$step" != event \] \|\| echo "\$run_id" > run\/run-id/);
});

// A round the event step did not start (no request, an injection, a stale build) saves only its record. Marked ok, it would be the
// ticket's newest finished build run, and pruneRuns would delete the build run the change still names. The worker marks ok only
// after the decision step ran; local-run.sh must too.
test("local-run.sh marks a run ok only when its last step was decision", () => {
  const local = readFileSync(new URL("../local-run.sh", import.meta.url), "utf8");
  const tail = local.slice(local.indexOf("prune_runs()"));
  const ok = tail.indexOf('touch "$runs/$run_id/ok"');
  expect(ok).toBeGreaterThan(0);
  expect(tail.slice(0, ok)).toMatch(/\[ "\$last" = decision \] \|\| exit 0\n$/);
});

// em-nucleo has its Python in apps/backend and its webapp in apps/webapp. A pattern for the target's top folder kept that .venv, whose
// scripts name the slot it was made in, and 300 MB of build output a run. Only on a Mac: a CI image may have no rsync.
test.skipIf(process.platform !== "darwin")("local-run.sh saves a run without the .venv and the .next of any folder of the target", () => {
  const local = readFileSync(new URL("../local-run.sh", import.meta.url), "utf8");
  const save = /^rsync .*$/m.exec(local)?.[0] ?? "";
  const dir = mkdtempSync(join(tmpdir(), "save-"));
  for (const d of ["src", ".venv/bin", "apps/backend/app", "apps/backend/.venv/bin", "apps/webapp/src", "apps/webapp/.next/server"]) mkdirSync(join(dir, "run/target", d), { recursive: true });
  mkdirSync(join(dir, "runs/7"), { recursive: true });
  execFileSync("bash", ["-euo", "pipefail", "-c", save], { cwd: dir, env: { PATH: "/usr/bin:/bin", runs: join(dir, "runs"), run_id: "7" } });
  expect(readdirSync(join(dir, "runs/7/run/target"), { recursive: true, encoding: "utf8" }).sort()).toEqual(["apps", "apps/backend", "apps/backend/app", "apps/webapp", "apps/webapp/src", "src"]);
});

// The store moved out of .cache. Its 3.9 GB of packages go with it, and the old one stays for a run that started before.
test.skipIf(process.platform !== "darwin")("local-run.sh fills the pnpm store once, from the one it had in .cache or else from the Mac's own", () => {
  const local = readFileSync(new URL("../local-run.sh", import.meta.url), "utf8");
  const end = 'mkdir -p "$store"\n';
  const block = local.slice(local.indexOf("\nstore="), local.indexOf(`\n${end}`) + 1 + end.length);
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const root = join(home, "factory"), shared = join(home, ".local/share/software-factory");
  const fill = () => execFileSync("bash", ["-euo", "pipefail", "-c", block], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home, root } });
  const put = (dir: string, name: string) => { mkdirSync(join(dir, "v11"), { recursive: true }); writeFileSync(join(dir, "v11", name), name); };
  put(join(home, "Library/pnpm/store"), "own");
  put(join(root, ".cache/pnpm-store"), "earlier");
  expect(fill()).toContain("copying the pnpm store");
  expect(readdirSync(join(shared, "pnpm-store/v11"))).toEqual(["earlier"]);
  expect(readdirSync(shared)).toEqual(["pnpm-store"]); // no half-made clone left
  expect(existsSync(join(root, ".cache/pnpm-store/v11/earlier"))).toBe(true);
  put(join(root, ".cache/pnpm-store"), "later");
  expect(fill()).toBe("");
  expect(readdirSync(join(shared, "pnpm-store/v11"))).toEqual(["earlier"]);
});

// The whole script, in a factory of its own under a HOME that has the Mac's own pnpm store and no shared one. Its `node` passes every step.
// `bin`: more commands that stand in for the Mac's.
function firstRun(bin: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const put = (path: string, text: string, mode?: number) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), text, { mode }); };
  put("factory/local-run.sh", readFileSync(new URL("../local-run.sh", import.meta.url), "utf8"));
  put("factory/targets/t.yml", "");
  put("Library/pnpm/store/v11/own", "");
  for (const [name, body] of Object.entries({ node: "exit 0", ...bin })) put(`bin/${name}`, `#!/bin/sh\n${body}\n`, 0o755);
  const out = execFileSync("bash", [join(home, "factory/local-run.sh"), "100"], {
    encoding: "utf8",
    env: { PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home, FACTORY_TARGET: "t", GL_TOKEN: "x", FACTORY_DASHBOARD_TOKEN: "x" },
  });
  return { steps: [...out.matchAll(/^== (\S+)$/gm)].map((m) => m[1]), shared: join(home, ".local/share/software-factory") };
}

// The copy's loop took the name of the variable that holds the step to start from, so the run looked for a step called like the store: em-nucleo 100.
test.skipIf(process.platform !== "darwin")("local-run.sh runs every step in the run that fills the pnpm store", () => {
  const { steps, shared } = firstRun();
  expect(readdirSync(join(shared, "pnpm-store/v11"))).toEqual(["own"]);
  expect(steps).toEqual(BUILD_STEPS);
});

// Two slots start at once, and the other one's store gets its name just before this one's: em-nucleo 123.
test.skipIf(process.platform !== "darwin")("local-run.sh goes on with the pnpm store another slot filled first, and leaves no clone of its own", () => {
  const { steps, shared } = firstRun({ mv: 'v11="$HOME/.local/share/software-factory/pnpm-store/v11"; mkdir -p "$v11" && touch "$v11/other" && exec /bin/mv "$@"' });
  expect(steps).toEqual(BUILD_STEPS);
  expect(readdirSync(shared)).toEqual(["pnpm-store"]);
  expect(readdirSync(join(shared, "pnpm-store/v11"))).toEqual(["other"]);
});

test("the allowlist drops NODE_OPTIONS, npm_config_* and the job PATH", () => {
  const out = execFileSync("bash", ["-c", `${FACTORY_ENV}\nfactory_env /usr/bin/env`], {
    encoding: "utf8",
    env: { PATH: "/evil:/usr/bin:/bin", NODE_OPTIONS: "--require /evil.js", npm_config_registry: "https://evil", FACTORY_HOOKS_DIR: "/evil", PLAYWRIGHT_BROWSERS_PATH: "/evil", FACTORY_TARGET: "gitlab_sample", FACTORY_MR_IID: "5" },
  });
  const env = Object.fromEntries(out.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  expect(env.PATH).toBe(PATH.slice(5));
  expect(env).toMatchObject({ PLAYWRIGHT_BROWSERS_PATH: "/ms-playwright", FACTORY_TARGET: "gitlab_sample", FACTORY_MR_IID: "5" });
  for (const k of ["NODE_OPTIONS", "npm_config_registry", "FACTORY_HOOKS_DIR"]) expect(env[k]).toBeUndefined();
});

test("the poll, retry and improve jobs run only in their own scheduled pipeline", () => {
  expect(ci.poll.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "schedule" && $FACTORY_SCHEDULE == "poll"' }]);
  expect(ci["resume-waiting"].rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "schedule" && $FACTORY_SCHEDULE == "retry"' }]);
  expect(ci.improve.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "schedule" && $FACTORY_SCHEDULE == "improve"' }]);
  expect(ci.dispatch.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "trigger" && $FACTORY_PIPELINE == "dispatch"' }]);
  expect(ci.dispatch.resource_group).toBe("dispatch-$FACTORY_TARGET");
  expect(ci.smoke.rules[0].if).toContain('$CI_PIPELINE_SOURCE != "schedule"');
});

test("the smoke job type-checks before it runs the tests", () => {
  expect(ci.smoke.script).toEqual(["corepack enable", "pnpm install --frozen-lockfile --filter software-factory", "pnpm tsc --noEmit", "pnpm vitest run"]);
});

test("the dashboard job runs in the same pipelines as smoke and installs the whole workspace", () => {
  expect(ci["dashboard-test"].rules).toEqual(ci.smoke.rules);
  expect(ci["dashboard-test"].script).toEqual([
    "corepack enable",
    "pnpm install --frozen-lockfile",
    "pnpm --filter factory-dashboard typecheck",
    "pnpm --filter factory-dashboard test",
    "pnpm --filter factory-dashboard build",
  ]);
});

test("the dashboard e2e job uses the Playwright image of the pinned @playwright/test version", () => {
  const pinned = JSON.parse(readFileSync("dashboard/package.json", "utf8")).devDependencies["@playwright/test"];
  expect(ci["dashboard-e2e"].image).toBe(`mcr.microsoft.com/playwright:v${pinned}-noble`);
  expect(ci["dashboard-e2e"].rules).toEqual(ci.smoke.rules);
});

test("the job image builds only on a push to main", () => {
  expect(ci["job-image"].rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH', changes: ["runner/Dockerfile"] }]);
});

test("the real contract job runs only when started by hand from a web pipeline", () => {
  expect(ci["contract-real"].rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "web"', when: "manual" }]);
});

test("the watcher runs only from a pipeline started by hand", async () => {
  expect(ci.watcher.rules).toEqual([{ if: '$CI_PIPELINE_SOURCE == "web" && $FACTORY_SCHEDULE == "watch"', when: "manual" }]);
  expect(ci.watcher.stage).toBe("test");
  // With logSource files, main refuses any other pipeline before it reads a secret.
  await expect(watcher({ FACTORY_SCHEDULE: "watch", CI_PIPELINE_SOURCE: "schedule" })).rejects.toThrow(/started by hand/);
  // From a web pipeline it goes on to build the context.
  await expect(watcher({ FACTORY_SCHEDULE: "watch", CI_PIPELINE_SOURCE: "web" })).rejects.toThrow(/is not set/);
});

test("the dashboard deploys only on a push to main that changes what its image holds", () => {
  const job = ci["deploy-dashboard"];
  expect(job.rules).toEqual([{
    if: '$CI_PIPELINE_SOURCE == "push" && $CI_COMMIT_BRANCH == "main" && $DASHBOARD_HOST',
    changes: ["dashboard/**", "factory/run-events.ts", "deploy/**", "targets/**", "pnpm-lock.yaml"],
  }]);
  expect(job.resource_group).toBe("dashboard-deploy");
  expect(job.environment).toEqual({ name: "dashboard" });
  expect(job.script.at(-1)).toContain("ssh -i \"$DASHBOARD_DEPLOY_KEY\" -o StrictHostKeyChecking=yes -o UserKnownHostsFile=\"$DASHBOARD_KNOWN_HOSTS\" ");
});

