"use client";

import { useEffect, useState } from "react";
import { useT } from "./use-preferences";

// "9:05" or "2:05:30": the time left until at, never below zero.
function left(at: number, now: number) {
  const s = Math.max(0, Math.floor((at - now) / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

// Counts down each second to the factory's next try of a waiting run (label_change retryAt). Nothing when no time is known.
export function RetryCountdown({ at, className }: { at?: string; className?: string }) {
  const t = useT();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const ms = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(ms)) return null;
  return (
    <time dateTime={at} title={new Date(ms).toLocaleString()} className={className}>
      {ms > now ? t("Next try in {time}", { time: left(ms, now) }) : t("Next try due now")}
    </time>
  );
}
