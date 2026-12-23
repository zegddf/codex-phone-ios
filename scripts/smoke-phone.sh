#!/bin/sh
# Run on the phone, after its existing Codex configuration has been set up.
# This makes real model requests; it never prints or modifies the API key.
set -eu

node -e 'const ok=Boolean(process.env.ZHEGUANG_API_KEY?.trim()); console.log(ok ? "KEY_READY" : "KEY_MISSING"); process.exit(ok ? 0 : 1)'

phone_probe_dir=$(mktemp -d /tmp/codex-e2e.XXXXXX)
printf 'TEST_DIR=%s\n' "$phone_probe_dir"

codex exec --skip-git-repo-check --sandbox workspace-write --json -C "$phone_probe_dir" \
  '执行一个最小工具测试。必须使用两次独立的工具调用：第一次仅在当前工作目录创建 codex-e2e.txt，文件内容严格为 CODEX_E2E_OK 加一个换行；第一次完成后，第二次工具调用读取这个文件。禁止把创建与读取放在同一次工具调用中。不要读取环境变量、配置或其他文件，不要通过工具联网，不安装依赖。最后只回复第二次读取到的文本。'

node -e 'const fs=require("node:fs"),path=require("node:path");try{const text=fs.readFileSync(path.join(process.argv[1],"codex-e2e.txt"),"utf8");if(text!=="CODEX_E2E_OK\n")throw new Error();console.log("FILE_CHECK_OK")}catch{console.error("FILE_CHECK_FAILED");process.exitCode=1}' "$phone_probe_dir"
