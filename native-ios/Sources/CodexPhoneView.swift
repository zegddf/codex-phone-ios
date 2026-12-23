import SwiftUI
import UIKit

struct CodexPhoneView: View {
    @ObservedObject var store: CodexPhoneStore
    @State private var draft = ""
    @State private var showHistory = false
    @State private var sending = false

    private var canSend: Bool {
        store.isConnected && store.configured && !store.status.isBusy
            && !sending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                statusView
                Divider()
                messageList
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle("我的 Codex")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItemGroup(placement: .navigationBarLeading) {
                    Button { showHistory = true } label: { Image(systemName: "clock.arrow.circlepath") }
                        .accessibilityLabel("历史对话")
                }
                ToolbarItemGroup(placement: .navigationBarTrailing) {
                    Button {
                        Task { await store.newSession() }
                    } label: { Image(systemName: "square.and.pencil") }
                        .disabled(!store.isConnected || store.status.isBusy)
                        .accessibilityLabel("新建对话")
                    Button { store.showSettings = true } label: { Image(systemName: "gearshape") }
                        .accessibilityLabel("连接设置")
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 0) {
                    if !store.approvals.isEmpty {
                        ForEach(store.approvals) { approval in approvalView(approval) }
                    }
                    composer
                }
                .background(.regularMaterial)
            }
            .sheet(isPresented: $store.showSettings) { CodexPhoneSettingsView(store: store) }
            .sheet(isPresented: $showHistory) { historyView }
            .alert("暂时无法完成", isPresented: Binding(
                get: { store.error != nil },
                set: { if !$0 { store.error = nil } }
            )) {
                Button("知道了", role: .cancel) { store.error = nil }
            } message: {
                Text(store.error ?? "")
            }
        }
    }

    private var statusView: some View {
        HStack(spacing: 10) {
            if store.isStarting || store.status.isBusy {
                ProgressView().controlSize(.small)
            } else {
                Circle()
                    .fill(store.isConnected ? Color.green : Color.orange)
                    .frame(width: 7, height: 7)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(store.status.message).font(.caption).lineLimit(2)
                if store.isConnected {
                    Text(store.settings.model).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if !store.isConnected && !store.isStarting {
                Button("重试") { Task { await store.retry() } }
                    .font(.caption.weight(.semibold))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
        .background(Color(uiColor: .systemBackground))
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if store.selected?.messages.isEmpty != false {
                        VStack(alignment: .leading, spacing: 12) {
                            Image(systemName: "sparkles").font(.largeTitle).foregroundStyle(.tint)
                            Text("有什么事交给我？").font(.title2.bold())
                            Text("可以整理文件、编写代码、处理资料。涉及执行命令或使用手机工具时，会在这里请你确认。")
                                .foregroundStyle(.secondary)
                            if !store.configured && store.isConnected {
                                Button("连接我的中转站") { store.showSettings = true }
                                    .buttonStyle(.borderedProminent)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(22)
                        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 22))
                        .padding(.top, 24)
                    }
                    ForEach(store.selected?.messages ?? []) { message in
                        messageView(message)
                    }
                    Color.clear.frame(height: 1).id("latest")
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: store.selected?.messages.count) { _ in
                withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: store.selected?.messages.last?.text) { _ in
                proxy.scrollTo("latest", anchor: .bottom)
            }
        }
    }

    private func messageView(_ message: PhoneMessage) -> some View {
        let isUser = message.role == "user"
        let isTool = message.role == "tool"
        return VStack(alignment: .leading, spacing: 7) {
            HStack {
                Label(isUser ? "我" : isTool ? "工具" : "Codex",
                      systemImage: isUser ? "person.fill" : isTool ? "wrench.and.screwdriver" : "sparkles")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if message.status == "running" { ProgressView().controlSize(.mini) }
            }
            Text(message.text.isEmpty ? "正在思考…" : message.text)
                .font(isTool ? .system(.caption, design: .monospaced) : .body)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            if message.status == "failed" || message.status == "interrupted" {
                Text(message.status == "failed" ? "未完成" : "已中断")
                    .font(.caption).foregroundStyle(.orange)
            }
        }
        .padding(15)
        .background(isUser ? Color.accentColor.opacity(0.09) : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 18))
        .contextMenu {
            Button {
                UIPasteboard.general.string = message.text
            } label: {
                Label("复制内容", systemImage: "doc.on.doc")
            }
        }
    }

    private func approvalView(_ approval: PhoneApproval) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(approval.title ?? "请确认这次操作", systemImage: "hand.raised")
                .font(.subheadline.weight(.semibold))
            ScrollView {
                Text(approval.command ?? approval.details ?? "Codex 请求执行工具。")
                    .font(.system(.caption, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .frame(maxHeight: 110)
            HStack {
                Button("拒绝", role: .cancel) { Task { await store.approve(approval, allow: false) } }
                    .buttonStyle(.bordered)
                Spacer()
                Button("允许这一次") { Task { await store.approve(approval, allow: true) } }
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(15)
        .background(Color.orange.opacity(0.10))
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 10) {
            TextField("发消息或交代任务", text: $draft, axis: .vertical)
                .lineLimit(1...6)
                .padding(.horizontal, 13)
                .padding(.vertical, 11)
                .background(Color(uiColor: .secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20))
                .disabled(!store.isConnected || !store.configured)
            if store.status.isBusy {
                Button { Task { await store.stopTask() } } label: {
                    Image(systemName: "stop.fill").frame(width: 43, height: 43)
                }
                .buttonStyle(.bordered)
                .tint(.red)
                .accessibilityLabel("停止当前任务")
            } else {
                Button {
                    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                    sending = true
                    Task {
                        if await store.send(text) { draft = "" }
                        sending = false
                    }
                } label: {
                    Image(systemName: "arrow.up").font(.headline).frame(width: 43, height: 43)
                }
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .disabled(!canSend)
                .accessibilityLabel("发送")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private var historyView: some View {
        NavigationStack {
            List(store.sessions) { session in
                Button {
                    Task {
                        await store.select(session)
                        showHistory = false
                    }
                } label: {
                    HStack {
                        Text(session.title).foregroundStyle(.primary)
                        Spacer()
                        if session.id == store.selected?.id { Image(systemName: "checkmark").foregroundStyle(.tint) }
                    }
                }
            }
            .overlay {
                if store.sessions.isEmpty { Text("还没有历史对话").foregroundStyle(.secondary) }
            }
            .navigationTitle("历史对话")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { showHistory = false } }
            }
        }
    }
}
