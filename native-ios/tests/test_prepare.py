import hashlib
import importlib.util
import pathlib
import plistlib
import shutil
import tempfile
import unittest

NATIVE = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("phone_prepare", NATIVE / "tools/prepare.py")
PREPARE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PREPARE)


class ProjectPreparationTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="codex-phone-ios-")
        self.root = pathlib.Path(self.temporary.name)
        self.upstream = next(
            path for path in (NATIVE / "OpenMinis", NATIVE / "upstream")
            if (path / "src/ios/MinisApp.swift").exists()
        )
        for relative in PREPARE.LOCK["sourceSha256"]:
            saved = self.upstream / ".codex-phone-originals" / relative
            source = saved if saved.exists() else self.upstream / relative
            destination = self.root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
        for relative in ("LICENSE", "THIRD_PARTY_LICENSES.md",
                         "src/ios/Configs/ProviderCustomization.xcconfig.example"):
            destination = self.root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(self.upstream / relative, destination)

    def tearDown(self):
        self.temporary.cleanup()

    def test_prepares_one_native_entry_and_runtime_resources(self):
        marker = PREPARE.prepare(self.root)
        ios = self.root / "src/ios"
        self.assertNotIn("@main\nstruct MinisApp", (ios / "MinisApp.swift").read_text())
        self.assertIn("@main\nstruct CodexPhoneApp", (ios / "CodexPhone/CodexPhoneApp.swift").read_text())
        for relative in marker["runtimeFiles"]:
            self.assertTrue((ios / "CodexPhoneRuntime.bundle" / relative).is_file(), relative)
        project = (ios / "Minis.xcodeproj/project.pbxproj").read_text()
        target = project.split("E51000040 /* Minis */ = {", 1)[1].split("\n\t\t};", 1)[0]
        self.assertNotIn("Embed Foundation Extensions", target)
        self.assertNotIn("PBXTargetDependency", target)
        self.assertIn("PRODUCT_BUNDLE_IDENTIFIER = dev.codexphone.personal;", project)

    def test_idempotent_and_accepts_custom_personal_identifier(self):
        PREPARE.prepare(self.root, "com.example.mycodex")
        project = self.root / "src/ios/Minis.xcodeproj/project.pbxproj"
        before = hashlib.sha256(project.read_bytes()).hexdigest()
        PREPARE.prepare(self.root, "com.example.mycodex")
        self.assertEqual(before, hashlib.sha256(project.read_bytes()).hexdigest())
        self.assertIn("PRODUCT_BUNDLE_IDENTIFIER = com.example.mycodex;", project.read_text())

    def test_configuration_has_local_networking_and_separate_url_scheme(self):
        PREPARE.prepare(self.root)
        ios = self.root / "src/ios"
        info = plistlib.loads((ios / "Info.plist").read_bytes())
        self.assertEqual(info["CFBundleDisplayName"], "我的 Codex")
        self.assertEqual(info["CFBundleURLTypes"][0]["CFBundleURLSchemes"], ["codexphone"])
        self.assertNotIn("NSAllowsArbitraryLoads", info["NSAppTransportSecurity"])
        self.assertTrue(info["NSAppTransportSecurity"]["NSAllowsLocalNetworking"])
        self.assertNotIn("UIBackgroundModes", info)

    def test_legacy_toolbar_helpers_do_not_require_ios27_sdk(self):
        PREPARE.prepare(self.root)
        for relative in PREPARE.LOCK["sourceSha256"]:
            if "/Views/" not in relative:
                continue
            text = (self.root / relative).read_text(encoding="utf-8")
            statements = "\n".join(
                line for line in text.splitlines()
                if not line.lstrip().startswith("//")
            )
            for unavailable in (
                ".reservedRegions(", ".verticalBarEdge",
                "systemTraitsAffectingVerticalBarEdge",
                "ToolbarItemVisibilityPriority", ".visibilityPriority(",
                ".visibilityPriority =",
            ):
                self.assertNotIn(unavailable, statements, relative)

    def test_refuses_unknown_upstream_revision_without_rewriting_it(self):
        path = self.root / "src/ios/MinisApp.swift"
        path.write_text("// different upstream\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "pinned OpenMinis commit"):
            PREPARE.prepare(self.root)
        self.assertEqual(path.read_text(), "// different upstream\n")

    def test_rejects_bundle_identifier_with_project_syntax(self):
        with self.assertRaises(ValueError):
            PREPARE.prepare(self.root, 'com.example.app; CODE_SIGNING_ALLOWED=NO;')


if __name__ == "__main__":
    unittest.main()
