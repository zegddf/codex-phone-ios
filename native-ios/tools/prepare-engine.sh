#!/bin/sh
# Run inside an official ARM64 Alpine container during the cloud build.
set -eu
OUTPUT="${1:?Supply the engine output directory}"
test "$(uname -m)" = aarch64
mkdir -p "$OUTPUT/bin" "$OUTPUT/lib" "$OUTPUT/libexec" "$OUTPUT/node_modules"

apk add --no-cache nodejs npm ca-certificates libstdc++
npm install --global --no-audit --no-fund @openai/codex@0.179.0
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) process.exit(1)'
test "$(codex --version)" = "codex-cli 0.179.0"

cp -L /usr/bin/node "$OUTPUT/libexec/node"
for library in /lib/*.so* /usr/lib/*.so*; do
    test -f "$library" || continue
    cp -L "$library" "$OUTPUT/lib/"
done
cp -RL "$(npm root --global)/@openai" "$OUTPUT/node_modules/"
cp /etc/ssl/certs/ca-certificates.crt "$OUTPUT/certificates.pem"
cat > "$OUTPUT/bin/node" <<'EOF'
#!/bin/sh
ENGINE="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
export LD_LIBRARY_PATH="$ENGINE/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export SSL_CERT_FILE="$ENGINE/certificates.pem"
export NODE_EXTRA_CA_CERTS="$ENGINE/certificates.pem"
exec "$ENGINE/libexec/node" "$@"
EOF
cat > "$OUTPUT/bin/codex" <<'EOF'
#!/bin/sh
ENGINE="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
export LD_LIBRARY_PATH="$ENGINE/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$ENGINE/bin/node" "$ENGINE/node_modules/@openai/codex/bin/codex.js" "$@"
EOF
chmod 755 "$OUTPUT/bin/node" "$OUTPUT/bin/codex" "$OUTPUT/libexec/node"
printf '%s\n' '{"codex":"0.179.0","architecture":"aarch64","format":1}' > "$OUTPUT/engine.json"

# Validate the copied payload without the globally installed commands.
PATH="$OUTPUT/bin:/bin" LD_LIBRARY_PATH="$OUTPUT/lib" "$OUTPUT/bin/node" --version
test "$(PATH="$OUTPUT/bin:/bin" "$OUTPUT/bin/codex" --version)" = "codex-cli 0.179.0"
# Verify the stdio protocol starts without a model, credentials, or network.
printf '%s\n' '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"codex_phone_build","version":"1.0.0"}}}' \
    | PATH="$OUTPUT/bin:/bin" "$OUTPUT/bin/codex" app-server --listen stdio:// \
    > "$OUTPUT/protocol-check.jsonl"
grep -q '"id":1' "$OUTPUT/protocol-check.jsonl"
rm "$OUTPUT/protocol-check.jsonl"
