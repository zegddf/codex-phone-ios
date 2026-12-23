#!/usr/bin/env python3
"""Apply the native Codex app to the pinned OpenMinis source checkout."""

import argparse
import hashlib
import json
import pathlib
import plistlib
import re
import shutil

PROJECT = pathlib.Path(__file__).resolve().parents[2]
NATIVE = PROJECT / "native-ios"
LOCK = json.loads((NATIVE / "upstream.lock.json").read_text(encoding="utf-8"))


def identifier(name):
    return hashlib.sha256(("codex-phone/" + name).encode()).hexdigest()[:24].upper()


def replace_once(text, old, new):
    if text.count(old) != 1:
        raise ValueError(f"Expected one project anchor, found {text.count(old)}: {old[:90]}")
    return text.replace(old, new, 1)


def prepend_list(text, object_id, list_name, entries):
    pattern = re.compile(
        rf"(\n\t\t{re.escape(object_id)}(?: /\*.*?\*/)? = \{{.*?\n\t\t\t"
        rf"{re.escape(list_name)} = \(\n)",
        re.DOTALL,
    )
    matches = list(pattern.finditer(text))
    if len(matches) != 1:
        raise ValueError(f"Could not locate {object_id}.{list_name}")
    match = matches[0]
    return text[:match.end()] + entries + text[match.end():]


def patch_ios26_support(source_texts, upstream):
    """Keep the unused upstream toolbar helpers compatible with Xcode 26.2."""
    replacements = {
        "src/ios/Views/ContentView/Support/FoldAvoidance.swift": [
            (
                "        guard #available(iOS 27.1, *) else { return .zero }\n"
                "        let own = CGRect(origin: .zero, size: proxy.size)\n"
                "        let folds = proxy.reservedRegions(kind: .division).filter(\\.isActive).map(\\.frame)\n"
                "        return clearance(of: own, from: folds, maxShift: maxShift)\n",
                "        // The personal app uses its own chat UI and the iOS 26 SDK.\n"
                "        return .zero\n",
            ),
        ],
        "src/ios/Views/ContentView/Support/ToolbarVisibilityPriority.swift": [
            (
                "    @available(iOS 27.0, *)\n"
                "    fileprivate var system: ToolbarItemVisibilityPriority {\n"
                "        switch self {\n"
                "        case .low: .low\n"
                "        case .standard: .automatic\n"
                "        case .high: .high\n"
                "        case .highest: ToolbarItemVisibilityPriority(higherThan: .high)\n"
                "        }\n"
                "    }\n",
                "",
            ),
            (
                "        if #available(iOS 27.0, *) {\n"
                "            self.visibilityPriority(priority.system)\n"
                "        } else {\n"
                "            self\n"
                "        }\n",
                "        self\n",
            ),
        ],
        "src/ios/Views/ContentView/Support/VerticalBarProbe.swift": [
            (
                "            if #available(iOS 27.1, *) {\n"
                "                registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {\n"
                "                    (probe: ProbeView, _: UITraitCollection) in\n"
                "                    probe.report()\n"
                "                }\n"
                "            }\n",
                "",
            ),
            (
                "            var vertical = false\n"
                "            if #available(iOS 27.1, *) {\n"
                "                vertical = traitCollection.verticalBarEdge != .unspecified\n"
                "            }\n",
                "            let vertical = false\n",
            ),
            (
                "        guard #available(iOS 27.1, *), let scene = SceneMetrics.activeWindowScene() else { return false }\n"
                "        let traits = scene.keyWindow?.traitCollection ?? scene.traitCollection\n"
                "        return traits.verticalBarEdge != .unspecified\n",
                "        return false\n",
            ),
        ],
        "src/ios/Views/Chat/AIChatView/Floating/FloatingWindowChrome.swift": [
            (
                "        guard #available(iOS 27.1, *) else { return [] }\n"
                "        let width = proxy.size.width\n"
                "        return proxy.reservedRegions(kind: .division).filter(\\.isActive).map(\\.frame).map { f in\n"
                "            direction == .rightToLeft ? CGRect(x: width - f.maxX, y: f.minY, width: f.width, height: f.height) : f\n"
                "        }\n",
                "        return []\n",
            ),
        ],
        "src/ios/Views/Chat/AIChatView/Toolbar/ChatToolbarHost.swift": [
            (
                "            if #available(iOS 27.0, *) { item.visibilityPriority = .high }\n",
                "",
            ),
            (
                "            if #available(iOS 27.0, *) {\n"
                "                searchItem.visibilityPriority = .high\n"
                "                shareItem.visibilityPriority = .standard\n"
                "                item.visibilityPriority = UIBarButtonItemVisibilityPriority(higherThan: .high)\n"
                "            }\n",
                "",
            ),
            (
                "            var vertical = false\n"
                "            if #available(iOS 27.1, *) {\n"
                "                vertical = view.traitCollection.verticalBarEdge != .unspecified\n"
                "            }\n",
                "            let vertical = false\n",
            ),
            (
                "        if #available(iOS 27.1, *) {\n"
                "            view.registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) {\n"
                "                [weak coordinator] (anchor: AnchorView, _: UITraitCollection) in\n"
                "                coordinator?.refreshVerticalBar(from: anchor)\n"
                "            }\n"
                "        }\n",
                "",
            ),
        ],
    }
    for relative, changes in replacements.items():
        text = source_texts[relative].decode("utf-8")
        for old, new in changes:
            text = replace_once(text, old, new)
        (upstream / relative).write_text(text, encoding="utf-8", newline="\n")


def patch_project(original, sources, bundle_id):
    text = original
    builds = []
    references = []
    group_children = []
    source_entries = []
    for name in sources:
        reference = identifier("reference/" + name)
        build = identifier("build/" + name)
        builds.append(f"\t\t{build} /* {name} in Sources */ = {{isa = PBXBuildFile; fileRef = {reference} /* {name} */; }};\n")
        references.append(f'\t\t{reference} /* {name} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = {name}; sourceTree = "<group>"; }};\n')
        group_children.append(f"\t\t\t\t{reference} /* {name} */,\n")
        source_entries.append(f"\t\t\t\t{build} /* {name} in Sources */,\n")

    resource_ref = identifier("runtime-reference")
    resource_build = identifier("runtime-build")
    group = identifier("source-group")
    builds.append(f"\t\t{resource_build} /* CodexPhoneRuntime.bundle in Resources */ = {{isa = PBXBuildFile; fileRef = {resource_ref} /* CodexPhoneRuntime.bundle */; }};\n")
    references.append(f'\t\t{resource_ref} /* CodexPhoneRuntime.bundle */ = {{isa = PBXFileReference; lastKnownFileType = folder; path = CodexPhoneRuntime.bundle; sourceTree = "<group>"; }};\n')
    group_text = (
        f"\t\t{group} /* CodexPhone */ = {{\n\t\t\tisa = PBXGroup;\n\t\t\tchildren = (\n"
        + "".join(group_children)
        + '\t\t\t);\n\t\t\tpath = CodexPhone;\n\t\t\tsourceTree = "<group>";\n\t\t};\n'
    )
    text = replace_once(text, "/* End PBXBuildFile section */", "".join(builds) + "/* End PBXBuildFile section */")
    text = replace_once(text, "/* End PBXFileReference section */", "".join(references) + "/* End PBXFileReference section */")
    text = replace_once(text, "/* End PBXGroup section */", group_text + "/* End PBXGroup section */")
    text = prepend_list(text, "E51000031", "children", f"\t\t\t\t{group} /* CodexPhone */,\n\t\t\t\t{resource_ref} /* CodexPhoneRuntime.bundle */,\n")
    text = prepend_list(text, "E51000041", "files", "".join(source_entries))
    text = prepend_list(text, "E51000042", "files", f"\t\t\t\t{resource_build} /* CodexPhoneRuntime.bundle in Resources */,\n")

    # The first app build has one target to sign. OpenMinis extensions are still
    # present as source but are not embedded or built as app dependencies.
    target_pattern = re.compile(r"(\n\t\tE51000040 /\* Minis \*/ = \{)(.*?)(\n\t\t\};)", re.DOTALL)
    match = target_pattern.search(text)
    if not match:
        raise ValueError("The OpenMinis app target was not found")
    target = match.group(2)
    target = replace_once(target, "\t\t\t\tE5E000060 /* Embed Foundation Extensions */,\n", "")
    for dependency in ("E5E000080", "E5H000080", "E5FP00080"):
        target = replace_once(target, f"\t\t\t\t{dependency} /* PBXTargetDependency */,\n", "")
    text = text[:match.start(2)] + target + text[match.end(2):]

    text = text.replace("CODE_SIGN_ENTITLEMENTS = Minis.entitlements;",
                        "CODE_SIGN_ENTITLEMENTS = CodexPhone/CodexPhone.entitlements;")
    text = text.replace("PRODUCT_BUNDLE_IDENTIFIER = com.openminis.app;",
                        f"PRODUCT_BUNDLE_IDENTIFIER = {bundle_id};")
    return text


def prepare(upstream, bundle_id="dev.codexphone.personal"):
    upstream = pathlib.Path(upstream).resolve()
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9][A-Za-z0-9-]*){2,}", bundle_id):
        raise ValueError("Use a reverse-DNS iOS bundle identifier")
    originals = upstream / ".codex-phone-originals"
    originals.mkdir(parents=True, exist_ok=True)
    source_texts = {}
    for relative, expected in LOCK["sourceSha256"].items():
        source = upstream / relative
        backup = originals / relative
        raw = (backup if backup.exists() else source).read_bytes()
        if hashlib.sha256(raw).hexdigest() != expected:
            raise ValueError(f"Source differs from pinned OpenMinis commit: {relative}")
        if not backup.exists():
            backup.parent.mkdir(parents=True, exist_ok=True)
            backup.write_bytes(raw)
        source_texts[relative] = raw

    patch_ios26_support(source_texts, upstream)
    rootfs_script = source_texts["deps/prepare_alpine_rootfs.sh"].decode("utf-8")
    rootfs_script = replace_once(
        rootfs_script,
        "    if [ $LIBARCHIVE_FOUND -eq 0 ]; then\n",
        "    if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists libarchive; then\n"
        "        LIBARCHIVE_FOUND=1\n"
        "    fi\n\n"
        "    if [ $LIBARCHIVE_FOUND -eq 0 ]; then\n",
    )
    rootfs_script = replace_once(
        rootfs_script,
        "    # Configure for native build (not cross-compile)\n",
        "    # fakefsify writes architecture-independent inode metadata. On Intel,\n"
        "    # select the native x86 tool configuration so Meson does not require\n"
        "    # ARM-only emulator assembly. The downloaded rootfs stays aarch64.\n"
        "    local NATIVE_GUEST_ARCH=arm64\n"
        "    if [ \"$(uname -m)\" = \"x86_64\" ]; then NATIVE_GUEST_ARCH=x86; fi\n\n"
        "    # Configure for native build (not cross-compile)\n",
    )
    rootfs_script = replace_once(
        rootfs_script,
        "            -Dguest_arch=arm64\n",
        "            -Dguest_arch=\"$NATIVE_GUEST_ARCH\"\n",
    )
    (upstream / "deps/prepare_alpine_rootfs.sh").write_text(
        rootfs_script, encoding="utf-8", newline="\n"
    )

    ios = upstream / "src/ios"
    destination = ios / "CodexPhone"
    destination.mkdir(exist_ok=True)
    sources = sorted(p.name for p in (NATIVE / "Sources").glob("*.swift"))
    if not sources:
        raise ValueError("Native app source files are missing")
    for name in sources:
        shutil.copyfile(NATIVE / "Sources" / name, destination / name)
    entitlements = {"com.apple.developer.kernel.extended-virtual-addressing": True}
    (destination / "CodexPhone.entitlements").write_bytes(plistlib.dumps(entitlements))

    main = source_texts["src/ios/MinisApp.swift"].decode("utf-8")
    main = replace_once(main, "@main\nstruct MinisApp: App {",
                        "// The personal app entry point is CodexPhoneApp.\nstruct MinisApp: App {")
    (ios / "MinisApp.swift").write_text(main, encoding="utf-8", newline="\n")
    project = source_texts["src/ios/Minis.xcodeproj/project.pbxproj"].decode("utf-8")
    project = patch_project(project, sources, bundle_id)
    (ios / "Minis.xcodeproj/project.pbxproj").write_text(project, encoding="utf-8", newline="\n")

    info = plistlib.loads(source_texts["src/ios/Info.plist"])
    info["CFBundleDisplayName"] = "我的 Codex"
    info["CFBundleShortVersionString"] = "1.16.1"
    info["CFBundleVersion"] = "2"
    info["CFBundleURLTypes"] = [{"CFBundleURLName": bundle_id, "CFBundleURLSchemes": ["codexphone"]}]
    info["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
    info.pop("UIBackgroundModes", None)
    info.pop("BGTaskSchedulerPermittedIdentifiers", None)
    info.pop("CFBundleIcons", None)
    info.pop("CFBundleIcons~ipad", None)
    (ios / "Info.plist").write_bytes(plistlib.dumps(info))
    shutil.copytree(
        NATIVE / "Assets/AppIcon.appiconset",
        ios / "Assets.xcassets/AppIcon.appiconset",
        dirs_exist_ok=True,
    )

    bundle = ios / "CodexPhoneRuntime.bundle"
    bundle.mkdir(exist_ok=True)
    runtime_files = [
        "server.cjs", "lib/codex-client.cjs", "lib/phone-tools.cjs",
        "lib/state-store.cjs", "scripts/list-models.cjs",
        "public/index.html", "public/app.js", "public/style.css",
    ]
    for name in runtime_files:
        output = bundle / name
        output.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(PROJECT / name, output)
    for name in ("native-runtime.cjs", "start-native.sh"):
        shutil.copyfile(NATIVE / "Runtime" / name, bundle / name)
    shutil.copyfile(upstream / "LICENSE", bundle / "OpenMinis-LICENSE.txt")
    shutil.copyfile(upstream / "THIRD_PARTY_LICENSES.md", bundle / "OpenMinis-THIRD-PARTY-LICENSES.md")
    (bundle / "NOTICE.txt").write_text(
        "我的 Codex\nBased on OpenMinis, licensed under GNU GPL v3.\n"
        "OpenMinis source: https://github.com/OpenMinis/OpenMinis\n"
        f"Pinned source commit: {LOCK['commit']}\n"
        "The bundled Codex CLI comes from the official @openai/codex npm package.\n"
        "The native interface and integration source accompany this build.\n",
        encoding="utf-8",
    )
    for strings in ios.rglob("InfoPlist.strings"):
        try:
            text = strings.read_text(encoding="utf-8")
        except UnicodeError:
            continue
        updated = re.sub(r'("CFBundleDisplayName"\s*=\s*)".*?";', r'\1"我的 Codex";', text)
        if updated != text:
            strings.write_text(updated, encoding="utf-8", newline="\n")

    customization = ios / "Configs/ProviderCustomization.xcconfig"
    if not customization.exists():
        shutil.copyfile(customization.with_suffix(".xcconfig.example"), customization)
    marker = {
        "upstreamCommit": LOCK["commit"],
        "bundleIdentifier": bundle_id,
        "swiftFiles": sources,
        "runtimeFiles": runtime_files + ["native-runtime.cjs", "start-native.sh"],
    }
    (upstream / ".codex-phone-prepared.json").write_text(
        json.dumps(marker, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return marker


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--upstream", type=pathlib.Path, default=NATIVE / "OpenMinis")
    parser.add_argument("--bundle-id", default="dev.codexphone.personal")
    arguments = parser.parse_args()
    result = prepare(arguments.upstream, arguments.bundle_id)
    print(f"Prepared native iOS app with {len(result['swiftFiles'])} Swift files.")
