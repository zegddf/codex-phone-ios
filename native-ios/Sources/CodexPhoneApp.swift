import SwiftUI

@main
struct CodexPhoneApp: App {
    @StateObject private var store = CodexPhoneStore()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            CodexPhoneView(store: store)
                .task { await store.start() }
                .onChange(of: scenePhase) { phase in
                    if phase == .active { Task { await store.start() } }
                }
        }
    }
}
