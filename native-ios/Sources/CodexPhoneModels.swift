import Foundation

struct PhoneStatus: Decodable {
    var state: String
    var message: String
    var isBusy: Bool { ["starting", "running", "stopping"].contains(state) }
}

struct PhoneSettings: Codable {
    var model: String
    var baseUrl: String
}

struct PhoneMessage: Decodable, Identifiable {
    var id: String
    var role: String
    var text: String
    var status: String?
    var tool: String?
}

struct PhoneSessionSummary: Decodable, Identifiable {
    var id: String
    var title: String
    var updatedAt: String
}

struct PhoneSession: Decodable, Identifiable {
    var id: String
    var title: String
    var messages: [PhoneMessage]
}

struct PhoneApproval: Decodable, Identifiable {
    var id: String
    var title: String?
    var kind: String?
    var command: String?
    var details: String?

    private enum CodingKeys: String, CodingKey {
        case id, title, kind, command, details
    }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        id = try values.decode(String.self, forKey: .id)
        title = try values.decodeIfPresent(String.self, forKey: .title)
        kind = try values.decodeIfPresent(String.self, forKey: .kind)
        details = try values.decodeIfPresent(String.self, forKey: .details)
        if let text = try? values.decode(String.self, forKey: .command) {
            command = text
        } else if let arguments = try? values.decode([String].self, forKey: .command) {
            command = arguments.map { String(reflecting: $0) }.joined(separator: " ")
        }
    }
}

struct PhoneSnapshot: Decodable {
    var status: PhoneStatus
    var configured: Bool
    var settings: PhoneSettings
    var sessions: [PhoneSessionSummary]
    var session: PhoneSession?
    var pendingApprovals: [PhoneApproval]
}

struct PhoneEvent: Decodable {
    var type: String
    var state: PhoneSnapshot?
    var status: PhoneStatus?
    var sessionId: String?
    var messageId: String?
    var message: PhoneMessage?
    var text: String?
    var approval: PhoneApproval?
    var id: String?
}

enum PhoneError: LocalizedError {
    case message(String)

    var errorDescription: String? {
        switch self {
        case .message(let text): return text
        }
    }
}

/// SSE framing is separate from transport so fragmented and multi-line events
/// can be checked without an iPhone or a model connection.
struct PhoneEventParser {
    private var lines: [String] = []
    private var size = 0

    mutating func feed(_ input: String) throws -> PhoneEvent? {
        let line = input.hasSuffix("\r") ? String(input.dropLast()) : input
        if line.isEmpty {
            defer { lines.removeAll(keepingCapacity: true); size = 0 }
            guard !lines.isEmpty else { return nil }
            return try JSONDecoder().decode(PhoneEvent.self, from: Data(lines.joined(separator: "\n").utf8))
        }
        guard line.hasPrefix("data:") else { return nil }
        var value = String(line.dropFirst(5))
        if value.hasPrefix(" ") { value.removeFirst() }
        size += value.utf8.count
        guard size <= 2 * 1024 * 1024 else {
            throw PhoneError.message("服务返回的数据过大，请重新连接。")
        }
        lines.append(value)
        return nil
    }
}
