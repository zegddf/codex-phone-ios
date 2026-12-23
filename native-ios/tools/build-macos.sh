#!/bin/bash
set -euo pipefail

TASK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BUILD_ROOT="$TASK_ROOT/native-ios/build"
UPSTREAM="$BUILD_ROOT/OpenMinis"
UPSTREAM_COMMIT="91901db77349579890c2449d607a19e93caf5274"
ISH_COMMIT="8a61cd5d3a6e226d6a56cfd556123b8658225f69"
BUILD_MODE="${1:-all}"

case "$BUILD_MODE" in
    all|dependencies|app) ;;
    *) echo "Use all, dependencies, or app." >&2; exit 1 ;;
esac

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "The iOS build requires macOS and Xcode." >&2
    exit 1
fi
xcodebuild -version
REQUIRED_TOOLS=(git python3 node)
if [[ "$BUILD_MODE" != "app" ]]; then
    source "$TASK_ROOT/native-ios/tools/setup-macos.sh"
    REQUIRED_TOOLS+=(meson ninja go)
fi
for executable in "${REQUIRED_TOOLS[@]}"; do
    command -v "$executable" >/dev/null || { echo "Missing build tool: $executable" >&2; exit 1; }
done

mkdir -p "$BUILD_ROOT"
if [[ ! -d "$UPSTREAM/.git" ]]; then
    git clone --no-checkout https://github.com/OpenMinis/OpenMinis.git "$UPSTREAM"
    git -C "$UPSTREAM" checkout "$UPSTREAM_COMMIT"
fi
if [[ "$(git -C "$UPSTREAM" rev-parse HEAD)" != "$UPSTREAM_COMMIT" ]]; then
    echo "The build checkout does not match the pinned upstream commit." >&2
    exit 1
fi
git -C "$UPSTREAM" submodule update --init --recursive deps/ish
test "$(git -C "$UPSTREAM/deps/ish" rev-parse HEAD)" = "$ISH_COMMIT"

python3 "$TASK_ROOT/native-ios/tools/prepare.py" \
    --upstream "$UPSTREAM" --bundle-id "${IOS_BUNDLE_ID:-dev.codexphone.personal}"
if [[ "$BUILD_MODE" != "dependencies" ]]; then
    test -f "$BUILD_ROOT/engine/bin/node"
    test -f "$BUILD_ROOT/engine/bin/codex"
    test -f "$BUILD_ROOT/engine/engine.json"
    python3 - "$BUILD_ROOT/engine" "$UPSTREAM/src/ios/CodexPhoneRuntime.bundle/engine" <<'PY'
import pathlib, shutil, sys
source, destination = map(pathlib.Path, sys.argv[1:])
shutil.copytree(source, destination, dirs_exist_ok=True)
PY
fi
xcrun swiftc -frontend -parse "$TASK_ROOT"/native-ios/Sources/*.swift
xcrun swiftc "$TASK_ROOT/native-ios/Sources/CodexPhoneModels.swift" \
    "$TASK_ROOT/native-ios/tests/ProtocolTests.swift" -o "$BUILD_ROOT/native-protocol-tests"
"$BUILD_ROOT/native-protocol-tests"
cd "$TASK_ROOT"
node --test tests/*.test.cjs
cd "$UPSTREAM"
if [[ "$BUILD_MODE" != "app" ]]; then
    ./deps/build_lame.sh
    ./deps/build_ffmpeg.sh
    ./deps/build_ish.sh
    ./deps/prepare_alpine_rootfs.sh
    ./deps/build_rclone_ios.sh
fi
if [[ "$BUILD_MODE" == "dependencies" ]]; then
    exit 0
fi
for dependency in deps/libs/libish.a deps/frameworks/Rclone.xcframework deps/resources/alpine-rootfs.zip; do
    test -e "$dependency" || { echo "Missing native dependency: $dependency" >&2; exit 1; }
done

xcodebuild -resolvePackageDependencies -project src/ios/Minis.xcodeproj -scheme Minis
xcodebuild -project src/ios/Minis.xcodeproj -scheme Minis \
    -configuration Release -destination 'generic/platform=iOS' \
    -derivedDataPath "$BUILD_ROOT/DerivedData" \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build \
    > "$BUILD_ROOT/xcodebuild.log" 2>&1 || {
        tail -n 100 "$BUILD_ROOT/xcodebuild.log"
        exit 1
    }

APP="$BUILD_ROOT/DerivedData/Build/Products/Release-iphoneos/Minis.app"
test -d "$APP"
APP_ID="$(plutil -extract CFBundleIdentifier raw -o - "$APP/Info.plist")"
test "$APP_ID" = "${IOS_BUNDLE_ID:-dev.codexphone.personal}"
EXECUTABLE="$(plutil -extract CFBundleExecutable raw -o - "$APP/Info.plist")"
lipo "$APP/$EXECUTABLE" -verify_arch arm64
test -f "$APP/CodexPhoneRuntime.bundle/native-runtime.cjs"
test -f "$APP/CodexPhoneRuntime.bundle/start-native.sh"
test -f "$APP/CodexPhoneRuntime.bundle/lib/codex-client.cjs"
test -f "$APP/CodexPhoneRuntime.bundle/engine/bin/node"
test -f "$APP/CodexPhoneRuntime.bundle/engine/bin/codex"
STAGING="$(mktemp -d "$BUILD_ROOT/ipa.XXXXXX")"
mkdir "$STAGING/Payload"
ditto "$APP" "$STAGING/Payload/Minis.app"
ditto -c -k --sequesterRsrc --keepParent "$STAGING/Payload" "$BUILD_ROOT/CodexPhone-unsigned.ipa"
cp "$UPSTREAM/src/ios/CodexPhone/CodexPhone.entitlements" "$BUILD_ROOT/CodexPhone.entitlements"
(cd "$BUILD_ROOT" && shasum -a 256 CodexPhone-unsigned.ipa > CodexPhone-unsigned.ipa.sha256)
echo "Unsigned app package: $BUILD_ROOT/CodexPhone-unsigned.ipa"
echo "Apple signing is required before this package can be installed on an iPhone."
echo "The signing service must apply CodexPhone.entitlements using a compatible provisioning profile."
