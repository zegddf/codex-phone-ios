#!/bin/bash
set -euo pipefail

TASK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOST_TOOLS="$TASK_ROOT/native-ios/build/host-tools"
HOST_BIN="$HOST_TOOLS/bin"
LIBARCHIVE_PREFIX="$HOST_TOOLS/libarchive"
MESON_ROOT="$HOST_TOOLS/meson-1.9.2"

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "The iOS build tools require macOS." >&2
    exit 1
fi

mkdir -p "$HOST_BIN" "$HOST_TOOLS/downloads"
PYTHON="$(command -v python3)"
MACOS_SDK="$(xcrun --sdk macosx --show-sdk-path)"
printf '#!/bin/sh\nexec xcrun --sdk macosx clang -isysroot "%s" -mmacosx-version-min=13.0 "$@"\n' \
    "$MACOS_SDK" > "$HOST_BIN/cc"
chmod +x "$HOST_BIN/cc"
LLVM_PREFIX=""
for LLVM_FORMULA in llvm@20 llvm@18; do
    LLVM_CANDIDATE="$(brew --prefix "$LLVM_FORMULA")"
    if [[ -x "$LLVM_CANDIDATE/bin/clang" ]]; then
        LLVM_PREFIX="$LLVM_CANDIDATE"
        break
    fi
done
echo "Using the preinstalled compiler at $LLVM_PREFIX"
if [[ -z "$LLVM_PREFIX" ]]; then
    echo "The runner does not have a documented LLVM 18 or LLVM 20 compiler." >&2
    exit 1
fi
command -v ninja >/dev/null
command -v go >/dev/null

LLD_PREFIX="$LLVM_PREFIX"
if [[ ! -x "$LLD_PREFIX/bin/ld.lld" ]]; then
    LLD_PREFIX="$(brew --prefix lld@20)"
fi
if [[ ! -x "$LLD_PREFIX/bin/ld.lld" ]]; then
    case "$(uname -m)" in
        x86_64) LLD_BOTTLE_TAG="sonoma" ;;
        arm64) LLD_BOTTLE_TAG="arm64_tahoe" ;;
        *) echo "Unsupported Mac architecture." >&2; exit 1 ;;
    esac
    echo "Installing the LLD 20 binary package; LLVM and zstd are already on the runner."
    export HOMEBREW_NO_AUTO_UPDATE=1
    export HOMEBREW_NO_INSTALL_UPGRADE=1
    brew --prefix zstd >/dev/null
    brew fetch --bottle-tag="$LLD_BOTTLE_TAG" lld@20
    LLD_BOTTLE="$(brew --cache --bottle-tag="$LLD_BOTTLE_TAG" lld@20)"
    brew install --ignore-dependencies "$LLD_BOTTLE"
fi
"$LLD_PREFIX/bin/ld.lld" --version

fetch_verified() {
    local url="$1" destination="$2" expected="$3"
    if [[ ! -f "$destination" ]]; then
        curl --fail --location --retry 3 --connect-timeout 20 --max-time 600 \
            "$url" --output "$destination"
    fi
    printf '%s  %s\n' "$expected" "$destination" | shasum -a 256 --check
}

if [[ ! -f "$MESON_ROOT/meson.py" ]]; then
    MESON_ARCHIVE="$HOST_TOOLS/downloads/meson-1.9.2.tar.gz"
    fetch_verified \
        "https://github.com/mesonbuild/meson/releases/download/1.9.2/meson-1.9.2.tar.gz" \
        "$MESON_ARCHIVE" \
        "3499b59bb23982496e01e57b4103ac2f826f9c3a3f59e507a0a832487fe55e3d"
    tar -xzf "$MESON_ARCHIVE" -C "$HOST_TOOLS"
fi
printf '#!/bin/sh\nexec "%s" "%s/meson.py" "$@"\n' "$PYTHON" "$MESON_ROOT" > "$HOST_BIN/meson"
chmod +x "$HOST_BIN/meson"

if [[ ! -f "$LIBARCHIVE_PREFIX/lib/pkgconfig/libarchive.pc" ]]; then
    LIBARCHIVE_ARCHIVE="$HOST_TOOLS/downloads/libarchive-3.8.2.tar.xz"
    fetch_verified \
        "https://github.com/libarchive/libarchive/releases/download/v3.8.2/libarchive-3.8.2.tar.xz" \
        "$LIBARCHIVE_ARCHIVE" \
        "db0dee91561cbd957689036a3a71281efefd131d35d1d98ebbc32720e4da58e2"
    tar -xf "$LIBARCHIVE_ARCHIVE" -C "$HOST_TOOLS"
    (
        cd "$HOST_TOOLS/libarchive-3.8.2"
        CC="$HOST_BIN/cc" ./configure \
            --prefix="$LIBARCHIVE_PREFIX" \
            --enable-shared --disable-static \
            --disable-bsdtar --disable-bsdcpio --disable-bsdcat --disable-bsdunzip \
            --without-iconv --without-lz4 --without-zstd \
            --without-lzma --without-bz2lib --without-libb2 --without-lzo2 \
            --without-mbedtls --without-nettle --without-openssl \
            --without-xml2 --without-expat || {
                cat config.log
                exit 1
            }
        make -j"$(sysctl -n hw.ncpu)"
        make install
    )
fi

export PATH="$HOST_BIN:$LLVM_PREFIX/bin:$LLD_PREFIX/bin:$PATH"
export PKG_CONFIG_PATH="$LIBARCHIVE_PREFIX/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
if [[ -n "${GITHUB_PATH:-}" ]]; then
    printf '%s\n%s\n%s\n' "$HOST_BIN" "$LLVM_PREFIX/bin" "$LLD_PREFIX/bin" >> "$GITHUB_PATH"
fi
if [[ -n "${GITHUB_ENV:-}" ]]; then
    printf 'PKG_CONFIG_PATH=%s\n' "$PKG_CONFIG_PATH" >> "$GITHUB_ENV"
fi

meson --version
clang --version
go version
pkg-config --modversion libarchive
