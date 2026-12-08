import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readConfig } from "./local-config";

const files = (shared: string, local?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "local-config-"));
  writeFileSync(join(dir, "seams.yml"), shared);
  if (local !== undefined) writeFileSync(join(dir, "seams.local.yml"), local);
  return { path: join(dir, "seams.yml"), local: join(dir, "seams.local.yml") };
};

test("the local file adds a provider and replaces one field of a role, and keeps the rest of the shared file", () => {
  const f = files(
    "chat: slack\nproviders:\n  a: { api: openai, models: { m1: x } }\nlow:\n  author: { harness: claude-code, model: m1 }\n  reviewer: { harness: claude-code, model: m2 }\n",
    "providers:\n  b: { api: openai, models: { q: qwen } }\nlow:\n  author: { harness: pi, model: q }\n",
  );
  expect(readConfig(f.path, f.local)).toEqual({
    chat: "slack",
    providers: { a: { api: "openai", models: { m1: "x" } }, b: { api: "openai", models: { q: "qwen" } } },
    low: { author: { harness: "pi", model: "q" }, reviewer: { harness: "claude-code", model: "m2" } },
  });
});
test("a list in the local file replaces the shared list", () => {
  const f = files("images: [a, b]\n", "images: [c]\n");
  expect(readConfig(f.path, f.local)).toEqual({ images: ["c"] });
});
test("with no local file, or none asked for, the shared file is read as it is", () => {
  const f = files("chat: slack\n");
  expect(readConfig(f.path, f.local)).toEqual({ chat: "slack" });
  expect(readConfig(files("chat: slack\n", "chat: teams\n").path, undefined)).toEqual({ chat: "slack" });
});
test("an empty local file changes nothing", () => {
  const f = files("chat: slack\n", "");
  expect(readConfig(f.path, f.local)).toEqual({ chat: "slack" });
});
