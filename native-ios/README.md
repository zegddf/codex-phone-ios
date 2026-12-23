# 我的 Codex iPhone App

目标安装包为 `native-ios/build/CodexPhone-unsigned.ipa`，交给用户已有的 IPA 签名服务签名后安装。

当前已经实现 SwiftUI 界面、手机本地 Linux 启动、官方 Codex 接入、中转设置、钥匙串密钥存储、流式聊天、历史会话、停止任务和工具确认。2026 年 12 月 23 日的 GitHub Actions 构建 `51286751885` 已完成 Xcode 编译并生成 IPA。安装包通过了 SHA-256、ZIP 完整性、arm64 架构、Bundle ID 和关键运行资源检查。**交付包尚未签名，首次安装和功能仍需在用户的 iPhone 上验证。**

在 [iPhone 测试版发布页面](https://github.com/zegddf/codex-phone-ios/releases/tag/iphone-preview-20261223) 下载 IPA、签名权限文件、校验结果和安装说明。IPA 对应源码提交为 `08faf299651dccbf6a8c0891bb835772195aa033`。

App 使用固定版本的 OpenMinis iOS 工程和 iSH 内核。1.16.1 的构建把 Node.js、所需动态库、CA 证书和官方 `@openai/codex@0.179.0` 打包在 App 中，启动时不再运行 `apk add` 或 `npm install`。构建包含断网条件下的 Node.js、Codex 握手与本地服务检查。模型请求仍需要联网。连接设置可以在运行环境启动完成前保存。正常使用时无需手动启动终端服务或复制本地访问地址。

默认中转地址为 `https://api.zheguang.xyz/v1`，默认模型为 `gpt-6.1-sol`，均可在 App 中修改。选择记住密钥后，使用设备钥匙串保存，保护属性为 `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`。聊天记录、工作区文件和 Codex 线程记录保存在 App 的本地数据中。

现阶段工具包括文件读写、终端命令，以及 OpenMinis 的提醒事项、日历、照片和浏览器 CLI。终端和原生工具在界面确认后执行，并受系统权限约束。原生工具仍需在安装后的 iPhone 上验证。应用没有实现其他 App 的通用自动控制。iOS 切换应用或锁屏后可能暂停任务。

工程与构建入口如下。

- `Sources/` 保存 SwiftUI 界面、设置、钥匙串、网络客户端和运行管理。
- `Runtime/` 保存手机上的服务入口和首次启动脚本。
- `Assets/` 保存本项目的 App 图标。
- `tools/prepare.py` 把本项目叠加到固定版本的 OpenMinis 工程。
- `tools/build-macos.sh` 构建原生依赖、执行 Xcode 编译并生成未签名 IPA。
- `upstream.lock.json` 记录上游提交、子模块提交与关键文件校验值。
- `../.github/workflows/ios-app.yml` 提供手动触发的 GitHub Actions 构建。

Windows 可以检查后端与工程生成逻辑。iOS 编译需要 macOS 和 Xcode。云端构建的 Mac 只用于生成安装包，运行 App 时不需要电脑或云端执行主机。

在具有 Xcode 的 Mac 上执行以下命令。

```sh
# 需要已有 Xcode 26.2、LLVM 18 或 20、Ninja、pkg-config、Python 3 和 Go 1.26。
# GitHub Actions 自动选择这些工具，并缓存 Meson 和 libarchive。
xcodebuild -downloadComponent MetalToolchain
# 先通过工作流的 Linux ARM64 任务生成 native-ios/build/engine。
bash native-ios/tools/build-macos.sh
```

云端构建使用预装 LLVM 和官方 Go 工具包。Meson 使用固定版本的官方源码，
libarchive 以精简配置在构建目录安装，避免在 Intel Mac 上升级整套 Homebrew 依赖。

构建同时输出 `CodexPhone.entitlements` 和安装包的 SHA-256 校验文件。签名服务需要使用兼容的描述文件，并应用 `CodexPhone.entitlements` 中的 `com.apple.developer.kernel.extended-virtual-addressing` 能力。未签名 IPA 本身不包含分发签名，不能依赖签名服务自动从中提取这项能力。首版没有嵌入 OpenMinis 原有的分享扩展、Widget 或 FileProvider。

本项目使用 Xcode 26.2 编译。工程准备脚本会让上游旧聊天界面的折叠区域避让、竖向工具栏检测和工具栏优先级使用基础布局，移除其对 iOS 27 SDK 的编译依赖。本项目自己的 SwiftUI 聊天界面不调用这些辅助功能。

OpenMinis 使用 GNU GPL v3。本项目的原生集成改动也按 GNU GPL v3 提供。`OpenMinis-LICENSE.txt`、第三方许可说明和上游固定版本信息会随运行资源打包。官方 Codex CLI 从官方 npm 包安装，保留其自身许可证。源码交付需要同时保留本目录的构建脚本和固定上游版本信息。
