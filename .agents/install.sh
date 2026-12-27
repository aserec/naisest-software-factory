#!/bin/bash
# Wires the agent-config copy at .agents/ into the project that contains it, for each harness.
# Usage, from the project root:
#   bash .agents/install.sh            # every harness
#   bash .agents/install.sh cursor codex   # some: claude cursor codex gemini copilot opencode
#   bash .agents/install.sh guard      # per-user command guard; writes under $HOME
# Safe to run again after each update. Merges into existing JSON and TOML, never overwrites them.
set -euo pipefail
command -v jq >/dev/null || { echo "install.sh needs jq" >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"
root="$(pwd)"
rel="${here#"$root"/}"
[ "$rel" != "$here" ] || { echo "Run this from the root of the project that contains $(basename "$here")/." >&2; exit 1; }

# Hook commands resolve the project root at run time, so the committed config works in every clone.
PROJ='${CLAUDE_PROJECT_DIR:-${CURSOR_PROJECT_DIR:-${GEMINI_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}}}'
hookcmd() { # $1 = script in hooks/, $2 = optional argument
  printf 'f="%s/%s/hooks/%s"; [ ! -f "$f" ] || bash "$f"%s' "$PROJ" "$rel" "$1" "${2:+ $2}"
}

merge() { # $1 = JSON file, $2 = jq filter, rest = jq args. Creates the file if missing.
  local f="$1" filter="$2" tmp; shift 2
  mkdir -p "$(dirname "$f")"
  [ -s "$f" ] || echo '{}' >"$f"
  tmp=$(mktemp "$f.XXXXXX") # next to the file: a bare mktemp writes outside what a sandbox allows
  jq "$@" "$filter" "$f" >"$tmp" && mv "$tmp" "$f"
}

# Claude-style hook list (Claude, Codex, Gemini): drop old entries for the same script, then add the current one.
HOOKS_WITHOUT='[(.hooks[$e] // [])[] | .hooks = [.hooks[]? | select((.command // "") | contains($s) | not)] | select(.hooks | length > 0)]'
UNHOOK=".hooks[\$e] = $HOOKS_WITHOUT"
CLAUDE_HOOK=".hooks[\$e] = ($HOOKS_WITHOUT"'
  + [{hooks: [{type: "command", command: $c} + (if $t == "" then {} else {timeout: ($t | tonumber)} end)]}
    + (if $m == "" then {} else {matcher: $m} end)])'
claude_hook() { # $1 = file, $2 = event, $3 = script, $4 = optional tool matcher, $5 = optional timeout in seconds
  merge "$1" "$CLAUDE_HOOK" --arg e "$2" --arg s "$rel/hooks/$3" --arg c "$(hookcmd "$3")" --arg m "${4:-}" --arg t "${5:-}"
}

# Session-start loaders. Each is its own hook entry: Claude Code swaps a hook string over 10,000 characters for a file path.
LOADERS="load-structured-output.sh load-working-rules.sh"
# Loader and skill this repo no longer ships. Each install takes their entries out of the project's config.
RETIRED_LOADER="load-fable-playbook.sh"
RETIRED_SKILL="fable-playbook"
claude_loaders() { # $1 = file, $2 = optional loaders, default $LOADERS
  local l
  merge "$1" "$UNHOOK" --arg e SessionStart --arg s "$rel/hooks/$RETIRED_LOADER"
  for l in ${2:-$LOADERS}; do claude_hook "$1" SessionStart "$l"; done
}

# Servers this repo no longer ships. The merges below only add, so each install takes these out of the project's config.
RETIRED='["graft"]'
servers() { jq -c '.mcpServers' "$here/mcp.json"; }

link_or_merge_mcp() { # $1 = path that reads {"mcpServers":{...}}. Links when free, merges into a project-owned file.
  local f="$1" up=""
  if [ -L "$f" ] || [ ! -e "$f" ]; then
    mkdir -p "$(dirname "$f")"
    case "$f" in */*) up="../" ;; esac # paths here are at most one folder deep
    ln -sfn "$up$rel/mcp.json" "$f"
  else
    merge "$f" '.mcpServers = $s + (.mcpServers // {}) | del(.mcpServers[$old[]])' --argjson s "$(servers)" --argjson old "$RETIRED"
  fi
}

claude() {
  mkdir -p .claude/skills
  for d in "$here"/skills/*/; do
    n=$(basename "$d")
    # A real folder here is the project's own copy of the skill; keep it.
    [ -d ".claude/skills/$n" ] && [ ! -L ".claude/skills/$n" ] && continue
    ln -sfn "../../$rel/skills/$n" ".claude/skills/$n"
  done
  # Drop links to skills this repo no longer ships.
  find .claude/skills -maxdepth 1 -type l -lname "*$rel/skills/*" ! -exec test -e {} \; -delete
  claude_settings
  output_style
}

# Claude Code gets structured-output as an output style, which sits in the system prompt, instead of a session-start hook.
# Written on every install, so a sync keeps it current. An outputStyle the project already sets wins.
output_style() {
  local s="$rel/skills/structured-output"
  mkdir -p .claude/output-styles
  { printf -- '---\nname: structured-output\ndescription: %s\nkeep-coding-instructions: true\n---\n\n' \
      'Lay out each chat reply under fixed headings and cut AI tells.'
    bash "$here/hooks/load-skill.sh" text \
      "Word swaps are in $s/references/word-swaps.md. Examples, Limitations and Troubleshooting are in $s/SKILL.md. Read them when a check fails." \
      structured-output/SKILL.md structured-output/references/unslop-rules.md
  } >.claude/output-styles/structured-output.md
  merge .claude/settings.json '.outputStyle //= "structured-output"'
}

claude_settings() { # Also read by Copilot CLI, and by VS Code with chat.useClaudeHooks.
  link_or_merge_mcp .mcp.json
  # structured-output reaches Claude Code through output_style. Copilot reads these hooks but has no output styles, so it goes without.
  merge .claude/settings.json "$UNHOOK" --arg e SessionStart --arg s "$rel/hooks/load-structured-output.sh"
  claude_loaders .claude/settings.json "load-working-rules.sh"
  # Jev: guard tool calls, screen tool output, advise /clear, /compact or a handoff. Passes everything without a Jev key.
  claude_hook .claude/settings.json PreToolUse jev.sh 'Bash|Write|Edit' 10
  claude_hook .claude/settings.json PostToolUse jev.sh 'Read|Bash|WebFetch' 10
  claude_hook .claude/settings.json UserPromptSubmit jev.sh '' 10
  # savvy-progress makes subagents call its progress tool alone, one extra call that resends the whole context:
  # 338 such calls and 41M tokens in 30 days. A value the project already sets wins.
  # superpowers loads its skill-check rules into every session and lists 14 model-invoked skills. It stays off even when the project turns it on.
  merge .claude/settings.json '.enabledPlugins = {"savvy-progress@claude-kit": false} + (.enabledPlugins // {}) + {"superpowers@claude-plugins-official": false}'
}

cursor() { # Skills: reads .agents/skills natively. Plugins: workspaceOpen loads .agents/plugins when that folder has any.
  link_or_merge_mcp .cursor/mcp.json
  local l
  merge .cursor/hooks.json '.hooks.sessionStart = [(.hooks.sessionStart // [])[] | select((.command // "") | contains($s) | not)]' \
    --arg s "$rel/hooks/$RETIRED_LOADER"
  for l in $LOADERS; do
    merge .cursor/hooks.json '.version //= 1
      | .hooks.sessionStart = [(.hooks.sessionStart // [])[] | select((.command // "") | contains($s) | not)] + [{command: $c}]' \
      --arg s "$rel/hooks/$l" --arg c "$(hookcmd "$l" cursor)"
  done
  if [ -n "$(find "$here/plugins" -mindepth 1 -maxdepth 1 -type d -print -quit 2>/dev/null)" ]; then
    merge .cursor/hooks.json '.version //= 1
      | .hooks.workspaceOpen = [(.hooks.workspaceOpen // [])[] | select((.command // "") | contains($s) | not)] + [{command: $c}]' \
      --arg s "$rel/hooks/load-plugins.sh" --arg c "$(hookcmd load-plugins.sh)"
  else
    merge .cursor/hooks.json '.hooks.workspaceOpen = [(.hooks.workspaceOpen // [])[] | select((.command // "") | contains($s) | not)]
      | if (.hooks.workspaceOpen | length) == 0 then del(.hooks.workspaceOpen) else . end' \
      --arg s "$rel/hooks/load-plugins.sh"
  fi
}

codex() { # Skills: reads .agents/skills natively. Config and hooks load only in trusted projects.
  local f=.codex/config.toml name
  mkdir -p .codex
  touch "$f"
  for name in $(jq -r '.mcpServers | keys[]' "$here/mcp.json"); do
    grep -q "^\[mcp_servers\.$name\]" "$f" && continue
    { echo; echo "[mcp_servers.$name]"
      jq -r --arg n "$name" '.mcpServers[$n] | if .url then "url = \(.url | @json)"
        else "command = \(.command | @json)\nargs = \((.args // []) | @json)" end' "$here/mcp.json"
    } >>"$f"
  done
  # Drop the table of each retired server, up to the next table.
  for name in $(jq -rn --argjson old "$RETIRED" '$old[]'); do
    grep -q "^\[mcp_servers\.$name[].]" "$f" || continue
    local tmp; tmp=$(mktemp "$f.XXXXXX")
    awk -v t="[mcp_servers.$name" '/^\[/ { c = substr($0, length(t) + 1, 1); skip = index($0, t) == 1 && (c == "]" || c == ".") } !skip' "$f" >"$tmp" && mv "$tmp" "$f"
  done
  claude_loaders .codex/hooks.json
}

gemini() { # Skills: reads .agents/skills natively. Project hooks must be trusted again after a change.
  merge .gemini/settings.json '.mcpServers = ($s | map_values(if .url then {httpUrl: .url} else del(.type) end)) + (.mcpServers // {}) | del(.mcpServers[$old[]])' \
    --argjson s "$(servers)" --argjson old "$RETIRED"
  claude_loaders .gemini/settings.json
}

copilot() { # Skills: reads .agents/skills natively. CLI reads .mcp.json and .claude/settings.json hooks.
  claude_settings
  merge .vscode/mcp.json '.servers = ($s | map_values(if .url then {type: "http", url: .url} else {type: "stdio"} + del(.type) end)) + (.servers // {}) | del(.servers[$old[]])' \
    --argjson s "$(servers)" --argjson old "$RETIRED"
}

opencode() { # Skills: reads .agents/skills natively. No shell hooks, so the skill loads through instructions.
  merge opencode.json '."$schema" //= "https://opencode.ai/config.json"
    | .mcp = ($s | map_values(if .url then {type: "remote", url: .url} else {type: "local", command: ([.command] + (.args // []))} end)) + (.mcp // {}) | del(.mcp[$old[]])
    | .instructions = ((.instructions // []) | map(select(startswith($gone) | not)) | . + ($i - .))' \
    --arg gone "$rel/skills/$RETIRED_SKILL/" \
    --argjson s "$(servers)" --argjson old "$RETIRED" \
    --argjson i "$(jq -cn --arg r "$rel" '["structured-output/SKILL.md", "structured-output/references/unslop-rules.md",
      "working-rules/SKILL.md"] | map($r + "/skills/" + .)')"
}

guard() {
  local g="$HOME/.agents/hooks/deny-dangerous.sh"
  mkdir -p "$HOME/.agents/hooks"
  cp "$here"/hooks/deny-dangerous.sh "$here"/hooks/dangerous-patterns.txt "$here"/hooks/test-guard.sh "$HOME/.agents/hooks/"
  chmod +x "$HOME"/.agents/hooks/*.sh
  local entry='.hooks.PreToolUse = [(.hooks.PreToolUse // [])[] | select(any(.hooks[]?; .command == $c) | not)] + [{matcher: "Bash", hooks: [{type: "command", command: $c}]}]'
  [ ! -d "$HOME/.claude" ] || { merge "$HOME/.claude/settings.json" "$entry" --arg c "$g"; echo "guard: Claude Code"; }
  [ ! -d "$HOME/.codex" ] || { merge "$HOME/.codex/hooks.json" "$entry" --arg c "$g"; echo "guard: Codex (run /hooks in Codex and trust the entry)"; }
  [ ! -d "$HOME/.cursor" ] || {
    merge "$HOME/.cursor/hooks.json" '.version //= 1
      | .hooks.beforeShellExecution = [(.hooks.beforeShellExecution // [])[] | select(.command != $c)] + [{command: $c, failClosed: false}]' \
      --arg c "$g cursor"
    echo "guard: Cursor"
  }
  echo "Other agents: see docs/global-guard.md in the agent-config repo"
  "$HOME/.agents/hooks/test-guard.sh" | tail -n 1
}

[ $# -gt 0 ] || set -- claude cursor codex gemini copilot opencode
for h in "$@"; do
  case "$h" in
    claude|cursor|codex|gemini|copilot|opencode|guard) "$h"; echo "done: $h" ;;
    *) echo "unknown harness: $h (use claude cursor codex gemini copilot opencode guard)" >&2; exit 1 ;;
  esac
done
