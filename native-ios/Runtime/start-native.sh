#!/bin/sh
set -eu
ENGINE=/opt/codex-phone/engine
export PATH="$ENGINE/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export LD_LIBRARY_PATH="$ENGINE/lib"
export SSL_CERT_FILE="$ENGINE/certificates.pem"
export NODE_EXTRA_CA_CERTS="$ENGINE/certificates.pem"
export GIT_SSL_CAINFO="$ENGINE/certificates.pem"
export HOME=/root
export CODEX_PHONE_DATA_DIR=/opt/codex-phone/data

printf '%s\n' 'CODEX_PHONE_PROGRESS 正在检查内置运行组件…'
if [ ! -x "$ENGINE/bin/node" ] || [ ! -x "$ENGINE/bin/codex" ]; then
    printf '%s\n' 'CODEX_PHONE_ERROR 安装包中的运行组件缺失，请更新安装包。'
    exit 1
fi
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' >/dev/null 2>&1; then
    printf '%s\n' 'CODEX_PHONE_ERROR 内置 Node.js 未能启动，请检查安装包签名和运行环境。'
    exit 1
fi
printf '%s\n' 'CODEX_PHONE_PROGRESS 正在启动 Codex…'
exec node /opt/codex-phone/app/native-runtime.cjs
