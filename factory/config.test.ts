import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { checkHardRules } from "./rules";
import { checkDashboardUrl, loadRouter, loadSeams, loadTarget, modelChoice, parseFactoryFile, providerKeys } from "./config";

const real = (name: string) => readFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), "utf8");
// The real file with one text replaced, in a temp dir.
const edited = (name: string, from: string | RegExp, to: string) => {
  const text = real(name);
  if (!(typeof from === "string" ? text.includes(from) : from.test(text))) throw new Error(`test setup: ${from} not found in ${name}`);
  const path = join(mkdtempSync(join(tmpdir(), "config-")), name);
  writeFileSync(path, text.replace(from, to));
  return path;
};

test("router.yml gives the spec's models and bump", () => {
  const r = loadRouter();
  expect(r.low).toMatchObject({ author: { harness: "claude-code", provider: "team-plan", model: "claude-sonnet-5-6", effort: "high" }, reviewer: { harness: "claude-code", provider: "team-plan", model: "claude-opus-5-6", effort: "medium" }, mayAutoMerge: true });
  expect(r.high).toMatchObject({ author: { model: "claude-sonnet-5-6", effort: "xhigh" }, reviewer: { model: "claude-opus-5-6", effort: "high" }, mayAutoMerge: false });
  expect(r.writer).toMatchObject({ harness: "claude-code", provider: "team-plan", model: "claude-sonnet-5-6", effort: "high" });
  expect(r.effortBump).toBe(8);
});
test("seams.yml picks the GitLab, local CI, model judge and console adapters and gives the providers to the harness", () => {
  const s = loadSeams();
  expect(s).toMatchObject({ tracker: "gitlab", codeHost: "gitlab", ci: "local", judge: "jev-celeris", chat: "slack", logSource: "files", dashboard: "http" });
  expect(modelChoice(loadRouter().low.reviewer, s)).toEqual({
    provider: { name: "team-plan", api: "anthropic", keyEnv: "CLAUDE_CODE_OAUTH_TOKEN", onlyHarness: "claude-code", models: { "claude-sonnet-5-6": "sonnet", "claude-opus-5-6": "opus", "claude-sonnet-5-5": "sonnet", "claude-opus-5-5": "opus" }, images: ["claude-sonnet-5-6", "claude-opus-5-6", "claude-sonnet-5-5", "claude-opus-5-5"] },
    model: "claude-opus-5-6",
    effort: "medium",
  });
});
test("a role with an unknown provider or a model its provider does not list is refused", () => {
  expect(() => loadRouter(edited("router.yml", "reviewer: { harness: claude-code, provider: team-plan", "reviewer: { harness: claude-code, provider: openrouter"))).toThrow("router.yml low.reviewer: unknown provider openrouter");
  expect(() => loadRouter(edited("router.yml", /(high:[\s\S]*?reviewer: [^}]*model: )claude-opus-5-6/, "$1gpt-9"))).toThrow("router.yml high.reviewer: provider team-plan has no model gpt-9");
  expect(() => loadRouter(edited("router.yml", "writer: { harness: claude-code, provider: team-plan, model: claude-sonnet-5-6", "writer: { harness: claude-code, provider: team-plan, model: nope"))).toThrow("router.yml writer: provider team-plan has no model nope");
});
test("a harness that cannot use the provider's api is refused", () => {
  expect(() => loadRouter(edited("router.yml", "reviewer: { harness: claude-code, provider: team-plan, model: claude-opus-5-6", "reviewer: { harness: claude-code, provider: tensorx, model: z-ai/glm-5.3-flash"))).toThrow("router.yml low.reviewer: harness claude-code cannot use the openai api of provider tensorx");
});
test("a provider with onlyHarness serves only that harness, and never the judge", () => {
  expect(() => loadRouter(edited("router.yml", "reviewer: { harness: claude-code, provider: team-plan", "reviewer: { harness: pi, provider: team-plan"))).toThrow("router.yml low.reviewer: provider team-plan works only with harness claude-code");
  expect(() => loadSeams(edited("seams.yml", "judgeModel: { provider: tensorx, model: deepseek/deepseek-v4.1-flash-1017 }", "judgeModel: { provider: team-plan, model: claude-sonnet-5-6 }"))).toThrow("seams.yml judgeModel: provider team-plan works only with harness claude-code");
  expect(() => loadSeams(edited("seams.yml", "judgeModel: { provider: tensorx, model: deepseek/deepseek-v4.1-flash-1017 }", "judgeModel: { provider: tensorx, model: nope }"))).toThrow("seams.yml judgeModel: provider tensorx has no model nope");
  expect(() => loadSeams(edited("seams.yml", "chatModel: { provider: tensorx, model: deepseek/deepseek-v4.1-flash-1017 }", "chatModel: { provider: team-plan, model: claude-sonnet-5-6 }"))).toThrow("seams.yml chatModel: provider team-plan works only with harness claude-code");
  const seams = loadSeams();
  const pinned = { ...seams, providers: { ...seams.providers, tensorx: { ...seams.providers.tensorx, onlyHarness: "pi" as const } } };
  expect(() => loadRouter(undefined, pinned)).not.toThrow();
  expect(() => loadSeams(edited("seams.yml", "keyEnv: TENSORX_API_KEY,", "keyEnv: TENSORX_API_KEY, onlyHarness: pi,"))).toThrow("seams.yml judgeModel: provider tensorx works only with harness pi");
});
test("router.yml may set max effort, and an unknown effort is refused", () => {
  expect(loadRouter(edited("router.yml", "model: claude-sonnet-5-6, effort: xhigh", "model: claude-sonnet-5-6, effort: max")).high.author.effort).toBe("max");
  expect(() => loadRouter(edited("router.yml", "model: claude-sonnet-5-6, effort: xhigh", "model: claude-sonnet-5-6, effort: ultra"))).toThrow(/high\.author\.effort/);
});
test("one row's author and reviewer may share a model family only at different efforts", () => {
  expect(() => loadRouter()).not.toThrow();
  expect(() => loadRouter(edited("router.yml", "model: claude-sonnet-5-6, effort: high", "model: claude-opus-5-6, effort: medium"))).toThrow("router.yml low: author and reviewer are both family opus at effort medium");
});
test("gitlabUrl comes from seams.yml and must be https", () => {
  expect(loadSeams(edited("seams.yml", /^gitlabUrl: .*$/m, "gitlabUrl: https://gitlab.example.com")).gitlabUrl).toBe("https://gitlab.example.com");
  expect(() => loadSeams(edited("seams.yml", /^gitlabUrl: .*$/m, "gitlabUrl: http://gitlab.example.com"))).toThrow(/gitlabUrl must be an https/);
});

test("a seams.yml field of the wrong shape names the field", () => {
  expect(() => loadSeams(edited("seams.yml", "api: openai", "api: grpc"))).toThrow(/seams\.yml: providers\.tensorx\.api/);
});
test("an images entry must name a model of the provider", () => {
  expect(() => loadSeams(edited("seams.yml", "z-ai/glm-5.3-flash: glm },", "z-ai/glm-5.3-flash: glm }, images: [nope],"))).toThrow("seams.yml providers.tensorx.images: model nope is not in models");
  expect(() => loadSeams(edited("seams.yml", "prices: { deepseek/deepseek-v4.1-flash-1017:", "prices: { nope:"))).toThrow("seams.yml providers.tensorx.prices: model nope is not in models");
});
test("gitlab_sample target has no line limit and has the protected paths", () => {
  const t = loadTarget("gitlab_sample", { defaultApprover: "approver" });
  expect(t.maxChangedLines).toBeUndefined();
  expect(t.protectedPaths).toEqual(expect.arrayContaining([".gitlab-ci.yml", ".factory.yml", "CLAUDE.md", "AGENTS.md", ".claude/**", ".agents/**", "**/Dockerfile*", "**/.gitattributes"]));
});
test("every target protects .factory/**, even one that lists no protectedPaths", () => {
  const t = loadTarget("gitlab_sample", { defaultApprover: "approver", protectedPaths: undefined });
  expect(checkHardRules([{ oldPath: ".factory/author.md", newPath: ".factory/author.md", added: 1, removed: 0, binary: false }], "", t, true).find((r) => r.rule === "protected-path")!.passed).toBe(false);
  expect(loadTarget("gitlab_sample", { defaultApprover: "approver", protectedPaths: ["a/**"] }).protectedPaths).toEqual(["a/**", ".factory/**"]);
});
test(".factory.yml without build is rejected", () => {
  expect(() => parseFactoryFile("lint: pnpm lint\ntest: pnpm test")).toThrow(/build/);
});
test(".factory.yml without install is rejected", () => {
  expect(() => parseFactoryFile("lint: pnpm lint\ntest: pnpm test\nbuild: pnpm build")).toThrow(/install/);
  expect(parseFactoryFile("install: pnpm install --frozen-lockfile\nlint: a\ntest: b\nbuild: c").install).toBe("pnpm install --frozen-lockfile");
});
test("a target with a REPLACE_WITH_ placeholder is refused with a clear error", () => {
  expect(() => loadTarget("gitlab_sample", { defaultApprover: "REPLACE_WITH_GITLAB_USERNAME" })).toThrow(/targets\/gitlab_sample\.yml: defaultApprover is still a placeholder/);
  expect(loadTarget("gitlab_sample", { defaultApprover: "kirill" }).defaultApprover).toBe("kirill");
});

const BASE = "install: i\nlint: l\ntest: t\nbuild: b\n";
test("preview and previewUrl go together and previewUrl is a URL", () => {
  expect(() => parseFactoryFile(BASE + "preview: pnpm dev\n")).toThrow(/preview and previewUrl go together/);
  expect(() => parseFactoryFile(BASE + "previewUrl: http://localhost:3000\n")).toThrow(/preview and previewUrl go together/);
  expect(() => parseFactoryFile(BASE + "preview: pnpm dev\npreviewUrl: not-a-url\n")).toThrow();
  expect(parseFactoryFile(BASE + "preview: pnpm dev\npreviewUrl: http://localhost:3000\n")).toMatchObject({ preview: "pnpm dev", previewUrl: "http://localhost:3000" });
});
test("resolve and resolveTest go together, so nothing that resolve wrote goes unchecked", () => {
  expect(() => parseFactoryFile(BASE + "resolve: make resolve\n")).toThrow(/resolve and resolveTest go together/);
  expect(() => parseFactoryFile(BASE + "resolveTest: make test\n")).toThrow(/resolve and resolveTest go together/);
  expect(parseFactoryFile(BASE + "resolve: make resolve\nresolveTest: make test\n")).toMatchObject({ resolve: "make resolve", resolveTest: "make test" });
});
test("previewUrl may hold {port}, the run's own port", () => {
  expect(parseFactoryFile(BASE + "preview: pnpm dev --port {port}\npreviewUrl: http://127.0.0.1:{port}/es\n").previewUrl).toBe("http://127.0.0.1:{port}/es");
  expect(() => parseFactoryFile(BASE + "preview: pnpm dev\npreviewUrl: not-a-url-{port}\n")).toThrow();
});
test("a target names its base branch; a missing or empty one is refused", () => {
  expect(loadTarget("gitlab_sample").baseBranch).toBe("develop");
  expect(() => loadTarget("gitlab_sample", { baseBranch: "" })).toThrow(/targets\/gitlab_sample\.yml: baseBranch/);
  expect(() => loadTarget("gitlab_sample", { baseBranch: undefined })).toThrow(/baseBranch Required/);
});
// Sets dashboardUrl itself, so these tests hold whatever the committed seams.yml says.
const withUrl = (url: string) => edited("seams.yml", /^dashboardUrl: .*$/m, `dashboardUrl: ${url}`);
test("a dashboardUrl that is still a placeholder is refused when the context is built, not when seams.yml loads", () => {
  for (const placeholder of ["REPLACE_WITH_DASHBOARD_URL", "REPLACE_WITH_URL"]) {
    const seams = loadSeams(withUrl(placeholder));
    expect(() => checkDashboardUrl(seams)).toThrow(/dashboardUrl is still a placeholder/);
  }
  expect(checkDashboardUrl(loadSeams(withUrl("https://factory.example.com")))).toBe("https://factory.example.com");
});
test("FACTORY_DASHBOARD_URL replaces dashboardUrl outside GitLab CI only, and gets the same checks", () => {
  const seams = loadSeams(withUrl("https://factory.example.com"));
  expect(checkDashboardUrl(seams, { FACTORY_DASHBOARD_URL: "https://localhost:3000" })).toBe("https://localhost:3000");
  expect(checkDashboardUrl(seams, { FACTORY_DASHBOARD_URL: "https://evil.example", GITLAB_CI: "true" })).toBe("https://factory.example.com");
  expect(() => checkDashboardUrl(seams, { FACTORY_DASHBOARD_URL: "http://localhost:3000" })).toThrow(/must be an https/);
});
test("a dashboardUrl that is not an https address is refused, so the token never goes in clear", () => {
  for (const bad of ["http://factory.example.com", "factory.example.com", "ftp://factory.example.com"]) {
    expect(() => checkDashboardUrl(loadSeams(withUrl(bad))), bad).toThrow(/dashboardUrl must be an https/);
  }
});
test("a target may set stuckMinutes, and a zero or negative value is refused", () => {
  expect(loadTarget("gitlab_sample", { defaultApprover: "kirill", stuckMinutes: { verify: 30 } }).stuckMinutes).toEqual({ verify: 30 });
  expect(() => loadTarget("gitlab_sample", { defaultApprover: "kirill", stuckMinutes: { verify: 0 } })).toThrow(/stuckMinutes/);
});

test("providerKeys lists every provider key once, then the Jev key", () => {
  const seams = loadSeams();
  const twice = { ...seams, providers: { ...seams.providers, again: { ...seams.providers.tensorx } } };
  expect(providerKeys(twice)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "TENSORX_API_KEY", "CELERIS_API_KEY"]);
});
