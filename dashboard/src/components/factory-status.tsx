"use client";

import { useQuery } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { when } from "@/lib/utils";
import type { FactoryStatus } from "@/server/factory-status";
import { RetryCountdown } from "./retry-countdown";
import { useT } from "./use-preferences";

// Shared by the menu and the boards: one fetch every 5 s, so the menu catches a poll tick of a few seconds.
export function useFactoryStatus() {
  return useQuery({
    queryKey: ["factory-status"],
    refetchInterval: 5_000,
    queryFn: async () => {
      const r = await api("/api/factory-status");
      if (!r.ok) throw new Error(`The factory status answered ${r.status}`);
      return (await r.json()) as FactoryStatus[];
    },
  });
}

// One line per target whose factory is down, and one per target whose last poll failed, with its error and the next poll.
// On the overview every target, on a target board only that target.
export function FactoryDown({ target = "" }: { target?: string }) {
  const t = useT();
  const shown = useFactoryStatus().data?.filter((s) => !target || s.target === target) ?? [];
  const down = shown.filter((s) => s.down);
  // A down factory polls no more, so its old error and countdown would only mislead.
  const failed = shown.filter((s) => s.pollFailed && !s.down);
  if (down.length === 0 && failed.length === 0) return null;
  return (
    <div role="alert" className="mb-6 flex flex-col gap-1 rounded-lg border border-destructive/40 bg-pill-negative px-4 py-3 text-pill-negative-ink">
      {down.map((s) => (
        <p key={s.target}>
          <span className="font-mono">{s.target}</span>:{" "}
          {t("the factory is down. It last polled at {time}.", { time: when(s.lastSeen ?? "") })}{" "}
          {t("Nothing runs and no stop or restart is carried out until it starts again.")}
        </p>
      ))}
      {failed.map((s) => (
        <div key={s.target}>
          <p>
            <span className="font-mono">{s.target}</span>: {t("the last poll failed.")} <RetryCountdown at={s.pollFailed!.retryAt} className="tabular-nums" />
          </p>
          <p className="truncate font-mono text-xs" title={s.pollFailed!.error}>
            {s.pollFailed!.error.replace(/\s+/g, " ")}
          </p>
        </div>
      ))}
    </div>
  );
}
