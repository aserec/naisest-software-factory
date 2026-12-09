import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { json, renderWithQuery } from "@/components/test-utils";
import SwitchesPage from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const all = { watcher: true, dispatches: true, new_runs: true, retry: true, questions: true, prepare_patch: true, auto_merge: true, apply: true, improve: true };

const put = (f: ReturnType<typeof vi.fn>) => f.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "PUT");

test("shows a switch per scope and sends the new value when one is flipped", async () => {
  const f = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 204 }) : json({ "*": all, demo: { ...all, retry: false } })));
  vi.stubGlobal("fetch", f);
  renderWithQuery(<SwitchesPage />);
  const retry = await screen.findByRole("switch", { name: "Resume after usage limit for demo" });
  expect(retry.getAttribute("aria-checked")).toBe("false");
  expect(screen.getByText("All targets")).toBeTruthy();
  fireEvent.click(retry);
  await waitFor(() => expect(f).toHaveBeenCalledWith("/api/switches", expect.objectContaining({ method: "PUT", body: JSON.stringify({ scope: "demo", name: "retry", on: true }) })));
});

test("turning on Apply asks first and sends nothing until confirmed; turning it off does not ask", async () => {
  const f = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 204 }) : json({ "*": all, demo: { ...all, apply: false } })));
  vi.stubGlobal("fetch", f);
  renderWithQuery(<SwitchesPage />);
  const apply = await screen.findByRole("switch", { name: "Allow merging for demo" });
  expect(apply.getAttribute("data-state")).toBe("unchecked"); // the track color hangs on it
  apply.focus();
  fireEvent.click(apply);
  expect((await screen.findByRole("alertdialog")).textContent).toContain("Turn on Allow merging for demo?");
  expect(put(f)).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(apply)); // focus goes back to the switch
  expect(put(f)).toHaveLength(0);
  fireEvent.click(apply);
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(put(f).map(([, i]) => (i as RequestInit).body)).toEqual([JSON.stringify({ scope: "demo", name: "apply", on: true })]));
  fireEvent.click(screen.getByRole("switch", { name: "Allow merging for all targets" }));
  await waitFor(() => expect(put(f)).toHaveLength(2));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("a target whose switch the all-targets row turns off says so instead of showing a switch", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ "*": { ...all, auto_merge: false }, demo: { ...all, auto_merge: false } })));
  renderWithQuery(<SwitchesPage />);
  expect(await screen.findByText("Off (all targets)")).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "Auto-merge low-risk changes for demo" })).toBeNull();
  expect(screen.getByRole("switch", { name: "Auto-merge low-risk changes for all targets" })).toBeTruthy();
});

test("while a change is sent, only that switch is disabled", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Promise<Response>(() => {}) : json({ "*": all }))));
  renderWithQuery(<SwitchesPage />);
  const retry = await screen.findByRole("switch", { name: "Resume after usage limit for all targets" });
  fireEvent.click(retry);
  await waitFor(() => expect(retry.hasAttribute("disabled")).toBe(true));
  expect(screen.getByRole("switch", { name: "Work items from error logs for all targets" }).hasAttribute("disabled")).toBe(false);
});

test("the history shows who turned which switch on or off, for which target, and when", async () => {
  const at = new Date(Date.now() - 3 * 3_600_000).toISOString();
  const changes = [
    { at, user: "ann", name: "auto_merge", scope: "*", on: false },
    { at, user: "bo", name: "retry", scope: "demo", on: true },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url === "/api/switches/history" ? changes : { "*": all })));
  renderWithQuery(<SwitchesPage />);
  await screen.findAllByText("3 h ago");
  const rows = screen.getAllByRole("row").filter((r) => r.textContent?.includes("3 h ago"));
  expect(rows.map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent))).toEqual([
    ["ann", "Auto-merge low-risk changes", "All targets", "Off", "3 h ago"],
    ["bo", "Resume after usage limit", "demo", "On", "3 h ago"],
  ]);
  expect(rows[0].querySelector("td:last-child")?.getAttribute("title")).toBe(new Date(at).toLocaleString());
});

test("a refused change names the switch and the missing role", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response("You need the Developer role on the factory project.", { status: 403 }) : json({ "*": all }))));
  renderWithQuery(<SwitchesPage />);
  fireEvent.click(await screen.findByRole("switch", { name: "Resume after usage limit for all targets" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Could not turn Resume after usage limit off for all targets. You need the Developer role on the factory project.");
});

const bodies = (f: ReturnType<typeof vi.fn>) => put(f).map(([, i]) => JSON.parse((i as RequestInit).body as string));

test("the row switch turns off every switch of its target that is on, in one request", async () => {
  const f = vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 204 }) : json({ "*": all, demo: { ...all, merge_all: true } })));
  vi.stubGlobal("fetch", f);
  renderWithQuery(<SwitchesPage />);
  const row = await screen.findByRole("switch", { name: "Every switch for demo" });
  expect(row.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(row);
  await waitFor(() => expect(bodies(f)).toEqual([{ scope: "demo", names: ["watcher", "dispatches", "new_runs", "retry", "questions", "prepare_patch", "auto_merge", "merge_all", "apply", "improve"], on: false }]));
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("turning a row on asks first when it would turn merging on, and leaves Merge every change off", async () => {
  // After the first change the server answers with the all-targets row on and three demo switches off.
  let rows: unknown = { "*": { ...all, retry: false }, demo: { ...all, retry: false } };
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method !== "PUT") return json(rows);
    rows = { "*": all, demo: { ...all, apply: false, auto_merge: false, improve: false } };
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", f);
  renderWithQuery(<SwitchesPage />);
  fireEvent.click(await screen.findByRole("switch", { name: "Every switch for all targets" }));
  await waitFor(() => expect(bodies(f)).toEqual([{ scope: "*", name: "retry", on: true }])); // no merge switch turns on, so no question
  await waitFor(() => expect(screen.getByRole("switch", { name: "Every switch for all targets" }).getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(screen.getByRole("switch", { name: "Every switch for demo" }));
  expect((await screen.findByRole("alertdialog")).textContent).toContain("Turn on every switch for demo?");
  expect(put(f)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
  await waitFor(() => expect(bodies(f).at(-1)).toEqual({ scope: "demo", names: ["auto_merge", "apply", "improve"], on: true }));
});

test("a target's row switch cannot turn on what the all-targets row keeps off", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ "*": { ...all, apply: false }, demo: { ...all, apply: false } })));
  renderWithQuery(<SwitchesPage />);
  const row = await screen.findByRole("switch", { name: "Every switch for demo" });
  expect(row.hasAttribute("disabled")).toBe(true);
});

test("pointing at a switch name says what it does while on and while off", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => json({ "*": all })));
  renderWithQuery(<SwitchesPage />);
  await screen.findByRole("switch", { name: "Allow merging for all targets" });
  const name = screen.getAllByText("Allow merging").find((e) => e.closest("th"))!;
  fireEvent.pointerMove(name);
  fireEvent.focus(name);
  expect((await screen.findByRole("tooltip")).textContent).toBe("On: A run may merge its change when the merge rules allow it.Off: A run stops before it merges.");
});

test("the board refresh switch and seconds are saved in this browser for the board to read", async () => {
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => json({ "*": all })));
  renderWithQuery(<SwitchesPage />);
  const on = await screen.findByRole("switch", { name: "Refresh the board automatically" });
  fireEvent.click(on);
  fireEvent.change(screen.getByRole("spinbutton", { name: "Seconds between refreshes" }), { target: { value: "30" } });
  expect([localStorage.getItem("board.autoRefresh"), localStorage.getItem("board.autoRefreshSeconds")]).toEqual(["1", "30"]);
});
