import Foundation
import SwiftUI

@MainActor
final class CodexPhoneStore: ObservableObject {
    @Published var status = PhoneStatus(state: "booting", message: "正在启动…")
    @Published var settings = PhoneSettings(model: "gpt-6.1-sol", baseUrl: "https://api.zheguang.xyz/v1")
    @Published var configured = false
    @Published var sessions: [PhoneSessionSummary] = []
    @Published var selected: PhoneSession?
    @Published var approvals: [PhoneApproval] = []
    @Published var models: [String] = []
    @Published var error: String?
    @Published var isStarting = false
    @Published var isSaving = false
    @Published var showSettings = false
    @Published var isConnected = false

    private let runtime = CodexPhoneRuntime()
    private var api: CodexPhoneAPI?
    private var events: Task<Void, Never>?
    private var startGeneration = UUID()
    private var activeSessionID: String?
    private var pendingKey: String?

    private func savedConnection() -> PhoneSettings? {
        let defaults = UserDefaults.standard
        guard let baseURL = defaults.string(forKey: "codexphone.baseURL"),
              let model = defaults.string(forKey: "codexphone.model") else { return nil }
        return PhoneSettings(model: model, baseUrl: baseURL)
    }

    init() {
        if let saved = savedConnection() { settings = saved }
        runtime.onProgress = { [weak self] message in self?.status = PhoneStatus(state: "booting", message: message) }
        runtime.onExit = { [weak self] in
            guard let self else { return }
            self.events?.cancel()
            self.api?.close()
            self.api = nil
            self.isConnected = false
            self.status = PhoneStatus(state: "error", message: "Codex 已停止，点重试重新启动。")
        }
    }

    func start() async {
        guard !isStarting else { return }
        isStarting = true
        let generation = UUID()
        startGeneration = generation
        defer { if startGeneration == generation { isStarting = false } }
        if let connection = api, let snapshot = try? await connection.snapshot() {
            apply(snapshot)
            isConnected = true
            listen(connection)
            return
        }
        isConnected = false
        error = nil
        events?.cancel()
        api?.close()
        api = nil
        do {
            let endpoint = try await runtime.start()
            guard startGeneration == generation else { return }
            let connection = CodexPhoneAPI(endpoint: endpoint)
            api = connection
            let snapshot = try await connection.snapshot()
            let preferredSettings = savedConnection() ?? snapshot.settings
            apply(snapshot, forceSelection: true)
            if let key = try pendingKey ?? CodexPhoneKeychain.load() {
                try await connection.post("/api/settings", values: [
                    "model": preferredSettings.model, "baseUrl": preferredSettings.baseUrl, "apiKey": key
                ])
                apply(try await connection.snapshot(), forceSelection: true)
            }
            isConnected = true
            showSettings = !configured
            listen(connection)
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
            status = PhoneStatus(state: "error", message: "启动失败，可以重试。")
            runtime.stop()
            api?.close()
            api = nil
        }
    }

    private func apply(_ snapshot: PhoneSnapshot, forceSelection: Bool = false) {
        status = snapshot.status
        configured = snapshot.configured
        settings = snapshot.settings
        sessions = snapshot.sessions
        approvals = snapshot.pendingApprovals
        activeSessionID = snapshot.session?.id
        if forceSelection || selected == nil || selected?.id == snapshot.session?.id {
            selected = snapshot.session
        }
    }

    private func listen(_ connection: CodexPhoneAPI) {
        events?.cancel()
        events = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await connection.consumeEvents { [weak self] event in self?.receive(event) }
                } catch {
                    if Task.isCancelled { return }
                    self?.isConnected = false
                    self?.status = PhoneStatus(state: "reconnecting", message: "正在重新连接本机 Codex…")
                    do {
                        try await Task.sleep(nanoseconds: 1_000_000_000)
                        let snapshot = try await connection.snapshot()
                        self?.apply(snapshot)
                        self?.isConnected = true
                    } catch {
                        if Task.isCancelled { return }
                        self?.status = PhoneStatus(state: "error", message: "本机连接中断，点重试恢复。")
                        return
                    }
                }
            }
        }
    }

    private func receive(_ event: PhoneEvent) {
        switch event.type {
        case "state":
            if let state = event.state { apply(state); isConnected = true }
        case "status":
            if let value = event.status { status = value }
        case "delta":
            guard selected?.id == event.sessionId,
                  let index = selected?.messages.firstIndex(where: { $0.id == event.messageId }) else { return }
            selected?.messages[index].text += event.text ?? ""
        case "message":
            guard selected?.id == event.sessionId, let message = event.message else { return }
            if let index = selected?.messages.firstIndex(where: { $0.id == message.id }) {
                selected?.messages[index] = message
            } else {
                selected?.messages.append(message)
            }
        case "approval":
            if let approval = event.approval, !approvals.contains(where: { $0.id == approval.id }) {
                approvals.append(approval)
            }
        case "approval-resolved":
            approvals.removeAll { $0.id == event.id }
        default: break
        }
    }

    func saveSettings(baseURL: String, model: String, key: String, remember: Bool) async -> Bool {
        guard !isSaving else { return false }
        isSaving = true
        defer { isSaving = false }
        do {
            let cleanURL = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let components = URLComponents(string: cleanURL),
                  ["https", "http"].contains(components.scheme?.lowercased() ?? ""),
                  components.host?.isEmpty == false, components.user == nil, components.password == nil,
                  components.query == nil, components.fragment == nil,
                  !cleanModel.isEmpty else {
                throw PhoneError.message("请填写有效的中转站地址和完整模型名称。")
            }
            let effectiveKey = try cleanKey.isEmpty ? (pendingKey ?? CodexPhoneKeychain.load()) : cleanKey
            guard let effectiveKey, !effectiveKey.isEmpty else {
                throw PhoneError.message("请先填写 API Key。")
            }
            if let api, isConnected {
                try await api.post("/api/settings", values: [
                    "model": cleanModel, "baseUrl": cleanURL, "apiKey": effectiveKey
                ])
            }
            if remember {
                try CodexPhoneKeychain.save(effectiveKey)
            } else {
                try CodexPhoneKeychain.delete()
            }
            pendingKey = effectiveKey
            UserDefaults.standard.set(cleanURL, forKey: "codexphone.baseURL")
            UserDefaults.standard.set(cleanModel, forKey: "codexphone.model")
            settings = PhoneSettings(model: cleanModel, baseUrl: cleanURL)
            if let api, isConnected {
                apply(try await api.snapshot())
            } else {
                configured = true
            }
            error = nil
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func fetchModels() async {
        guard let api else { return }
        do { models = try await api.models() }
        catch { self.error = error.localizedDescription }
    }

    func select(_ session: PhoneSessionSummary) async {
        guard let api else { return }
        do { selected = try await api.loadSession(session.id) }
        catch { self.error = error.localizedDescription }
    }

    func newSession() async {
        guard let api else { return }
        do {
            try await api.post("/api/sessions")
            apply(try await api.snapshot(), forceSelection: true)
        } catch { self.error = error.localizedDescription }
    }

    func send(_ text: String) async -> Bool {
        guard let api, !status.isBusy else { return false }
        do {
            if selected == nil { await newSession() }
            guard let id = selected?.id else { return false }
            try await api.post("/api/sessions/\(id)/messages", values: ["text": text])
            apply(try await api.snapshot(), forceSelection: true)
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    func stopTask() async {
        guard let api, let id = activeSessionID else { return }
        do { try await api.post("/api/sessions/\(id)/stop") }
        catch { self.error = error.localizedDescription }
    }

    func approve(_ approval: PhoneApproval, allow: Bool) async {
        guard let api else { return }
        do {
            try await api.post("/api/approvals/\(approval.id)", values: ["approved": allow])
            approvals.removeAll { $0.id == approval.id }
        } catch { self.error = error.localizedDescription }
    }

    func forgetKey() async {
        do { try CodexPhoneKeychain.delete() }
        catch { self.error = error.localizedDescription; return }
        pendingKey = nil
        events?.cancel()
        api?.close()
        api = nil
        runtime.stop()
        configured = false
        await start()
    }

    func retry() async {
        events?.cancel()
        api?.close()
        api = nil
        runtime.stop()
        await start()
    }
}
