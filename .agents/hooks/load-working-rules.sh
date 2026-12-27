#!/bin/bash
# Session-start hook. Loads the user's working rules into every session.
# Registered by install.sh. Pass "cursor" for Cursor's output shape. See load-skill.sh.
s="$(cd "$(dirname "$0")/.." && pwd)/skills"
exec bash "$(dirname "$0")/load-skill.sh" "${1:-}" \
  "Follow these working rules on every task in this session. The full file is $s/working-rules/SKILL.md." \
  working-rules/SKILL.md
