---
name: compare-code-tools
description: Compares coding-agent tools on one real task by cost, time and code quality. Use when choosing, testing or benchmarking tools such as graft.
version: 1.0.0
allowed-tools: Bash Read Write Edit WebSearch WebFetch
metadata:
  author: Danel Ceresa <noreply@example.com>
  version: 1.0.0
  tags:
    - benchmark
    - agents
---

# Compare code tools

## Purpose

Use this to decide between two or more tools that give a coding agent context, such as code graphs or MCP servers. Every tool gets the same task, and a control arm works without any tool. The work is done when `report.md` has every session and the user has the table with a verdict that the ranges support.

## Instructions

`bench.py` means `scripts/bench.py` in the folder of this skill.

### Available Scripts

| Script | Purpose | Arguments |
|---|---|---|
| `scripts/bench.py` | Checks the tests, runs the sessions, scores the patches and writes the tables. | `check`, `run`, `score` or `report`, then the path of the config |

### 1. Read how each tool is installed

1. Read the official install page of each tool. Why: a third-party copy can share the name of the tool.
2. Write down the setup its maker recommends for the user's agent, with hooks, skills and plugin. Why: in one trial with the MCP server alone, the agent never called graft.

Done when each tool has a version, an official source and a list of the parts to install.

### 2. Pick the task

1. Pick a merged fix from the user's repo that changes at least two source files and has a test. Why: the real fix gives a reference patch and a test that you did not invent.
2. Write the prompt from the wanted behavior. Name no file or symbol of the fix. Why: finding the code is the part these tools claim to speed up.

Done when you have the commit, its parent and the prompt.

### 3. Build the folders

1. Create a work folder under `~/.cache`. Why: a restart empties the temporary folder, and one restart lost eight paid sessions.
2. Export the parent commit with `git archive` into a base folder, and leave out the agent config folders of the repo. Why: the git history holds the fix, and the config would give the control arm a tool.
3. Copy the dependencies, run `git init` and make one commit.
4. Copy the base once per tool and install that tool in its copy only. Why: the user's own setup must stay as it is.
5. Call each tool once and read its answer. Why: an index command can print `Done` without publishing.

Done when each tool answers a query about one symbol of the repo.

### 4. Write the config and prove the tests

1. Write `config.json` with the fields in [references/config.md](references/config.md). Set `reps` to at least 3. Why: one session cannot show the spread between equal runs.
2. Put the test of the real fix in the hidden tests folder, and add one test for each other behavior the prompt asks for.
3. Run `python3 bench.py check config.json`.

Done when the command prints `check ok`.

### 5. Tell the user the cost

Tell the user the number of sessions and the expected cost before the run. Take 2 USD per session when you have no better number. Why: the sessions use the user's own limit, and nine of them reached a 5-hour limit once.

Done when the user has the number and has agreed to the run, or had already asked for it.

### 6. Run the sessions

1. Run `python3 bench.py run config.json` in the background.
2. If it stops on a usage limit, wait for the reset and run the same command again. Why: it repeats only the missing sessions.

Done when `out/runs` has one `result.json` per arm and repetition.

### 7. Score and report

1. Run `python3 bench.py score config.json`, then `python3 bench.py report config.json`.
2. Check the line on runs that touched the original repo. Drop each run it names. Why: that run could read the fix.
3. Name a winner on a measure only when its range does not overlap the range of the other arms. Otherwise call it a tie. Why: with three sessions, a gap inside the ranges is chance.
4. Give the user the table, the verdict, the setup work of each tool and the limits of the test.

Done when the user has the table and each claim in the verdict matches a row.

### 8. Stop what you started

Stop the containers and servers you started, and tell the user which folders and volumes remain. Why: they hold the paid results, so the user decides when to delete them.

Done when `docker ps` lists none of your containers and the user has the list.

## Examples

### Tie between graft and SpannerCG

```text
Input. Compare SpannerCG 0.1.19 with graft 0.31.0. Task: commit 11fd018 of a TypeScript repo with 480 files.
Three arms, three sessions each, claude-opus-5-6 at medium effort.

Result. Median (minimum to maximum).

| Measure | none | graft | spannercg |
|---|---|---|---|
| Runs that pass every hidden test | 3/3 | 3/3 | 3/3 |
| Cost, USD | 1.95 (1.70 to 2.43) | 1.91 (1.71 to 2.09) | 1.78 (1.72 to 1.82) |
| Time, s | 211 (178 to 284) | 190 (179 to 259) | 212 (207 to 217) |
| Calls to the context tool | 0 (0 to 0) | 1 (0 to 2) | 1 (1 to 1) |
| Judge grade, 1 to 10 | 8.0 (8.0 to 8.0) | 8.0 (7.8 to 8.0) | 8.0 (8.0 to 8.1) |

Verdict: a tie on every measure, because all the ranges overlap. SpannerCG needs Docker or a Spanner instance, and graft needs neither.
```

## Prerequisites

`claude`, `git` and `python3` 3.10 or later must be on PATH. The script uses the login of the `claude` command. SpannerCG also needs Docker, or a Google Cloud project.

## Limitations

One task on one repo does not predict other repos. The judge is a model, so the hidden tests decide whether a patch works. The cost is the list price that Claude Code reports, and a subscription is billed in another way. The sessions run in Claude Code only.

## Troubleshooting

Each command exits with an error code and one line that names the cause.

**Every arm has zero calls to the tool.** Read the first event in `stream.jsonl`. It lists the MCP servers with their status and the skills.

**A plugin loads its skills but not its MCP server.** The script starts Claude Code with `--strict-mcp-config`, which ignores the servers of plugins. Put the server in `mcp` of that arm.

**The score command names a leftover folder.** An earlier score stopped halfway. Look at the `scored` folder it names, delete it and run score again.

**The judge grades every patch the same.** The task is too easy to separate the arms. Pick a fix that touches more files.

## Checklist

Run this before you say the work is done.

- [ ] Each tool came from its official source, with the setup its maker recommends.
- [ ] `bench.py check` printed `check ok` before the first session.
- [ ] `report.md` has the same number of sessions for every arm, at least 3, and a control arm.
- [ ] No reported run touched the original repo.
- [ ] Each winner in the verdict has a range that does not overlap the others, or the verdict says tie.
- [ ] The user has the cost of the test, its limits, and the folders and volumes that remain.
- [ ] No container or server that you started still runs.
