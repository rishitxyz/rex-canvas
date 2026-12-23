import Foundation

// A line-based connection to the runtime that reconnects by itself.
final class Link {
  var onLine: ((String) -> Void)?
  var onConnect: (() -> Void)?
  private let path: String
  private let canvasBin: String
  private let writes = DispatchQueue(label: "rex-canvas.writes")
  private var fd: Int32 = -1

  init(path: String, canvasBin: String) {
    self.path = path
    self.canvasBin = canvasBin
  }

  func start() {
    Thread.detachNewThread { [self] in
      var failures = 0
      while true {
        guard let socket = open() else {
          failures += 1
          // The runtime quits when idle and is replaced on upgrades. Start it again.
          if failures % 5 == 1 { launch() }
          Thread.sleep(forTimeInterval: min(0.2 * Double(failures), 2))
          continue
        }
        failures = 0
        writes.sync { fd = socket }
        DispatchQueue.main.async { self.onConnect?() }
        read(from: socket)
        writes.sync { fd = -1 }
        close(socket)
        Thread.sleep(forTimeInterval: 0.15)
      }
    }
  }

  func send(_ line: String) {
    writes.async { [self] in
      guard fd >= 0 else { return }
      let bytes = Array((line + "\n").utf8)
      var sent = 0
      while sent < bytes.count {
        let n = bytes[sent...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { shutdown(fd, SHUT_RDWR); return }
        sent += n
      }
    }
  }

  func send(_ method: String, id: Int = 0, _ params: [String: Any]) {
    var frame: [String: Any] = ["v": 1, "method": method, "params": params]
    if id != 0 { frame["id"] = id }
    guard let data = try? JSONSerialization.data(withJSONObject: frame) else { return }
    send(String(decoding: data, as: UTF8.self))
  }

  private func open() -> Int32? {
    let s = socket(AF_UNIX, SOCK_STREAM, 0)
    guard s >= 0 else { return nil }
    var on: Int32 = 1
    setsockopt(s, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    let fits = path.utf8.count < MemoryLayout.size(ofValue: address.sun_path)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8.prefix($0.count - 1)) }
    let ok = fits && withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        connect(s, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
      }
    }
    if !ok { close(s); return nil }
    return s
  }

  private func read(from socket: Int32) {
    var pending = Data()
    var buffer = [UInt8](repeating: 0, count: 65536)
    while true {
      let n = Darwin.read(socket, &buffer, buffer.count)
      if n < 0 && errno == EINTR { continue }
      guard n > 0 else { return }
      pending.append(contentsOf: buffer[0..<n])
      while let end = pending.firstIndex(of: 0x0a) {
        let line = String(decoding: pending[pending.startIndex..<end], as: UTF8.self)
        pending.removeSubrange(pending.startIndex...end)
        DispatchQueue.main.async { self.onLine?(line) }
      }
    }
  }

  private func launch() {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: canvasBin)
    p.arguments = ["start"]
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    do { try p.run(); p.waitUntilExit() } catch { log("could not start the runtime: \(error)") }
  }
}

// Asks the terminal for its colors, so the canvas matches the Rex theme.
func terminalColors() -> [String: String] {
  var saved = termios()
  guard tcgetattr(STDIN_FILENO, &saved) == 0 else { return [:] }
  var raw = saved
  cfmakeraw(&raw)
  tcsetattr(STDIN_FILENO, TCSANOW, &raw)
  defer { tcsetattr(STDIN_FILENO, TCSANOW, &saved) }
  FileHandle.standardOutput.write(Data("\u{1b}]10;?\u{1b}\\\u{1b}]11;?\u{1b}\\\u{1b}[c".utf8))
  var answer = ""
  var buffer = [UInt8](repeating: 0, count: 512)
  let deadline = Date().addingTimeInterval(0.8)
  // Every terminal answers the last query, so its reply ends the wait.
  while Date() < deadline, answer.range(of: "\u{1b}\\[\\?[0-9;]*c", options: .regularExpression) == nil {
    var p = pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0)
    guard poll(&p, 1, 100) > 0 else { continue }
    let n = read(STDIN_FILENO, &buffer, buffer.count)
    guard n > 0 else { break }
    answer += String(decoding: buffer[0..<n], as: UTF8.self)
  }
  var colors: [String: String] = [:]
  for (code, name) in [("10", "foreground"), ("11", "background")] {
    guard let r = answer.range(of: "\\]\(code);rgb:[0-9a-fA-F]+/[0-9a-fA-F]+/[0-9a-fA-F]+", options: .regularExpression) else { continue }
    let parts = answer[r].split(separator: ":")[1].split(separator: "/")
    colors[name] = "#" + parts.map { $0.count == 1 ? "\($0)\($0)" : String($0.prefix(2)) }.joined()
  }
  return colors
}
