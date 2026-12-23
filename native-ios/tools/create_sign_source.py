"""Create a QuanNengQian source for the published unsigned iPhone preview."""

import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "dist"
RELEASE = (
    "https://github.com/zegddf/codex-phone-ios/releases/download/"
    "iphone-preview-20261223"
)
source_url = f"{RELEASE}/CodexPhone-source.json"
source = {
    "name": "我的 Codex",
    "message": "个人 iPhone 测试版。签名时需配置扩展虚拟地址权限，尚未完成真机验证。",
    "identifier": "dev.codexphone.personal.source",
    "sourceURL": source_url,
    "sourceicon": f"{RELEASE}/CodexPhone-icon.png",
    "payURL": "",
    "unlockURL": "",
    "apps": [
        {
            "name": "我的 Codex",
            "type": 0,
            "version": "1.16",
            "versionDate": "2026-12-23T09:38:36+00:00",
            "versionDescription": (
                "原生 iPhone 测试版，使用官方 Codex 和本机 Linux 环境。"
                "这是未签名 IPA，需使用自己的证书签名。"
                "签名时需应用发布附件 CodexPhone.entitlements 中的 "
                "com.apple.developer.kernel.extended-virtual-addressing 权限，"
                "并确认描述文件允许该权限。"
                "首次启动需联网安装运行组件，模型请求使用自行配置的中转站。"
                "本版本尚未在用户 iPhone 上完成运行验证。"
            ),
            "lock": "0",
            "downloadURL": f"{RELEASE}/CodexPhone-unsigned.ipa",
            "isLanZouCloud": "0",
            "iconURL": f"{RELEASE}/CodexPhone-icon.png",
            "tintColor": "#147D64",
            "size": str((DIST / "CodexPhone-unsigned.ipa").stat().st_size),
        }
    ],
}
DIST.mkdir(exist_ok=True)
(DIST / "CodexPhone-source.json").write_text(
    json.dumps(source, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
)
shutil.copyfile(
    ROOT / "native-ios/Assets/AppIcon.appiconset/Icon-1024.png",
    DIST / "CodexPhone-icon.png",
)
print(source_url)
