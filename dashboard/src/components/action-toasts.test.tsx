import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { ActionToasts, useSendAction } from "./action-toasts";
import { json, renderWithPrefs } from "./test-utils";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = { id: "q1", kind: "ready", run: "r1", target: "t", ticket: "7", user: "ann", at: "2026-12-03T10:00:00Z" };

function Sender({ run = "r1" }: { run?: string }) {
  const send = useSendAction();
  return <button onClick={() => send("ready", run, "7").catch(() => undefined)}>go</button>;
}

const panel = () => within(screen.getByRole("region", { name: /Actions/ }));

test("a sent action stays as a toast from waiting for the factory to its end, and closes only when the person closes it", async () => {
  let done = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return json(row);
      if (url === "/api/runs/r1/requests") return json([done ? { ...row, outcome: "done", doneAt: "2026-12-03T10:01:00Z" } : row]);
      return new Response("not found", { status: 404 });
    }),
  );
  renderWithPrefs(
    <ActionToasts>
      <Sender />
    </ActionToasts>,
  );
  fireEvent.click(screen.getByRole("button", { name: "go" }));
  expect(await panel().findByText("Waiting for the factory. It picks it up within a minute.")).toBeTruthy();
  expect(panel().getByText("Set to Ready for #7")).toBeTruthy();
  expect(panel().queryByRole("button", { name: "Close" })).toBeNull(); // an action in progress cannot be closed
  done = true;
  expect(await panel().findByText("Done.", {}, { timeout: 5000 })).toBeTruthy();
  fireEvent.click(panel().getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("region", { name: /Actions/ })).toBeNull();
});

test("a refused send shows the server's reason, and minimizing hides the list but keeps the count", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("already requested", { status: 409 })));
  renderWithPrefs(
    <ActionToasts>
      <Sender />
    </ActionToasts>,
  );
  fireEvent.click(screen.getByRole("button", { name: "go" }));
  expect((await panel().findByRole("alert")).textContent).toContain("already requested");
  fireEvent.click(panel().getByRole("button", { name: "Minimize the actions" }));
  expect(panel().queryByRole("alert")).toBeNull();
  expect(panel().getByRole("heading").textContent).toBe("Actions 1 ended");
  fireEvent.click(panel().getByRole("button", { name: "Show the actions" }));
  await waitFor(() => expect(panel().getByRole("alert")).toBeTruthy());
});
