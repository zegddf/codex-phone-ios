#!/bin/sh
set -eu
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export HOME=/root
export CODEX_PHONE_DATA_DIR=/opt/codex-phone/data

printf '%s\n' 'CODEX_PHONE_PROGRESS 正在检查手机运行环境…'
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    printf '%s\n' 'CODEX_PHONE_PROGRESS 首次启动，正在下载运行组件…'
    apk add --no-cache nodejs npm ca-certificates libstdc++ >&2
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
    printf '%s\n' 'CODEX_PHONE_PROGRESS 正在更新运行组件…'
    apk add --no-cache --upgrade nodejs npm >&2
    node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)'
fi
if ! command -v codex >/dev/null 2>&1 || [ "$(codex --version 2>/dev/null)" != 'codex-cli 0.179.0' ]; then
    printf '%s\n' 'CODEX_PHONE_PROGRESS 首次启动，正在安装官方 Codex…'
    npm install --global --no-audit --no-fund @openai/codex@0.179.0 >&2
fi
printf '%s\n' 'CODEX_PHONE_PROGRESS 正在启动 Codex…'
exec node /opt/codex-phone/app/native-runtime.cjs
