# Codex 手机智能体

在 iPhone 本地 Linux 中运行官方 Codex，连接自己的 Responses 兼容中转站。

原生 iPhone App 的工程位于 [native-ios](native-ios/README.md)，提供 SwiftUI 界面并在 App 内启动运行组件。2026 年 12 月 23 日已完成 Xcode 云端编译，生成的未签名 IPA 已通过 SHA-256、ZIP 完整性、arm64 架构、Bundle ID 和关键运行资源检查。

在 [iPhone 测试版发布页面](https://github.com/zegddf/codex-phone-ios/releases/tag/iphone-preview-20261223) 下载 `CodexPhone-unsigned.ipa` 和 `CodexPhone.entitlements`，交给自己的 IPA 签名服务签名后安装。1.16.1 的构建内置 Node.js 和 Codex，启动时不再下载运行组件。模型请求仍需联网。用户已验证旧版可以安装并打开界面，旧版首次下载运行组件持续等待的问题正在由此更新修复。新版仍需在 iPhone 上确认运行结果。

以下步骤介绍 OpenMinis 网页版本。原生 App 的安装流程见发布页面中的说明。

## 开始使用

1. 把 `dist/codex-phone.sh` 导入 OpenMinis，放到 `/var/minis/workspace/`，只需这一个文件。
2. 点击文件的“运行”。如果终端只是自动填好了命令，按一次回车；等待出现“Codex 手机智能体已启动”，不要再粘贴其他启动命令。
3. 在 OpenMinis 内置浏览器打开启动程序显示的**完整本地链接**，包括 `?token=...`。首次打开会自动显示连接设置。
4. 填写 API Key，核对中转地址与模型名称，保存后开始聊天。密钥只填在设置页。

默认读取你现有 Codex 配置中的中转地址和模型；读取不到时默认：

```text
Base URL: https://api.zheguang.xyz/v1
模型: gpt-6.1-sol
```

设置页支持获取模型列表，也可以直接填写完整模型名。获取列表使用已保存的连接设置，修改地址或密钥后请先保存。模型必须兼容 Codex 所需的 Responses 流和工具调用；出现在模型列表中，并不代表其工具调用已经验证。

## 当前功能

- 中文手机聊天页面，支持连续对话、流式回复、代码复制、停止任务和本地历史记录。
- 在页面配置中转地址、模型和密钥，切换模型，无需编辑 TOML 或手动 export 环境变量。
- 官方 Codex App Server 负责推理和工具调度；网页服务负责显示消息及执行客户端工具。
- `phone_files`：在专用工作区列出、读取、写入 UTF-8 文件和创建目录，单文件最多 64 KiB。
- `phone_terminal`：在手机 Linux 中执行命令，每次展示具体命令并由你确认。
- `phone_native`：对接已安装的 `apple-reminders`、`apple-calendar`、`apple-photos`、`minis-browser-use`。是否可用取决于安装版本与 iOS 授权，每次调用均需确认。

原生能力只检测了命令是否存在，不能据此认定能够控制所有 iPhone App。终端在 Node 客户端运行，权限属于 OpenMinis 本地 Linux。文件工具的工作区限制是应用层检查，不是操作系统级隔离。

## 运行与数据

要求：Node.js 22 或更高版本，PATH 中已有官方 `codex`。用户手机已确认安装 `codex-cli 0.179.0`；动态工具使用实验性 App Server 接口，其他版本需要验证。

启动文件自带全部网页和服务端代码，无需 `npm install`。首次运行解包到：

```text
/var/minis/workspace/codex-phone/
```

数据放在：

```text
data/sessions.json   页面历史、模型和中转地址
data/workspace/      智能体文件工作区
```

Codex 自身的线程记录仍由 Codex 保存到自己的数据目录。网页聊天内容、工具结果可能包含个人信息；备份时请保管好整个数据目录。

API Key 只在当前服务进程及 Codex 子进程内存中使用，不写入网页历史或本项目配置文件。关闭后重新启动，需要重新在设置页填写；如果启动环境已有相应密钥变量，则直接读取。服务不修改原有 `~/.codex/config.toml`。

服务只监听 `127.0.0.1`。每次启动生成新的本地访问链接；重新启动后请打开新链接。页面服务和工具运行在手机上，模型计算仍通过中转站完成，需要联网。

保持 OpenMinis 在前台；iOS 切换应用或锁屏后可能暂停任务。退出时在运行服务的终端按 `Ctrl+C`。再次点击启动文件可重新启动，更新代码时保留 `data/`。如果提示端口已占用，先结束上一次启动的服务。

## 验证范围

开发机自动化测试覆盖会话往返、密钥处理、路径限制、操作确认、进程超时、停止和异常退出恢复。使用真实官方 Codex App Server 对接只监听 loopback 的 Responses 模拟服务，已经验证 `phone_files` 动态工具完整往返；没有使用真实中转或真实凭据。

2026-12-23，用户提供的 iPhone 截图确认，OpenMinis 内置浏览器中的“我的 Codex”页面使用 `gpt-6.1-sol` 完成了一次真实文件任务。页面先显示 `phone_files` 写入 `codex-phone-test.txt`，返回 `bytes: 31`；随后显示读取结果，`content` 为“手机 Codex 工具测试通过”，同样返回 `bytes: 31`；最后 Codex 回复了实际读取的内容。这验证了手机页面、模型请求、客户端动态文件工具和结果回传的完整流程。

这次验证依据用户提供的截图，没有从开发机直接访问手机文件系统。终端执行、原生提醒事项／日历／照片／浏览器工具，以及服务重启后的会话恢复，仍未取得手机实测结果。此前内建命令和文件写入曾失败，因此本程序使用 Codex 客户端动态工具。

## 开发

```sh
npm start
npm test
npm run test:protocol
npm run test:browser
npm run bundle
```

只使用 Node.js 核心模块。`test:protocol` 需要 PATH 中可用的官方 Codex；`test:browser` 需要 Windows Edge。`scripts/build-bundle.cjs` 会把服务端和网页打包为单个 `dist/codex-phone.sh`。`scripts/check-codex.cjs`、`scripts/list-models.cjs` 等保留为诊断工具，正常使用不需要手动执行。

网页版本调用已安装的 Codex 与 OpenMinis CLI。`native-ios/` 中的原生版本基于固定版本的 OpenMinis 工程构建，具体许可与构建说明见该目录。上游资料：

- [Codex App Server](https://developers.openai.com/codex/app-server/)
- [Codex 官方源码](https://github.com/openai/codex)
- [OpenMinis 官方源码](https://github.com/OpenMinis/OpenMinis)
