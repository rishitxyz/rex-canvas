import AppKit
import Darwin
import WebKit

if CommandLine.arguments.count == 4 && CommandLine.arguments[1] == "sentry" {
  sentryEvents(CommandLine.arguments[2], CommandLine.arguments[3])
}

// Runs as the pane's foreground process. It places a WebKit view over the pane
// and carries lines between the page and the runtime. It holds no canvas state.
guard CommandLine.arguments.count == 7,
      let inheritedID = ProcessInfo.processInfo.environment["REX_BLOCK"] else {
  print("Open a canvas with rex-canvas open FILE")
  exit(1)
}
let blockID = inheritedID
let rexBin = CommandLine.arguments[1]
let sessionID = CommandLine.arguments[2]
let windowID = CommandLine.arguments[3]
let link = Link(path: CommandLine.arguments[4], canvasBin: CommandLine.arguments[5])
let firstCanvas = CommandLine.arguments[6]
let helloID = 1

struct Status: Equatable {
  let visible: Bool
  let width: Int
  let height: Int
}

final class Panel: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
  let id = blockID
  let session = sessionID
  let window = OverlayWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 640),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  let web: WKWebView
  var visible = false
  var lastFrame = NSRect.zero
  var layoutKey: LayoutKey?
  var settleUntil: CFAbsoluteTime = 0
  var focusedInRex = false
  var pendingFocus = false
  let snapshot = TerminalSnapshot()
  var loaded = 0
  var navigation: WKNavigation?
  var colors = terminalColors()

  private var build = ""
  private var viewer = ""
  private var canvas = firstCanvas
  private var lastStatus: Status?

  override init() {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    web = WKWebView(frame: NSRect(x: 0, y: 0, width: 480, height: 640), configuration: config)
    super.init()
    web.navigationDelegate = self
    web.configuration.userContentController.add(self, name: "canvas")
    window.isReleasedWhenClosed = false
    window.hidesOnDeactivate = false
    window.hasShadow = false
    window.backgroundColor = .clear
    window.isOpaque = false
    window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient, .ignoresCycle]
    window.contentView = web
    web.wantsLayer = true
    web.layer?.masksToBounds = true
    link.onConnect = { [weak self] in
      guard let self else { return }
      self.lastStatus = nil
      link.send("hello", id: helloID, ["role": "pane", "block": self.id, "window": windowID, "canvas": self.canvas])
    }
    link.onLine = { [weak self] in self?.received($0) }
  }

  private func received(_ line: String) {
    if line.contains("\"viewer\""), let o = parse(line), (o["id"] as? NSNumber)?.intValue == helloID,
       let result = o["result"] as? [String: Any], let html = result["viewer"] as? String {
      let next = result["build"] as? String ?? ""
      if next != build || html != viewer {
        build = next
        viewer = html
        navigation = web.loadHTMLString(html, baseURL: nil)
      } else {
        call("connected", nil)
      }
      publish()
      return
    }
    if line.contains("\"event\":\"snapshot\""), let path = (parse(line)?["data"] as? [String: Any])?["path"] as? String {
      save(to: path)
      return
    }
    if line.contains("\"event\":\"document\""), let id = (parse(line)?["data"] as? [String: Any])?["canvas"] as? String {
      canvas = id
    }
    call("receive", line)
    snapshot.schedule(self, grid: tracker.grid)
  }

  private func parse(_ line: String) -> [String: Any]? {
    try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any]
  }

  private func call(_ name: String, _ argument: Any?) {
    guard navigation == nil, loaded > 0 else { return }
    web.callAsyncJavaScript("window.canvasHost?.\(name)(value)", arguments: ["value": argument ?? NSNull()],
                            in: nil, in: .page) { if case .failure(let e) = $0 { log("page: \(e.localizedDescription)") } }
  }

  // The page is trusted, but the runtime still limits what it can ask for.
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.frameInfo.isMainFrame, let line = message.body as? String, !line.contains("\n") else { return }
    link.send(line)
  }

  func focus() {
    window.makeKey()
    window.makeFirstResponder(web)
  }

  func reload() {
    guard !viewer.isEmpty else { return }
    colors = terminalColors()
    navigation = web.loadHTMLString(viewer, baseURL: nil)
  }

  func webView(_ webView: WKWebView, didFinish finished: WKNavigation!) {
    guard finished === navigation else { return }
    loaded += 1
    navigation = nil
    call("start", colors)
    publish()
    snapshot.schedule(self, grid: tracker.grid)
  }

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
               decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
    decisionHandler(action.request.url?.scheme == "about" ? .allow : .cancel)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { reload() }

  func publish() {
    let status = Status(visible: visible, width: Int(lastFrame.width), height: Int(lastFrame.height))
    guard status != lastStatus else { return }
    lastStatus = status
    link.send("status", ["visible": status.visible, "width": status.width, "height": status.height])
  }

  private func save(to path: String) {
    web.takeSnapshot(with: nil) { image, error in
      guard let tiff = image?.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
        log("snapshot failed: \(error?.localizedDescription ?? "no image")")
        return
      }
      do { try png.write(to: URL(fileURLWithPath: path), options: .atomic) } catch { log(error.localizedDescription) }
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
// The canvas covers this on the Mac. Rex on a phone or another machine only shows the terminal.
FileHandle.standardOutput.write(Data("\u{1b}[2J\u{1b}[H\u{1b}[?25lRex Canvas\r\n\r\nOpen this tab in Rex on the Mac it's running on to use the canvas.\r\n".utf8))
let panel = Panel()
let tracker = Tracker()
link.start()
tracker.start()
tracker.refresh()
NSEvent.addLocalMonitorForEvents(matching: [.leftMouseUp, .keyUp, .scrollWheel]) { event in
  panel.snapshot.schedule(panel, grid: tracker.grid)
  return event
}
// Clicking the canvas doesn't activate anything, so bring Rex forward if it's behind.
NSEvent.addLocalMonitorForEvents(matching: .leftMouseDown) { event in
  if !Rex.isActive {
    Rex.activate()
    // Rex makes its own window key as it activates. Take the keyboard after that.
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { if panel.visible { panel.focus() } }
  }
  return event
}
NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
  guard event.modifierFlags.contains(.command) else { return event }
  switch event.charactersIgnoringModifiers {
  case "w": app.terminate(nil)
  case "r": panel.reload()
  case "a": app.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil)
  case "v": app.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil)
  case "c": app.sendAction(#selector(NSText.copy(_:)), to: nil, from: nil)
  case "x": app.sendAction(#selector(NSText.cut(_:)), to: nil, from: nil)
  default: return event
  }
  return nil
}
// Switching macOS between light and dark can switch the Rex theme too.
DistributedNotificationCenter.default().addObserver(
  forName: Notification.Name("AppleInterfaceThemeChangedNotification"), object: nil, queue: .main) { _ in
  DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { panel.reload() }
}
NotificationCenter.default.addObserver(forName: NSApplication.willTerminateNotification, object: nil, queue: .main) { _ in
  if let events = tracker.eventsProcess, events.isRunning { events.terminate() }
}
signal(SIGHUP, SIG_IGN)
let hangup = DispatchSource.makeSignalSource(signal: SIGHUP, queue: .main)
hangup.setEventHandler { app.terminate(nil) }
hangup.resume()
app.run()
