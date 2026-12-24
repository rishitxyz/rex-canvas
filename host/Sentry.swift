import AppKit
import Security

// This mode runs as its own process, without a pane, WebKit or a runtime link.
// There is deliberately no operation for retrieving a token or choosing a URL.
struct SentryProject {
  let account: String
  let url: URL

  init?(_ org: String, _ project: String) {
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-")
    guard [org, project].allSatisfy({ (1...128).contains($0.utf8.count) && $0.rangeOfCharacter(from: allowed.inverted) == nil }) else { return nil }
    account = "\(org)/\(project)"
    url = URL(string: "https://sentry.io/api/0/projects/\(account)/events/?per_page=10&full=false")!
  }

  private var key: [String: Any] {
    [kSecClass as String: kSecClassGenericPassword,
     kSecAttrService as String: "rex-canvas.sentry.io",
     kSecAttrAccount as String: account]
  }

  func load() -> String? {
    var query = key
    query[kSecReturnData as String] = true
    var result: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
          let data = result as? Data else { return nil }
    return String(data: data, encoding: .utf8)
  }

  func save(_ token: String) -> Bool {
    let value = [kSecValueData as String: Data(token.utf8)]
    let item = key.merging(value) { _, new in new }
    let status = SecItemAdd(item as CFDictionary, nil)
    if status == errSecDuplicateItem {
      return SecItemUpdate(key as CFDictionary, value as CFDictionary) == errSecSuccess
    }
    return status == errSecSuccess
  }

  // Never forward headers, raw error bodies, request details or user records.
  static func summaries(_ data: Data, token: String) -> [[String: String]]? {
    guard let rows = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return nil }
    return rows.prefix(10).map { row in
      var fields: [String: String] = [:]
      for name in ["eventID", "groupID", "dateCreated", "title", "platform"] {
        if let value = row[name] as? String {
          fields[name] = String(value.replacingOccurrences(of: token, with: "[redacted]").prefix(512))
        }
      }
      return fields
    }
  }
}

private final class NoRedirect: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

func sentryEvents(_ org: String, _ name: String) -> Never {
  let id = UUID().uuidString
  func finish(_ status: String, _ code: Int32, _ fields: [String: Any] = [:]) -> Never {
    var result = fields
    result["id"] = id
    result["status"] = status
    if let data = try? JSONSerialization.data(withJSONObject: result) {
      FileHandle.standardOutput.write(data + Data([10]))
    }
    exit(code)
  }
  guard let project = SentryProject(org, name) else { finish("invalid_project", 2) }
  let application = NSApplication.shared
  application.setActivationPolicy(.accessory)
  // The command-line helper has no application menu to provide Command-V.
  let menu = NSMenu()
  let edit = NSMenu(title: "Edit")
  edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
  edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
  menu.addItem(NSMenuItem())
  menu.addItem(withTitle: "Edit", action: nil, keyEquivalent: "").submenu = edit
  application.mainMenu = menu
  let alert = NSAlert()
  alert.messageText = "Share Sentry event summaries?"
  alert.informativeText = """
    Rex Canvas will fetch up to 10 events from sentry.io for \(project.account). The requesting command receives IDs, times, platforms and titles. Titles may contain sensitive data.

    Enter a project:read token, or leave blank to use this project's saved token.
    """
  let field = NSSecureTextField(frame: NSRect(x: 0, y: 32, width: 360, height: 26))
  field.placeholderString = "Sentry token"
  let remember = NSButton(checkboxWithTitle: "Save new token in Keychain after success", target: nil, action: nil)
  remember.sizeToFit()
  let box = NSView(frame: NSRect(x: 0, y: 0, width: 360, height: 60))
  box.addSubview(field)
  box.addSubview(remember)
  alert.accessoryView = box
  alert.addButton(withTitle: "Cancel")
  alert.addButton(withTitle: "Fetch and share")
  alert.window.initialFirstResponder = field
  application.activate(ignoringOtherApps: true)
  guard alert.runModal() == .alertSecondButtonReturn else { finish("cancelled", 7) }

  let entered = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
  field.stringValue = ""
  let persist = !entered.isEmpty && remember.state == .on
  guard let token = entered.isEmpty ? project.load() : entered, !token.isEmpty,
        token.utf8.allSatisfy({ (33...126).contains($0) }) else { finish("missing_or_invalid_token", 1) }
  var request = URLRequest(url: project.url)
  request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
  let config = URLSessionConfiguration.ephemeral
  config.urlCredentialStorage = nil
  config.httpCookieStorage = nil
  config.urlCache = nil
  config.timeoutIntervalForResource = 30
  let session = URLSession(configuration: config, delegate: NoRedirect(), delegateQueue: nil)
  session.dataTask(with: request) { data, response, error in
    let http = (response as? HTTPURLResponse)?.statusCode ?? 0
    guard error == nil, http == 200, let data, let events = SentryProject.summaries(data, token: token)
    else { finish("fetch_failed", 1, ["httpStatus": http]) }
    var result: [String: Any] = ["events": events]
    if persist { result["saved"] = project.save(token) }
    finish("completed", 0, result)
  }.resume()
  dispatchMain()
}
