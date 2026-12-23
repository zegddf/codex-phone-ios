#!/usr/bin/env bash
# Run from the phone's script editor. The key stays in this process environment.
set -eu

if [ ! -t 0 ]; then
  printf 'NEED_INTERACTIVE_TERMINAL\n'
  exit 1
fi

if ! IFS= read -r -s -p 'API Key: ' ZHEGUANG_API_KEY; then
  printf '\nKEY_INPUT_CANCELLED\n'
  exit 1
fi
printf '\n'

if [ -z "$ZHEGUANG_API_KEY" ]; then
  printf 'EMPTY_API_KEY\n'
  exit 1
fi

export ZHEGUANG_API_KEY

exec codex --no-daemon --sandbox workspace-write -C /var/minis/workspace
