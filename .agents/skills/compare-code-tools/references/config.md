# Config of bench.py

One JSON file. Relative paths start at the folder of the file.

| Field | Meaning |
|---|---|
| `out` | Folder for the results. The run command skips the runs that already have a `result.json` there. |
| `base` | Clean copy of the repo at the commit before the fix, with its own new git history of one commit and its dependencies installed. |
| `hidden_tests` | Folder whose files are copied over the work tree before the tests run. Keep it outside every template. |
| `reference_patch` | Diff of the real fix. The check command and the judge use it. |
| `prompt` | The task. It states the wanted behavior and names no file or symbol of the fix. |
| `model`, `effort` | Model and effort of every session. Use the ones the user works with. |
| `judge_model`, `judge_reps` | Model and number of grades for each patch. |
| `reps`, `parallel` | Sessions per arm, and how many run at the same time. |
| `budget_usd`, `timeout_s` | Limits of one session. |
| `allowed_tools` | Permission rules every arm gets, such as `Bash(npx vitest run:*)`. Leave a bare `Read` out: it lets the agent read outside its copy. |
| `leak_pattern` | Regular expression for the path of the original repo. The report names each run whose tool input matches it. |
| `diff_exclude` | Files a tool writes in the repo, such as its index. They stay out of the patch. |
| `tests` | List of `name` and `cmd`. Exit code 0 is a pass. The command runs without a shell, so `&&`, pipes and variables do not work. |
| `arms` | List of arms, below. |

## Arm

| Field | Meaning |
|---|---|
| `name` | Name in the tables. Uses a-z, 0-9 and `-`. |
| `template` | Folder that each session copies. For a tool arm it is `base` plus the index of the tool. |
| `mcp` | Value of `mcpServers` for this arm. |
| `allowed_tools` | Extra permission rules, such as `mcp__graft`. |
| `tool_prefix` | Start of the tool names, to count the calls to the tool. |
| `command_pattern` | Regular expression for the Bash commands that count as calls to the tool. |
| `args` | Extra `claude` arguments, such as `--plugin-dir` with its folder. |
| `env` | Environment variables for the session and its MCP servers. |

The control arm has `name` and `template` only.

## SpannerCG without Google Cloud

These steps ran on macOS with Docker Desktop and SpannerCG 0.1.19 in December 2026.

1. Start Spanner Omni without host networking. Its server listens on 127.0.0.1 inside the container, so a second container forwards the port. Ports 15000 and 15001 are taken inside the first one.

```bash
docker run -d --name scg-bench-omni -p 127.0.0.1:15000:25999 --cpus=4 --memory=7g -v scg-bench:/spanner \
  us-docker.pkg.dev/spanner-omni/images/spanner-omni:2026.r4-lts.1 start-single-server
docker run -d --name scg-bench-proxy --network container:scg-bench-omni alpine/socat@sha256:c20bdf9720e300a0bf4995b28f795e45ff76ad1ad154a659e8e5f4e8e91e9ef6 \
  TCP-LISTEN:25999,fork,reuseaddr TCP:127.0.0.1:15000
```

2. Set `HOME` and `XDG_CONFIG_HOME` to a scratch folder for each `spannercg` command and in the `env` of the MCP server. This keeps the setup out of the user's own agents.
3. Run `spannercg setup --backend omni --endpoint localhost:15000`.
4. Write `{ "repoId": "bench/<name>" }` to `spannercg.json` before `spannercg index`. Without a terminal and without a `repoId`, the command builds a local index only and still prints `Done`.
5. Build the SCIP file with `npx -y @sourcegraph/scip-typescript@0.6.2 index --output <file>`, then run `spannercg index --store-source --scip <file>`.
6. Move the `.spannercg` folder out of the template. An engineer's clone has none and reads the graph from Spanner.
7. Run `spannercg repos` and look for the `repoId`.
