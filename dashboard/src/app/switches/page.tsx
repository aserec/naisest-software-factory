"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { OFF_UNTIL_SET, SWITCHES, type SwitchName } from "software-factory/run-events";
import { AutoRefreshControls, useAutoRefreshSetting } from "@/components/board";
import { LoadError, PageTitle, SectionHeading } from "@/components/shell";
import { useT } from "@/components/use-preferences";
import { Confirm } from "@/components/ui/alert-dialog";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { ago } from "@/lib/utils";
import type { SwitchChange } from "@/server/db";

type Rows = Record<string, Record<SwitchName, boolean>>;

// Each switch's name on the page, its section, and what happens while it is on and off (from docs/how-it-works.md).
// A Record, so a new switch without a name or texts fails to compile.
const ABOUT: Record<SwitchName, { group: string; name: string; on: string; off: string }> = {
  watcher: { group: "Find new work", name: "Work items from error logs", on: "The watcher reads the error logs and opens a work item for each new error.", off: "The watcher opens no work items." },
  dispatches: { group: "Find new work", name: "Work items from other systems", on: "Problems that other systems send, such as a nightly audit, become work items.", off: "Dispatches wait and open no work items." },
  new_runs: { group: "Runs", name: "Start new runs", on: "A work item set to Ready starts a run.", off: "No new run starts. Ready work items wait." },
  retry: { group: "Runs", name: "Resume after usage limit", on: "A run that waits at the usage limit resumes on its own when the limit resets.", off: "A run waiting at the usage limit does not resume on its own." },
  questions: { group: "Runs", name: "Ask questions", on: "When a work item is unclear, the run asks its questions on the work item.", off: "A run that would ask questions on the work item stops instead." },
  prepare_patch: { group: "Runs", name: "Write code", on: "The author agent writes the change.", off: "A run stops before the author writes the change." },
  auto_merge: { group: "Merge", name: "Auto-merge low-risk changes", on: "Low-risk changes whose checks pass merge without a person.", off: "Every change waits for a person to approve it." },
  merge_all: {
    group: "Merge",
    name: "Merge every change",
    on: "Every change the factory opens merges without a person, whatever its risk, unless it holds a secret or a person asked for changes. Auto-merge low-risk changes and Allow merging must be on too.",
    off: "Only low-risk changes whose checks pass merge alone. Off until a person turns it on.",
  },
  apply: { group: "Merge", name: "Allow merging", on: "A run may merge its change when the merge rules allow it.", off: "A run stops before it merges." },
  improve: { group: "Self-improvement", name: "Weekly instruction updates", on: "Each week the factory proposes changes to the repo's factory instructions.", off: "The weekly job opens no change to the repo's factory instructions." },
};
const englishLabel = (n: SwitchName) => ABOUT[n].name;

// What each section of switches controls.
const GROUP_ABOUT: Record<string, string> = {
  "Find new work": "Where new work items come from.",
  Runs: "What a run may do while it works on a work item.",
  Merge: "When a finished change may merge without a person.",
  "Self-improvement": "The weekly job that updates the repo's factory instructions.",
};
// The columns in SWITCHES order, under one heading per part of the factory.
const GROUPS = [...SWITCHES.reduce((m, n) => m.set(ABOUT[n].group, [...(m.get(ABOUT[n].group) ?? []), n]), new Map<string, SwitchName[]>())];

// The row switch turns these on. Merge every change stays as it is: it is off until a person turns it on by itself.
const ROW_ON = SWITCHES.filter((n) => !OFF_UNTIL_SET.has(n));

// Turning these on lets the factory merge, so the page asks first.
const ASK_ON: Partial<Record<SwitchName, string>> = {
  auto_merge: ABOUT.auto_merge.on,
  merge_all: ABOUT.merge_all.on,
  apply: "The factory merges again. Runs this switch stopped continue and merge their change.",
};
const ASK_ROW_ON = "Every switch in the row turns on, except Merge every change. The factory may then merge low-risk changes whose checks pass without a person.";

export default function SwitchesPage() {
  const t = useT();
  const label = (n: SwitchName) => t(englishLabel(n));
  const client = useQueryClient();
  const switches = useQuery({
    queryKey: ["switches"],
    queryFn: async () => {
      const r = await api("/api/switches");
      if (!r.ok) throw new Error(`The switches answered ${r.status}`);
      return (await r.json()) as Rows;
    },
  });
  const change = useMutation({
    mutationFn: async (v: { scope: string; names: SwitchName[]; on: boolean }) => {
      const one = v.names.length === 1;
      const body = one ? { scope: v.scope, name: v.names[0], on: v.on } : v;
      const r = await api("/api/switches", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (r.ok) return;
      const what = one
        ? t(v.on ? "Could not turn {name} on for {where}." : "Could not turn {name} off for {where}.", { name: label(v.names[0]), where: where(v.scope) })
        : t(v.on ? "Could not turn every switch on for {where}." : "Could not turn every switch off for {where}.", { where: where(v.scope) });
      // 403: the server's sentence says which role is missing.
      throw new Error(`${what} ${r.status === 403 ? await r.text() : t("Try again.")}`);
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["switches"] }), // the prefix also reloads the history
  });
  const history = useQuery({
    queryKey: ["switches", "history"],
    queryFn: async () => {
      const r = await api("/api/switches/history");
      if (!r.ok) throw new Error(`The switch history answered ${r.status}`);
      return (await r.json()) as SwitchChange[];
    },
  });
  const { data, error } = switches;
  const autoRefresh = useAutoRefreshSetting();
  const [ask, setAsk] = useState<{ scope: string; names: SwitchName[] }>();
  const where = (scope: string) => (scope === "*" ? t("all targets") : scope);
  const offForAll = (scope: string, name: SwitchName) => scope !== "*" && data?.["*"]?.[name] === false;
  const sending = (scope: string, name?: SwitchName) => change.isPending && change.variables?.scope === scope && (name ? change.variables.names.includes(name) : change.variables.names.length > 1);
  const cell = (scope: string, name: SwitchName, on: boolean) => {
    if (offForAll(scope, name)) return <span className="whitespace-nowrap text-muted-foreground">{t("Off (all targets)")}</span>;
    return <Switch aria-label={t("{name} for {where}", { name: label(name), where: where(scope) })} checked={on} disabled={sending(scope, name)} onCheckedChange={(v) => (v && ASK_ON[name] ? setAsk({ scope, names: [name] }) : change.mutate({ scope, names: [name], on: v }))} />;
  };
  // The row switch is on when every switch it turns on is on. Off turns off every switch that is on, Merge every change too.
  const rowCell = (scope: string, row: Record<SwitchName, boolean>) => {
    const on = ROW_ON.every((n) => row[n]);
    const toTurnOn = ROW_ON.filter((n) => !row[n] && !offForAll(scope, n));
    const flip = (v: boolean) => {
      if (!v) return change.mutate({ scope, names: SWITCHES.filter((n) => row[n]), on: false });
      if (toTurnOn.some((n) => ASK_ON[n])) return setAsk({ scope, names: toTurnOn });
      change.mutate({ scope, names: toTurnOn, on: true });
    };
    return <Switch aria-label={t("Every switch for {where}", { where: where(scope) })} checked={on} disabled={sending(scope) || (!on && !toTurnOn.length)} onCheckedChange={flip} />;
  };
  // A heading that explains itself on hover or keyboard focus.
  const explained = (text: string, tip: React.ReactNode) => (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {text}
        </span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs text-left">{tip}</TooltipContent>
    </Tooltip>
  );
  const onOff = (n: SwitchName) => (
    <>
      <p>
        <span className="font-medium">{t("On")}:</span> {t(ABOUT[n].on)}
      </p>
      <p>
        <span className="font-medium">{t("Off")}:</span> {t(ABOUT[n].off)}
      </p>
    </>
  );
  return (
    <main>
      <PageTitle title={t("Switches")}>{t("Each row is a target. The first switch of a row turns all of its switches on or off. Point at a name to see what it does. A switch with no saved value is on, except Merge every change. A target is off when the all-targets row is off. Current steps finish when you turn a switch off.")}</PageTitle>
      {error && <LoadError what="the switches" query={switches} className="mb-6" />}
      {change.error && (
        <p role="alert" className="mb-6 text-destructive">
          {change.error.message}
        </p>
      )}
      <p className="mb-2 text-muted-foreground md:hidden">{t("Scroll the table sideways for all {count} switches.", { count: SWITCHES.length })}</p>
      <TooltipProvider>
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead className="sticky left-0 bg-background" />
              <TableHead />
              {GROUPS.map(([group, names]) => (
                <TableHead key={group} colSpan={names.length} className="border-l text-center font-medium text-foreground">
                  {explained(t(group), t(GROUP_ABOUT[group]))}
                </TableHead>
              ))}
            </TableRow>
            <TableRow>
              <TableHead className="sticky left-0 bg-background">{t("Scope")}</TableHead>
              <TableHead className="text-center font-medium text-foreground">{explained(t("Everything"), t("Turns every switch of the row on or off. On leaves Merge every change as it is."))}</TableHead>
              {GROUPS.flatMap(([, names]) =>
                names.map((n, i) => (
                  <TableHead key={n} className={`min-w-24 text-center font-normal whitespace-normal text-muted-foreground ${i === 0 ? "border-l" : ""}`}>
                    {explained(label(n), onOff(n))}
                  </TableHead>
                )),
              )}
            </TableRow>
          </TableHeader>
          <TableBody>
            {Object.entries(data ?? {}).map(([scope, row]) => (
              <TableRow key={scope}>
                <TableCell className="sticky left-0 bg-background pr-6 font-medium">{scope === "*" ? t("All targets") : <span className="font-mono">{scope}</span>}</TableCell>
                <TableCell className="text-center">{rowCell(scope, row)}</TableCell>
                {GROUPS.flatMap(([, names]) =>
                  names.map((name, i) => (
                    <TableCell key={name} className={`text-center ${i === 0 ? "border-l" : ""}`}>
                      {cell(scope, name, row[name])}
                    </TableCell>
                  )),
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TooltipProvider>
      <Confirm
        open={!!ask}
        onOpenChange={(o) => !o && setAsk(undefined)}
        title={!ask ? "" : ask.names.length === 1 ? t("Turn on {name} for {where}?", { name: label(ask.names[0]), where: where(ask.scope) }) : t("Turn on every switch for {where}?", { where: where(ask.scope) })}
        description={!ask ? "" : ask.names.length === 1 ? t(ASK_ON[ask.names[0]]!) : t(ASK_ROW_ON)}
        action={t("Turn on")}
        onConfirm={() => ask && change.mutate({ ...ask, on: true })}
      />
      <section className="mt-8">
        <SectionHeading>{t("Board refresh")}</SectionHeading>
        <AutoRefreshControls setting={autoRefresh} t={t} />
      </section>
      <section className="mt-8">
        <SectionHeading>{t("History")}</SectionHeading>
        {history.error && <LoadError what="the switch history" query={history} />}
        {history.data?.length === 0 && <p className="text-muted-foreground">{t("No switch was changed yet.")}</p>}
        {!!history.data?.length && (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("Who")}</TableHead>
                <TableHead>{t("Switch")}</TableHead>
                <TableHead>{t("Target")}</TableHead>
                <TableHead>{t("Turned")}</TableHead>
                <TableHead className="text-right">{t("When")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {history.data.map((c, i) => (
                <TableRow key={`${c.at}-${i}`}>
                  <TableCell>{c.user}</TableCell>
                  <TableCell>{label(c.name)}</TableCell>
                  <TableCell>{c.scope === "*" ? t("All targets") : <span className="font-mono">{c.scope}</span>}</TableCell>
                  <TableCell>{c.on ? t("On") : t("Off")}</TableCell>
                  <TableCell className="text-right text-muted-foreground" title={new Date(c.at).toLocaleString()}>
                    {ago(c.at)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        {history.data?.length === 50 && <p className="mt-2 text-muted-foreground">{t("The last 50 changes.")}</p>}
      </section>
      <section className="mt-8 max-w-3xl">
        <SectionHeading>{t("What each switch does")}</SectionHeading>
        {GROUPS.map(([group, names]) => (
          <div key={group} className="mb-6">
            <h3 className="font-medium">{t(group)}</h3>
            <p className="mb-2 text-muted-foreground">{t(GROUP_ABOUT[group])}</p>
            <dl className="grid grid-cols-[minmax(10rem,auto)_1fr] gap-x-6 gap-y-2">
              {names.map((n) => (
                <div key={n} className="contents">
                  <dt className="font-medium">{label(n)}</dt>
                  <dd className="text-muted-foreground">{onOff(n)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </section>
    </main>
  );
}
