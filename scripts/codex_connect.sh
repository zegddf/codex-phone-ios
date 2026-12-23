#!/usr/bin/env bash
# Run this file from the phone's script editor. Enter the key only at its prompt.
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
exec codex exec --skip-git-repo-check --sandbox read-only \
  '不要调用任何工具，只回复 CODEX_CONNECTED。'
