import Foundation

enum Shared {
    static let group = "group.com.squarrel.nuttype"
    static let requestNotification = "com.squarrel.nuttype.request" as CFString
    static var defaults: UserDefaults { UserDefaults(suiteName: group)! }
    static var directory: URL? { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) }
    static func request(_ action: String) {
        defaults.set(action, forKey: "request")
        defaults.set(UUID().uuidString, forKey: "requestID")
        CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(requestNotification), nil, nil, true)
    }
}

struct Dictation: Identifiable, Codable {
    var id = UUID()
    var text: String
    var raw: String
    var date = Date()
}

struct Note: Identifiable, Codable {
    var id = UUID()
    var text: String
    var date = Date()
}
