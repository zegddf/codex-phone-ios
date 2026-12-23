import Foundation
import Security

enum CodexPhoneKeychain {
    private static var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: (Bundle.main.bundleIdentifier ?? "dev.codexphone.personal") + ".relay",
            kSecAttrAccount as String: "api-key",
            kSecAttrSynchronizable as String: false
        ]
    }

    static func load() throws -> String? {
        var query = Self.query
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data,
              let key = String(data: data, encoding: .utf8) else {
            throw PhoneError.message("无法读取设备上保存的密钥，请解锁手机后重试。")
        }
        return key
    }

    static func save(_ key: String) throws {
        guard !key.isEmpty else { throw PhoneError.message("请先填写 API Key。") }
        let attributes: [String: Any] = [
            kSecValueData as String: Data(key.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            attributes.forEach { item[$0.key] = $0.value }
            guard SecItemAdd(item as CFDictionary, nil) == errSecSuccess else {
                throw PhoneError.message("无法把密钥保存到设备钥匙串。")
            }
        } else if status != errSecSuccess {
            throw PhoneError.message("无法更新设备钥匙串中的密钥。")
        }
    }

    static func delete() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw PhoneError.message("无法删除设备上保存的密钥。")
        }
    }
}
