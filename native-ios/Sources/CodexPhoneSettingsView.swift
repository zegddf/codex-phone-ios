import SwiftUI

struct CodexPhoneSettingsView: View {
    @ObservedObject var store: CodexPhoneStore
    @Environment(\.dismiss) private var dismiss
    @State private var baseURL = ""
    @State private var model = ""
    @State private var key = ""
    @State private var readingModels = false
    @AppStorage("codexphone.rememberKey") private var rememberKey = true

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://example.com/v1", text: $baseURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityLabel("中转站地址")
                    SecureField(store.configured ? "已配置，留空保留当前密钥" : "API Key", text: $key)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .privacySensitive()
                    Toggle("在这台 iPhone 上记住密钥", isOn: $rememberKey)
                } header: {
                    Text("中转站")
                } footer: {
                    Text("选择记住后，密钥保存在这台设备的钥匙串中。模型请求会发送给你配置的中转站。")
                }
                Section {
                    TextField("完整模型名称", text: $model)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button {
                        readingModels = true
                        Task {
                            if await store.saveSettings(baseURL: baseURL, model: model, key: key, remember: rememberKey) {
                                key = ""
                                await store.fetchModels()
                            }
                            readingModels = false
                        }
                    } label: {
                        HStack {
                            Text("读取模型列表")
                            Spacer()
                            if readingModels { ProgressView() }
                        }
                    }
                    .disabled(!store.isConnected || store.isSaving || readingModels || store.status.isBusy)
                    if !store.models.isEmpty {
                        Picker("选择模型", selection: $model) {
                            if !store.models.contains(model) { Text(model).tag(model) }
                            ForEach(store.models, id: \.self) { Text($0).tag($0) }
                        }
                    }
                } header: {
                    Text("模型")
                } footer: {
                    Text("模型需要支持 Codex 使用的 Responses 接口和工具调用。列表中的名称可以直接选择。")
                }
                Section {
                    Button {
                        Task {
                            if await store.saveSettings(baseURL: baseURL, model: model, key: key, remember: rememberKey) {
                                key = ""
                                dismiss()
                            }
                        }
                    } label: {
                        HStack {
                            Spacer()
                            if store.isSaving { ProgressView() }
                            else { Text(store.isConnected ? "保存并开始" : "保存设置").bold() }
                            Spacer()
                        }
                    }
                    .disabled(store.isSaving || readingModels
                              || baseURL.isEmpty || model.isEmpty || (!store.configured && key.isEmpty))
                    if !store.isConnected {
                        Text("可以先保存连接设置，运行环境就绪后自动连接。")
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                    if store.configured {
                        Button("忘记密钥", role: .destructive) {
                            key = ""
                            Task { await store.forgetKey() }
                        }
                        .disabled(store.status.isBusy || store.isSaving)
                    }
                }
                Section("关于") {
                    LabeledContent("智能体核心", value: "官方 Codex")
                    LabeledContent("执行位置", value: "这台 iPhone")
                    Text("基于 OpenMinis 的手机 Linux 环境。切换应用或锁屏后，iOS 可能暂停正在执行的任务。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            .navigationTitle("连接设置")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } }
            }
            .onAppear {
                baseURL = store.settings.baseUrl
                model = store.settings.model
            }
            .onDisappear { key = "" }
            .alert("连接设置未完成", isPresented: Binding(
                get: { store.error != nil },
                set: { if !$0 { store.error = nil } }
            )) {
                Button("知道了", role: .cancel) { store.error = nil }
            } message: {
                Text(store.error ?? "")
            }
        }
    }
}
