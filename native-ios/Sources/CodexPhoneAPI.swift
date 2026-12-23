import Foundation

struct PhoneEndpoint {
    let port: Int
    let token: String

    init(port: Int, token: String) throws {
        guard (1...65535).contains(port),
              token.count == 64,
              token.allSatisfy({ $0.isHexDigit && $0.isASCII }) else {
            throw PhoneError.message("本机服务返回了无效的连接信息。")
        }
        self.port = port
        self.token = token
    }
}

final class CodexPhoneAPI {
    private let endpoint: PhoneEndpoint
    private let session: URLSession
    private let decoder = JSONDecoder()

    init(endpoint: PhoneEndpoint) {
        self.endpoint = endpoint
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = 30
        configuration.timeoutIntervalForResource = 24 * 60 * 60
        session = URLSession(configuration: configuration)
    }

    private func request(_ path: String, body: Data? = nil) throws -> URLRequest {
        guard path.hasPrefix("/api/"), !path.contains("?"), !path.contains("#"),
              let url = URL(string: "http://127.0.0.1:\(endpoint.port)\(path)") else {
            throw PhoneError.message("本机服务地址无效。")
        }
        var request = URLRequest(url: url)
        request.setValue("phone_agent=\(endpoint.token)", forHTTPHeaderField: "Cookie")
        if let body {
            request.httpMethod = "POST"
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue("1", forHTTPHeaderField: "X-Phone-Agent")
        }
        return request
    }

    private func check(_ response: URLResponse, data: Data? = nil) throws {
        guard let response = response as? HTTPURLResponse else {
            throw PhoneError.message("没有收到本机服务的响应。")
        }
        guard (200..<300).contains(response.statusCode) else {
            struct Failure: Decodable { let error: String }
            let message = data.flatMap { try? decoder.decode(Failure.self, from: $0).error }
            throw PhoneError.message(message ?? "本机服务暂时不可用（\(response.statusCode)）。")
        }
    }

    func get<T: Decodable>(_ path: String, as type: T.Type) async throws -> T {
        let (data, response) = try await session.data(for: request(path))
        try check(response, data: data)
        return try decoder.decode(type, from: data)
    }

    func post(_ path: String, values: [String: Any] = [:]) async throws {
        let body = try JSONSerialization.data(withJSONObject: values)
        let (data, response) = try await session.data(for: request(path, body: body))
        try check(response, data: data)
    }

    func snapshot() async throws -> PhoneSnapshot {
        try await get("/api/state", as: PhoneSnapshot.self)
    }

    func models() async throws -> [String] {
        struct Entry: Decodable { let id: String }
        struct Result: Decodable { let models: [Entry] }
        return try await get("/api/models", as: Result.self).models.map(\.id)
    }

    func loadSession(_ id: String) async throws -> PhoneSession {
        struct Result: Decodable { let session: PhoneSession }
        guard UUID(uuidString: id) != nil else { throw PhoneError.message("会话编号无效。") }
        return try await get("/api/sessions/\(id)", as: Result.self).session
    }

    func consumeEvents(_ receive: @escaping @MainActor (PhoneEvent) -> Void) async throws {
        let (bytes, response) = try await session.bytes(for: request("/api/events"))
        try check(response)
        var parser = PhoneEventParser()
        for try await line in bytes.lines {
            try Task.checkCancellation()
            if let event = try parser.feed(line) { await receive(event) }
        }
        throw PhoneError.message("本机连接已断开，正在重新连接。")
    }

    func close() { session.invalidateAndCancel() }
}
