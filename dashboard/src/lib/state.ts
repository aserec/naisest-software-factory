import type { FactoryState } from "@/server/seams";

// The board's name for each state. Outside board.tsx so server pages can read it too.
export const STATE: Record<FactoryState, string> = {
  needs_approval: "Needs approval",
  needs_info: "Needs info",
  stopped: "Stopped",
  blocked: "Blocked",
  running: "Running",
  waiting: "Waiting",
  ready: "Ready",
  done: "Done",
};

// The color of each state, as a Badge variant, so the title badge and the run's Now read the same.
// Red when the work stopped on a problem, amber when it waits for a person, green when done, grey otherwise.
export const STATE_TONE: Record<FactoryState, "destructive" | "warning" | "positive" | "secondary"> = {
  needs_approval: "warning",
  needs_info: "warning",
  stopped: "warning",
  blocked: "destructive",
  running: "secondary",
  waiting: "warning",
  ready: "secondary",
  done: "positive",
};

// The text color of each tone, for a state written outside a badge.
export const TONE_INK: Record<(typeof STATE_TONE)[FactoryState], string> = {
  destructive: "text-pill-negative-ink",
  warning: "text-pill-warning-ink",
  positive: "text-pill-positive-ink",
  secondary: "",
};
