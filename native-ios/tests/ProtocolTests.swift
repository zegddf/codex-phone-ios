import Foundation

@main
struct NativeProtocolTests {
    static func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() {
            throw NSError(domain: "NativeProtocolTests", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: message])
        }
    }

    static func main() throws {
        let snapshot = Data("""
        {
          "status": {"state": "ready", "message": "可以继续发消息。"},
          "configured": true,
          "settings": {"model": "example-model", "baseUrl": "https://example.com/v1"},
          "sessions": [{"id": "session-1", "title": "对话", "updatedAt": "2026-12-23T00:00:00Z"}],
          "session": {
            "id": "session-1", "title": "对话",
            "messages": [{"id": "message-1", "role": "assistant", "text": "中文和 emoji 🙂"}]
          },
          "pendingApprovals": [
            {"id": "approval-1", "kind": "codex", "command": ["/bin/sh", "-c", "pwd"]},
            {"id": "approval-2", "kind": "native", "command": "apple-calendar list"},
            {"id": "approval-3", "details": "请求信息"}
          ]
        }
        """.utf8)
        let state = try JSONDecoder().decode(PhoneSnapshot.self, from: snapshot)
        try require(state.configured, "Configured state was lost")
        try require(state.session?.messages.first?.text == "中文和 emoji 🙂", "UTF-8 text changed")
        try require(state.pendingApprovals[0].command?.contains("/bin/sh") == true, "Argument-array approval was lost")
        try require(state.pendingApprovals[1].command == "apple-calendar list", "Text approval was lost")
        try require(state.pendingApprovals[2].details == "请求信息", "Approval details were lost")

        var parser = PhoneEventParser()
        let comment = try parser.feed(": keepalive")
        try require(comment == nil, "SSE comments should be ignored")
        _ = try parser.feed("data: {\"type\":\"status\",")
        _ = try parser.feed("data: \"status\":{\"state\":\"running\",\"message\":\"处理中\"}}\r")
        let event = try parser.feed("")
        try require(event?.status?.isBusy == true, "Multiline SSE event failed")
        try require(event?.status?.message == "处理中", "SSE text changed")
        let empty = try parser.feed("")
        try require(empty == nil, "An empty frame should not replay the previous event")

        var invalid = PhoneEventParser()
        _ = try invalid.feed("data: {broken")
        do {
            _ = try invalid.feed("")
            throw NSError(domain: "NativeProtocolTests", code: 2,
                          userInfo: [NSLocalizedDescriptionKey: "Malformed SSE was accepted"])
        } catch is DecodingError {
        }

        var oversized = PhoneEventParser()
        do {
            _ = try oversized.feed("data: " + String(repeating: "x", count: 2 * 1024 * 1024 + 1))
            throw NSError(domain: "NativeProtocolTests", code: 3,
                          userInfo: [NSLocalizedDescriptionKey: "Oversized SSE was accepted"])
        } catch is PhoneError {
        }
        print("Native protocol decoding tests passed.")
    }
}
