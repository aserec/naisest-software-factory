"use client";

import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, ChevronUp, LoaderCircle, X } from "lucide-react";
import Link from "next/link";
import { createContext, useCallback, useContext, useState } from "react";
import type { ControlRequest } from "software-factory/run-events";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { useT } from "./use-preferences";

type Kind = ControlRequest["kind"];
// sending: the POST is out. waiting: the request is saved and waits for the factory. The rest are ends.
type Phase = "sending" | "waiting" | "done" | "failed";
interface Toast {
  key: number;
  kind: Kind;
  run: string;
  ticket?: string;
  id?: string; // the request's id, once the dashboard saved it
  phase: Phase;
  detail?: string; // why it failed, or how the factory ended it
}

const NAME: Record<Kind, string> = { stop: "Stop", resume: "Resume", restart: "Restart", ready: "Set to Ready" };
const OUTCOME: Record<NonNullable<ControlRequest["outcome"]>, string> = {
  done: "Done.",
  stopped: "Stopped.",
  cancelled: "Cancelled.",
  refused: "The factory refused it.",
};

// Sends a run action and returns the server's answer, as a plain POST would.
type Send = (kind: Kind, run: string, ticket?: string) => Promise<Response>;
const plainSend: Send = (kind, run) => api(`/api/runs/${encodeURIComponent(run)}/${kind}`, { method: "POST" });
const SendContext = createContext<Send>(plainSend);

// Without the provider (a component test) an action is a plain POST with no toast.
export const useSendAction = () => useContext(SendContext);

// Each run action gets a toast at the bottom right that stays until the person closes it, so they can follow the
// request from sending, through waiting for the factory, to its end. The stack can be minimized to one line.
export function ActionToasts({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const change = useCallback((key: number, c: Partial<Toast>) => setToasts((ts) => ts.map((x) => (x.key === key ? { ...x, ...c } : x))), []);
  const send = useCallback<Send>(
    async (kind, run, ticket) => {
      const key = Date.now() + Math.random();
      setToasts((ts) => [...ts, { key, kind, run, ticket, phase: "sending" }]);
      try {
        const r = await plainSend(kind, run);
        if (r.ok) {
          const row = (await r.clone().json()) as ControlRequest;
          change(key, { phase: "waiting", id: row.id, ticket: row.ticket });
        } else {
          change(key, { phase: "failed", detail: r.status === 409 || r.status === 403 ? await r.clone().text() : `HTTP ${r.status}` });
        }
        return r;
      } catch (e) {
        change(key, { phase: "failed", detail: e instanceof Error ? e.message : String(e) });
        throw e;
      }
    },
    [change],
  );
  const close = useCallback((key: number) => setToasts((ts) => ts.filter((x) => x.key !== key)), []);
  return (
    <SendContext.Provider value={send}>
      {children}
      {toasts.length > 0 && <Stack toasts={toasts} change={change} close={close} />}
    </SendContext.Provider>
  );
}

function Stack({ toasts, change, close }: { toasts: Toast[]; change: (key: number, c: Partial<Toast>) => void; close: (key: number) => void }) {
  const t = useT();
  const [small, setSmall] = useState(false);
  const busy = toasts.filter((x) => x.phase === "sending" || x.phase === "waiting").length;
  const ended = toasts.length - busy;
  return (
    <section aria-label={t("Actions")} className="fixed right-4 bottom-4 z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col rounded-xl border bg-background text-sm shadow-lg">
      <header className="flex items-center gap-2 py-1.5 pr-1.5 pl-3">
        {busy > 0 && <LoaderCircle aria-hidden className="size-4 animate-spin text-muted-foreground" />}
        <h2 className="flex-1 font-medium">
          {t("Actions")} <span className="font-normal text-muted-foreground">{busy ? t("{n} in progress", { n: busy }) : t("{n} ended", { n: ended })}</span>
        </h2>
        {!small && ended > 0 && (
          <Button variant="ghost" size="xs" onClick={() => toasts.filter((x) => x.phase === "done" || x.phase === "failed").forEach((x) => close(x.key))}>
            {t("Clear ended")}
          </Button>
        )}
        <Button variant="ghost" size="icon-xs" aria-label={small ? t("Show the actions") : t("Minimize the actions")} aria-expanded={!small} onClick={() => setSmall(!small)}>
          {small ? <ChevronUp /> : <ChevronDown />}
        </Button>
      </header>
      {!small && (
        <ul className="flex max-h-[50vh] flex-col gap-1 overflow-y-auto border-t p-1.5">
          {toasts.map((x) => (
            <Item key={x.key} toast={x} change={change} close={close} />
          ))}
        </ul>
      )}
    </section>
  );
}

function Item({ toast: x, change, close }: { toast: Toast; change: (key: number, c: Partial<Toast>) => void; close: (key: number) => void }) {
  const t = useT();
  // While the request waits, ask the run's requests every 3 seconds until the factory marks this one done.
  useQuery({
    queryKey: ["action-request", x.run, x.id],
    enabled: x.phase === "waiting" && !!x.id,
    refetchInterval: 3000,
    queryFn: async () => {
      const r = await api(`/api/runs/${encodeURIComponent(x.run)}/requests`);
      if (!r.ok) throw new Error(String(r.status));
      const row = ((await r.json()) as ControlRequest[]).find((q) => q.id === x.id);
      if (row?.doneAt && row.outcome) change(x.key, { phase: row.outcome === "refused" ? "failed" : "done", detail: t(OUTCOME[row.outcome]) });
      return row ?? null;
    },
  });
  const what = x.ticket ? t("{name} for #{ticket}", { name: t(NAME[x.kind]), ticket: x.ticket }) : t(NAME[x.kind]);
  const now =
    x.phase === "sending"
      ? t("Sending…")
      : x.phase === "waiting"
        ? t("Waiting for the factory. It picks it up within a minute.")
        : x.phase === "failed"
          ? x.detail ?? t("Failed.")
          : x.detail ?? t("Done.");
  const ended = x.phase === "done" || x.phase === "failed";
  return (
    <li
      role={x.phase === "failed" ? "alert" : "status"}
      className={cn("flex items-start gap-2 rounded-lg px-2 py-1.5", x.phase === "done" && "bg-pill-positive", x.phase === "failed" && "bg-pill-negative")}
    >
      <span className="mt-0.5" aria-hidden>
        {x.phase === "done" && <Check className="size-4 text-pill-positive-ink" />}
        {x.phase === "failed" && <X className="size-4 text-pill-negative-ink" />}
        {!ended && <LoaderCircle className="size-4 animate-spin text-muted-foreground" />}
      </span>
      <span className="min-w-0 flex-1">
        <Link href={`/runs/${encodeURIComponent(x.run)}`} className="font-medium hover:underline">
          {what}
        </Link>
        <span className={cn("block text-xs", !ended && "text-muted-foreground")}>{now}</span>
      </span>
      {ended && (
        <Button variant="ghost" size="icon-xs" aria-label={t("Close")} onClick={() => close(x.key)}>
          <X />
        </Button>
      )}
    </li>
  );
}
