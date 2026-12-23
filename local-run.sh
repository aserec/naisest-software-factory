#!/usr/bin/env bash
# Local trial of the build pipeline on one ticket of FACTORY_TARGET, the name of a file in targets/. Needs
# FACTORY_DASHBOARD_TOKEN (the dashboard's value), and GL_TOKEN or FACTORY_GITHUB_TOKEN for the target's tracker and code host. FACTORY_DASHBOARD_URL defaults to https://localhost:3000, trusted through mkcert's root CA.
# Usage: ./local-run.sh <ticket iid> [step to start from]
# With a step, the run goes on from that step with the kept run/ dir (its record and clone) instead of starting over.
# A round (local-factory.sh sets FACTORY_BUILD_PIPELINE_ID and FACTORY_MR_IID): the event step restores that build run from <repo>.runs.
# FACTORY_WORK_DIR: the folder that holds this run's run/ (default: the repo). local-factory.sh gives each parallel run its
# own, with its own secret files and browsers dir. To go on from a step there, pass the same FACTORY_WORK_DIR.
# FACTORY_PORT: the port {port} in the .factory.yml commands stands for (default 3910), one per parallel run.
set -euo pipefail
iid=${1:?usage: ./local-run.sh <ticket iid> [step to start from]}
from=${2:-}
cd "$(dirname "$0")"
# .env in the repo root (git-ignored, see .env.example): NAME=value lines, no quotes. .env wins over the same name set in the shell always.
while IFS='=' read -r k v || [ -n "$k" ]; do [[ $k =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && export "$k=$v"; done < <(cat .env 2>/dev/null); unset k v
root=$PWD
work=${FACTORY_WORK_DIR:-$root}
slot=${FACTORY_WORK_DIR:+-$(basename "$FACTORY_WORK_DIR")}
mkdir -p "$work" && cd "$work"
# FACTORY_PIPELINE=finish (set by this script itself): the finish run of build run FACTORY_BUILD_PIPELINE_ID, which merges change FACTORY_MR_IID.
pipeline=${FACTORY_PIPELINE:-build}
steps=(event triage prepare-patch code-review precommit-gate risk-check decision)
[ "$pipeline" = build ] || steps=(apply verify result-saved)
if [ -n "$from" ]; then
  case " ${steps[*]} " in *" $from "*) ;; *) echo "unknown step $from, use one of: ${steps[*]}"; exit 1 ;; esac
  [ -f run/record.json ] || { echo "no run/record.json to go on from"; exit 1; }
fi
target=${FACTORY_TARGET:?set FACTORY_TARGET to the name of a file in targets/}
[ -f "$root/targets/$target.yml" ] || { echo "no targets/$target.yml"; exit 1; }
[ -n "${GL_TOKEN:-}${FACTORY_GITHUB_TOKEN:-}" ] || { echo "set GL_TOKEN or FACTORY_GITHUB_TOKEN"; exit 1; }
: "${FACTORY_DASHBOARD_TOKEN:?FACTORY_DASHBOARD_TOKEN is not set}"
secrets="$root/.cache/tmp${slot:+/${slot#-}}" # under the only dir the CI adapter reads secret files from
mkdir -p "$secrets"
# The pnpm store all local runs share: the agents' pnpm, the install and the gate.
# Not in .cache: the agents' sandbox denies that whole dir (rootReads), and a deny inside the readable checkout wins over allowRead.
store="${XDG_DATA_HOME:-$HOME/.local/share}/software-factory/pnpm-store"
# The first run on macOS fills it with a copy-on-write clone of the store it had in .cache, or else of your own, so installs
# reuse it instead of downloading every package. The clone gets its name once it is complete, since two slots can start at
# once. A failed one stops no run: pnpm downloads what is missing.
if [ ! -d "$store/v11" ] && [ "$(uname)" = Darwin ]; then
  for src in "$root/.cache/pnpm-store/v11" "$HOME/Library/pnpm/store/v11"; do
    [ -d "$src" ] || continue
    echo "== copying the pnpm store (first run only)"
    mkdir -p "$store" "$store.$$"
    # The mv fails when the clone of another slot got the name just before: this run goes on with that one.
    if cp -cR "$src" "$store.$$/" && [ ! -d "$store/v11" ]; then mv "$store.$$/v11" "$store/" || true; fi
    rm -rf "$store.$$"
    break
  done
fi
mkdir -p "$store"
# One shared git copy of each target, which every run's clone borrows from (sharedRepo in factory/repo.ts).
# Never delete it while a saved run in .cache/runs or a slot may still go on: their clones need it.
# Not in .cache: the agents' sandbox denies that whole dir (rootReads), and a deny inside the readable checkout wins over allowRead.
gitcache="${XDG_DATA_HOME:-$HOME/.local/share}/software-factory/git"
# Chromium for the screenshots and e2e tests, installed once with: (cd <target> && npx playwright install chromium)
browsers=${PLAYWRIGHT_BROWSERS_PATH:-$HOME/Library/Caches/ms-playwright}
if [ "$(uname)" = Darwin ] && [ -d "$browsers" ]; then
  # The macOS sandbox denies mach-register, so Chromium's child-process port server kills it at start
  # (bootstrap_check_in ... Permission denied). One process needs no such server. This copy of the browsers dir
  # links every file but swaps each headless shell for a script that adds --single-process, so the target's own
  # playwright screenshot and playwright test work unchanged. Headed Chromium is not swapped: the agent runs headless.
  sandboxed="$HOME/Library/Caches/ms-playwright-sandbox$slot"
  rm -rf "$sandboxed" && mkdir -p "$sandboxed"
  for entry in "$browsers"/*; do
    case "$(basename "$entry")" in
      chromium_headless_shell-*)
        # In the C locale a file such as DEPENDENCIES_VALIDATED sorts before the browser dir, so make the dir first.
        mkdir -p "$sandboxed/$(basename "$entry")"
        for sub in "$entry"/*; do
          dest="$sandboxed/$(basename "$entry")/$(basename "$sub")"
          if [ -d "$sub" ]; then
            mkdir -p "$dest" && ln -s "$sub"/* "$dest/"
            rm "$dest/chrome-headless-shell" && printf '#!/bin/sh\nexec "%s" --single-process "$@"\n' "$sub/chrome-headless-shell" > "$dest/chrome-headless-shell" && chmod +x "$dest/chrome-headless-shell"
          else
            ln -s "$sub" "$dest"
          fi
        done ;;
      *) ln -s "$entry" "$sandboxed/" ;;
    esac
  done
  browsers=$sandboxed
fi
if [ -n "$from" ]; then
  rm -f run/stop # a stop skips every later step
  while [ "${steps[0]}" != "$from" ]; do steps=("${steps[@]:1}"); done
else
  rm -rf ./run # each trial starts with a new run record
fi
# Each run has its own number, the build run its change names, so a later round can restore it from $runs.
# The clock in seconds, one up while another run took that number: mkdir reserves it, so parallel runs never share one.
runs="$root/.cache/runs"
mkdir -p run "$runs"
if [ -f run/run-id ]; then
  run_id=$(cat run/run-id)
else
  run_id=$(date +%s)
  while ! mkdir "$runs/$run_id" 2>/dev/null; do run_id=$((run_id + 1)); done
  trap 'rmdir "$runs/$run_id" 2>/dev/null || true' EXIT # a run that ended early keeps no empty reservation
fi
echo "$run_id" > run/run-id
tsx=$(cd "$root" && node -p 'require("url").pathToFileURL(require.resolve("tsx")).href') # cwd is $work: a bare tsx is not found there
# A resume skips the event step, so the ticket is moved back to running first.
[ -z "$from" ] || steps=(resume "${steps[@]}")
# The key variable of each model provider, seams.local.yml included (factory/local-config.ts): env -i passes on the ones that are set.
provider_keys=$(cd "$root" && node --import "$tsx" --input-type=module -e 'const { loadSeams, providerKeys } = await import("./factory/config.ts"); console.log(providerKeys(loadSeams()).join(" "))')
for step in "${steps[@]}"; do
  echo "== $step"
  failed=""
  # The step reads the files and deletes them. Only a token that is set gets a file and a variable.
  tokens=()
  [ -z "${GL_TOKEN:-}" ] || { printf %s "$GL_TOKEN" > "$secrets/gl"; tokens+=(FACTORY_GITLAB_TOKEN="$secrets/gl"); }
  [ -z "${FACTORY_GITHUB_TOKEN:-}" ] || { printf %s "$FACTORY_GITHUB_TOKEN" > "$secrets/gh"; tokens+=(FACTORY_GITHUB_TOKEN="$secrets/gh"); }
  [ -z "${FACTORY_BOT_GITHUB_TOKEN:-}" ] || { printf %s "$FACTORY_BOT_GITHUB_TOKEN" > "$secrets/ghbot"; tokens+=(FACTORY_BOT_GITHUB_TOKEN="$secrets/ghbot"); }
  [ -z "${FACTORY_BOT_GITLAB_TOKEN:-}" ] || { printf %s "$FACTORY_BOT_GITLAB_TOKEN" > "$secrets/glbot"; tokens+=(FACTORY_BOT_GITLAB_TOKEN="$secrets/glbot"); }
  [ -z "${TEAMS_WEBHOOK_URL:-}" ] || { printf %s "$TEAMS_WEBHOOK_URL" > "$secrets/teams"; tokens+=(TEAMS_WEBHOOK_URL="$secrets/teams"); }
  [ -z "${SLACK_WEBHOOK_URL:-}" ] || { printf %s "$SLACK_WEBHOOK_URL" > "$secrets/slack"; tokens+=(SLACK_WEBHOOK_URL="$secrets/slack"); }
  printf %s "$FACTORY_DASHBOARD_TOKEN" > "$secrets/dash"
  # env -i drops the shell's variables, so each provider key that is set is passed on by name (the Team plan token among them).
  for k in $provider_keys; do [ -z "${!k:-}" ] || tokens+=("$k=${!k}"); done
  # Its own Claude config, as the worker has: your ~/.claude hooks, plugins and CLAUDE.md must not reach the agents.
  env -i PATH="$PATH" HOME="$HOME" CLAUDE_CONFIG_DIR="$PWD/run/claude-home" PLAYWRIGHT_BROWSERS_PATH="$browsers" CI_SERVER_URL=https://gitlab.example.com \
    CI_PROJECT_ID=1 CI_PIPELINE_ID=1 FACTORY_RUN_ID="$run_id" FACTORY_PIPELINE="$pipeline" FACTORY_LOCAL_FINISH=1 FACTORY_TARGET="$target" \
    FACTORY_WORK_ITEM_IID="$iid" FACTORY_ID="${FACTORY_ID:-}" FACTORY_PORT="${FACTORY_PORT:-}" FACTORY_BUILD_PIPELINE_ID="${FACTORY_BUILD_PIPELINE_ID:-}" FACTORY_MR_IID="${FACTORY_MR_IID:-}" FACTORY_SKIP_APPLY="${FACTORY_SKIP_APPLY:-}" FACTORY_GIT_EMAIL="${FACTORY_GIT_EMAIL:-}" "${tokens[@]}" FACTORY_DASHBOARD_TOKEN="$secrets/dash" FACTORY_DASHBOARD_URL="${FACTORY_DASHBOARD_URL:-https://localhost:3000}" NODE_EXTRA_CA_CERTS="${NODE_EXTRA_CA_CERTS:-$HOME/Library/Application Support/mkcert/rootCA.pem}" FACTORY_PNPM_STORE="$store" FACTORY_GIT_CACHE="$gitcache" TENSORX_API_KEY="${TENSORX_API_KEY:-}" CELERIS_API_KEY="${CELERIS_API_KEY:-}" \
    node --import "$tsx" "$root/$([ "$step" = resume ] && echo factory/local-resume.ts || echo "factory/steps/$step.ts")" || failed=$?
  # A round's event step restored the earlier run's run/ and its run-id: this run keeps its own number.
  [ "$step" != event ] || echo "$run_id" > run/run-id
  # The gate pushed, so the change names this run now, and its copy is only made after the last step. If the run dies before that,
  # this mark tells local-factory.sh (keep_pushed) to keep run/. The same when a step fails after the push, in the gate step or later.
  # A gate step that skipped or paused pushed nothing: the record has no push after the event step (as `pushed` in factory/record.ts).
  # In a run that went on after the gate step, the decision step makes the change name it.
  if [[ $step = precommit-gate || $step = decision ]] && node -e 'const s = JSON.parse(require("fs").readFileSync("run/record.json", "utf8")).steps; process.exit(s.slice(s.map((x) => x.step).lastIndexOf("event") + 1).some((x) => x.step === "decision" || (x.step === "precommit-gate" && x.data.passed)) ? 0 : 1)' 2>/dev/null; then
    touch run/pushed
  fi
  [ -z "$failed" ] || exit "$failed" # a failed step ends the run
done
# As the worker does after each run: pruneRuns (factory/worker.ts) deletes the saved runs no ticket can continue from,
# a blocked ticket's runs too, and keeps this run unless it blocked. The worker path sits in the code, not in argv:
# worker.ts starts the worker when argv[1] ends with worker.ts.
prune_runs() {
  node --import "$tsx" --input-type=module -e "const { pruneRuns } = await import('$root/factory/worker.ts'); const gone = pruneRuns(process.argv[1], process.argv[2], new Date(), [process.argv[3]]); if (gone.length) console.log('deleted the saved runs no ticket can continue from: ' + gone.join(' '))" "$runs" "$root/.cache/queue" "$run_id"
}
# A blocked run never continues: keep only its record, so pruneRuns deletes the saved runs of its ticket, this one
# too. After a round it leaves the build run the change names, for the next round. run/ goes as well.
# last: the run's last step, or paused when that step saved a pause (`paused` in factory/record.ts): the usage limit, a stop or a switch.
last=$(node -p 'const s = JSON.parse(require("fs").readFileSync("run/record.json", "utf8")).steps?.at(-1); s?.data?.limit || s?.data?.stopped ? "paused" : s?.step' 2>/dev/null || true)
if [ "$last" = blocked ]; then
  mkdir -p "$runs/$run_id/run" && cp run/record.json "$runs/$run_id/run/"
  rm -rf ./run
  prune_runs
  exit 0
fi
# As the worker does: keep run/ without node_modules or .venv (its scripts name this slot's path; install rebuilds it), with `ok` once decision ended well or the run paused, for a later round or resume.
# .next is the target's build output, about 900 MB a run; the gate builds it again. Neither has a leading slash: they may sit in any
# folder of the target, such as apps/backend.
mkdir -p "$runs/$run_id"
rsync -a --delete --exclude /pushed --exclude /target/node_modules --exclude .venv --exclude .next run/ "$runs/$run_id/run/"
prune_runs
[ "$pipeline" = build ] || exit 0 # only a build run vouches with `ok`, as in the worker
# And only one a later run can go on from, as the worker's decisionOk: its decision step ran, or it paused and the steps after that skipped.
# A round the event step did not start saved only its record. Marked ok it would be the ticket's newest build run, and pruneRuns would
# delete the one to go on from.
case "$last" in decision | paused) ;; *) exit 0 ;; esac
touch "$runs/$run_id/ok"
rm -f run/pushed
# The decision step queued a finish run for this build when it decided to merge. The worker would take it from the queue;
# here this script runs it, in a new run/ and with a run number of its own. Older queue files belong to no live run and stay.
queued=$(grep -l "\"buildRun\":\"$run_id\"" "$root/.cache/queue"/*.json 2>/dev/null | xargs grep -l '"kind":"finish"' 2>/dev/null | head -1 || true)
if [ -n "$queued" ]; then
  change=$(sed -n 's/.*"change":"\([0-9]*\)".*/\1/p' "$queued")
  rm -f "$queued"
  trap - EXIT # this run is saved: keep its reservation
  echo "== finish run of change $change"
  FACTORY_PIPELINE=finish FACTORY_BUILD_PIPELINE_ID="$run_id" FACTORY_MR_IID="$change" "$root/local-run.sh" "$iid"
fi
