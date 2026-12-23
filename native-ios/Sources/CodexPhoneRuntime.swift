import Foundation

@MainActor
final class CodexPhoneRuntime {
    var onProgress: ((String) -> Void)?
    var onExit: (() -> Void)?
    private var endpoint: PhoneEndpoint?
    private var processID: Int32 = 0
    private var attempt: UUID?
    private var continuation: CheckedContinuation<PhoneEndpoint, Error>?
    private var deadline: Task<Void, Never>?

    func start() async throws -> PhoneEndpoint {
        if let endpoint { return endpoint }
        guard continuation == nil else { throw PhoneError.message("正在启动，请稍候。") }
        let current = UUID()
        attempt = current
        onProgress?("正在准备手机运行环境…")
        return try await withCheckedThrowingContinuation { continuation in
            self.continuation = continuation
            deadline = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: 90_000_000_000) }
                catch { return }
                guard let self, self.attempt == current, self.continuation != nil else { return }
                self.fail("内置运行组件启动超时。无需下载组件，请点重试；若再次失败，请反馈此提示。", attempt: current)
            }
            Task { [weak self] in
                do {
                    try await Self.prepareKernel()
                    guard let self, self.attempt == current else { return }
                    NetworkMonitor.shared.start()
                    self.launch(attempt: current)
                } catch {
                    self?.fail(error.localizedDescription, attempt: current)
                }
            }
        }
    }

    private nonisolated static func prepareKernel() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    if RootfsManager.shared.didResetWhileBooted {
                        throw PhoneError.message("手机运行环境已重置，请关闭并重新打开 App。")
                    }
                    guard !ISHKernel.isShellRuntimeDisabledForDiagnostics() else {
                        throw PhoneError.message("手机运行环境被诊断设置关闭，暂时无法启动。")
                    }
                    if !ISHKernel.shared.isBooted {
                        try RootfsManager.shared.installIfNeeded()
                        let result = ISHKernel.shared.boot(withRootPath: RootfsManager.shared.rootfsPath.path)
                        guard result == 0 else {
                            throw PhoneError.message("手机运行环境启动失败（\(result)）。")
                        }
                    }
                    RootfsManager.shared.applyDefaultMountOverlay()
                    guard let resources = Bundle.main.url(forResource: "CodexPhoneRuntime", withExtension: "bundle") else {
                        throw PhoneError.message("安装包缺少 Codex 运行组件。")
                    }
                    let data = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                        .appendingPathComponent("CodexPhone", isDirectory: true)
                    try FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
                    try mount("/opt/codex-phone/app", host: resources, readOnly: true)
                    let engine = resources.appendingPathComponent("engine", isDirectory: true)
                    guard FileManager.default.fileExists(atPath: engine.appendingPathComponent("engine.json").path) else {
                        throw PhoneError.message("安装包缺少内置运行组件，请更新安装包。")
                    }
                    try mount("/opt/codex-phone/engine", host: engine, readOnly: true, executableFiles: true)
                    try mount("/opt/codex-phone/data", host: data, readOnly: false)
                    continuation.resume()
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private nonisolated static func mount(_ guest: String, host: URL, readOnly: Bool, executableFiles: Bool = false) throws {
        let rootfs = RootfsManager.shared
        let directory = rootfs.dataPath.appendingPathComponent(String(guest.dropFirst()), isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        rootfs.ensureParentDirsInMetaDB(for: guest)
        rootfs.ensureFakefsMetadata(for: guest, isDirectory: true)
        let result = ISHKernel.shared.bindMountPath(guest, toHostPath: host.path, readOnly: readOnly)
        guard result == 0 else { throw PhoneError.message("无法连接 App 的本地文件目录（\(result)）。") }
        // Host-side files need fakefs entries before guest processes can open
        // them. A bind mount registers only the root directory.
        guard let entries = FileManager.default.enumerator(
            at: host,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: []
        ) else {
            throw PhoneError.message("无法读取 App 的本地文件目录。")
        }
        let prefix = host.standardizedFileURL.path + "/"
        for case let entry as URL in entries {
            let values = try entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
            if values.isSymbolicLink == true {
                entries.skipDescendants()
                continue
            }
            let fullPath = entry.standardizedFileURL.path
            guard fullPath.hasPrefix(prefix) else { continue }
            let relativePath = String(fullPath.dropFirst(prefix.count))
            let isDirectory = values.isDirectory == true
            let mode: UInt32? = readOnly ? (isDirectory ? 0o040555 : executableFiles ? 0o100555 : 0o100444) : nil
            rootfs.ensureFakefsMetadata(
                for: "\(guest)/\(relativePath)", isDirectory: isDirectory, mode: mode
            )
        }
    }

    private func launch(attempt current: UUID) {
        let environment = [
            "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            "HOME": "/root",
            "LANG": "C.UTF-8",
            "TERM": "dumb"
        ]
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let pid = ISHShellExecutor.executeExecutable(
                "/bin/sh",
                arguments: ["/opt/codex-phone/app/start-native.sh"],
                environment: environment,
                lineCallback: { [weak self] line, isStdErr in
                    guard !isStdErr else { return }
                    Task { @MainActor in self?.receive(line, attempt: current) }
                },
                completion: { [weak self] _ in
                    Task { @MainActor in
                        guard let self, self.attempt == current else { return }
                        self.processID = 0
                        self.endpoint = nil
                        if self.continuation != nil {
                            self.fail("内置 Codex 进程提前退出，请点重试。若再次失败，请反馈此提示。", attempt: current)
                        } else {
                            self.attempt = nil
                            self.onExit?()
                        }
                    }
                }
            )
            Task { @MainActor in
                guard let self, self.attempt == current else {
                    if pid > 0 { Self.terminate(pid) }
                    return
                }
                if pid <= 0 {
                    self.fail("无法启动 Codex 进程（\(pid)）。", attempt: current)
                } else {
                    self.processID = pid
                }
            }
        }
    }

    private func receive(_ line: String, attempt current: UUID) {
        guard attempt == current, line.utf8.count < 2048 else { return }
        let progress = "CODEX_PHONE_PROGRESS "
        let ready = "CODEX_PHONE_READY "
        let failure = "CODEX_PHONE_ERROR "
        if line.hasPrefix(failure) {
            fail(String(line.dropFirst(failure.count)), attempt: current)
        } else if line.hasPrefix(progress) {
            onProgress?(String(line.dropFirst(progress.count)))
        } else if line.hasPrefix(ready) {
            struct Ready: Decodable { let port: Int; let token: String }
            do {
                let value = try JSONDecoder().decode(Ready.self, from: Data(line.dropFirst(ready.count).utf8))
                let endpoint = try PhoneEndpoint(port: value.port, token: value.token)
                self.endpoint = endpoint
                deadline?.cancel()
                deadline = nil
                let pending = continuation
                continuation = nil
                pending?.resume(returning: endpoint)
            } catch {
                fail("Codex 返回的启动信息无效。", attempt: current)
            }
        }
    }

    private func fail(_ message: String, attempt current: UUID) {
        guard attempt == current else { return }
        let pending = continuation
        continuation = nil
        stop()
        pending?.resume(throwing: PhoneError.message(message))
    }

    func stop() {
        attempt = nil
        endpoint = nil
        deadline?.cancel()
        deadline = nil
        let pending = continuation
        continuation = nil
        pending?.resume(throwing: CancellationError())
        let pid = processID
        processID = 0
        if pid > 0 { Self.terminate(pid) }
    }

    private nonisolated static func terminate(_ pid: Int32) {
        DispatchQueue.global(qos: .utility).async {
            ISHShellExecutor.killProcessGroup(pid)
            ISHShellExecutor.finalizeTimedOutPid(pid)
        }
    }
}
