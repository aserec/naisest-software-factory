import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { boardWithRuns, localFactoryId } from "./board";
import { openDb } from "./db";
import type { RunEvent } from "software-factory/run-events";

const row = { target: "t", title: "x", url: "", updatedAt: "" };

test("a card's state time is the factory's last change, and none when a person moved the card since", () => {
  const db = openDb(":memory:");
  const change = (ticket: string, to: string, at: string) => ({ id: `${ticket}-${at}`, run: `r${ticket}`, at, target: "t", ticket, type: "label_change" as const, data: { to } });
  db.addEvents([change("1", "running", "2026-01-01T10:00:00Z"), change("1", "done", "2026-01-01T12:00:00Z"), change("2", "running", "2026-01-01T10:00:00Z")]);
  const items = boardWithRuns([{ ...row, ticket: "1", state: "done" }, { ...row, ticket: "2", state: "ready" }], db, [], new Date());
  expect(items.map((i) => i.stateSince)).toEqual(["2026-01-01T12:00:00Z", undefined]);
});

test("a waiting card says what it waits for, from the factory's last change; a card in another state says nothing", () => {
  const db = openDb(":memory:");
  const change = (ticket: string, at: string, data: { to: string; reason?: string }) => ({ id: `${ticket}-${at}`, run: `r${ticket}`, at, target: "t", ticket, type: "label_change" as const, data });
  db.addEvents([
    { id: "s1", run: "r1", at: "2026-01-01T09:00:00Z", target: "t", ticket: "1", type: "run_start", data: {} },
    { id: "s2", run: "r2", at: "2026-01-01T09:00:00Z", target: "t", ticket: "2", type: "run_start", data: {} },
    change("1", "2026-01-01T10:00:00Z", { to: "waiting", reason: "Waiting for GitHub. Old." }),
    change("1", "2026-01-01T11:00:00Z", { to: "running" }),
    change("1", "2026-01-01T12:00:00Z", { to: "waiting", reason: "Waiting for the usage limit. New." }),
    change("2", "2026-01-01T10:00:00Z", { to: "waiting", reason: "Waiting for the network." }),
  ]);
  const items = boardWithRuns([{ ...row, ticket: "1", state: "waiting" }, { ...row, ticket: "2", state: "blocked" }], db, [], new Date());
  expect(items.map((i) => i.waitingFor)).toEqual(["Waiting for the usage limit. New.", undefined]);
});

test("a waiting card carries the next try's time from the newest waiting change, and none once the run is no longer waiting", () => {
  const db = openDb(":memory:");
  const change = (id: string, at: string, data: { to: string; retryAt?: string }) => ({ id, run: "r1", at, target: "t", ticket: "1", type: "label_change" as const, data });
  db.addEvents([
    { id: "s1", run: "r1", at: "2026-01-01T09:00:00Z", target: "t", ticket: "1", type: "run_start", data: {} },
    change("a", "2026-01-01T10:00:00Z", { to: "waiting", retryAt: "2026-01-01T10:10:00Z" }),
    change("b", "2026-01-01T10:10:00Z", { to: "running" }),
    change("c", "2026-01-01T10:20:00Z", { to: "waiting", retryAt: "2026-01-01T10:30:00Z" }),
  ]);
  expect(boardWithRuns([{ ...row, ticket: "1", state: "waiting" }], db, [], new Date())[0].retryAt).toBe("2026-01-01T10:30:00Z");
  expect(boardWithRuns([{ ...row, ticket: "1", state: "running" }], db, [], new Date())[0].retryAt).toBeUndefined();
});

test("a waiting card from before the factory sent a reason says the run's step paused for the usage limit or the network", () => {
  const db = openDb(":memory:");
  const env = (id: string, at: string) => ({ id, run: "r1", at, target: "t", ticket: "1", step: "prepare-patch" });
  db.addEvents([
    { ...env("s", "2026-01-01T09:00:00Z"), type: "run_start", data: {} },
    { ...env("a", "2026-01-01T10:00:00Z"), type: "label_change", data: { to: "waiting" } },
    { ...env("b", "2026-01-01T10:00:01Z"), type: "step_end", data: { outcome: "waiting" } },
  ]);
  const [card] = boardWithRuns([{ ...row, ticket: "1", state: "waiting" }], db, [], new Date());
  expect(card.waitingFor).toBe("Waiting for the usage limit or the network. The step paused, and the factory tries again every hour. The issue's last comment says which one.");
});

test("the tracker's live conflicts win over the run's events, which fill in when the tracker cannot tell", () => {
  const db = openDb(":memory:");
  const env = (ticket: string, id: string) => ({ id: `${ticket}-${id}`, run: `r${ticket}`, at: "2026-01-01T10:00:00Z", target: "t", ticket });
  db.addEvents(["1", "2"].flatMap((t) => [{ ...env(t, "a"), type: "run_start" as const, data: {} }, { ...env(t, "b"), type: "change_state" as const, data: { conflicts: true } }]));
  const items = boardWithRuns([{ ...row, ticket: "1", state: "needs_approval", conflicts: false }, { ...row, ticket: "2", state: "needs_approval" }, { ...row, ticket: "3", state: "needs_approval", conflicts: true }], db, [], new Date());
  expect(items.map((i) => i.conflicts)).toEqual([false, true, true]);
});

test("a card counts the conflict rounds that reached a decision, across runs, and when the newest did", () => {
  const db = openDb(":memory:");
  const ev = (ticket: string, run: string, at: string, type: "change_state" | "decision", n: number) => ({ id: `${run}-${n}`, run, at, target: "t", ticket, type, data: type === "decision" ? { auto: false, reasons: [] } : { conflicts: true } }) as RunEvent;
  db.addEvents([
    ev("1", "a", "2026-01-01T10:00:00Z", "decision", 1), // a decision with no conflict round before it
    ev("1", "b", "2026-01-02T10:00:00Z", "change_state", 1), ev("1", "b", "2026-01-02T11:00:00Z", "decision", 2),
    ev("1", "c", "2026-01-03T10:00:00Z", "change_state", 1), ev("1", "c", "2026-01-03T11:00:00Z", "decision", 2),
    ev("2", "d", "2026-01-03T10:00:00Z", "change_state", 1), // still at work
  ]);
  const items = boardWithRuns([{ ...row, ticket: "1", state: "needs_approval" }, { ...row, ticket: "2", state: "running" }], db, [], new Date());
  expect(items.map((i) => [i.resolvedCount, i.resolvedAt])).toEqual([[2, "2026-01-03T11:00:00Z"], [undefined, undefined]]);
});

test("a card another factory took is not mine, one this factory took is, and a card no factory took is neither", () => {
  const db = openDb(":memory:");
  const items = boardWithRuns([{ ...row, ticket: "1", state: "running", owner: "aaaa1111" }, { ...row, ticket: "2", state: "running", owner: "bbbb2222" }, { ...row, ticket: "3", state: "ready" }], db, [], new Date(), "aaaa1111");
  expect(items.map((i) => i.mine)).toEqual([true, false, undefined]);
});

test("the local factory ID is FACTORY_ID from .env, else the ID local-factory.sh made, else none", () => {
  const file = join(mkdtempSync(join(tmpdir(), "factory-id-")), "factory-id");
  vi.stubEnv("FACTORY_ID", "");
  expect(localFactoryId(file)).toBeUndefined();
  writeFileSync(file, "3cf9c9ca\n");
  expect(localFactoryId(file)).toBe("3cf9c9ca");
  vi.stubEnv("FACTORY_ID", "danel");
  expect(localFactoryId(file)).toBe("danel");
  vi.unstubAllEnvs();
});
