import UIKit
import WebKit

/// The web app of the person's server.
class WebViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandler {
  /// What pages find in window.nootionApp (apps/web/src/lib/nativeApp.ts).
  private static let bridge = """
    window.nootionApp = {
      switchServer: () => window.webkit.messageHandlers.nootion.postMessage('{"type":"switch-server"}'),
      send: (message) => window.webkit.messageHandlers.nootion.postMessage(String(message)),
    };
    """

  private var web: WKWebView!
  private var problem: UIView?
  /// The page to show, again after a failure.
  private var wanted: URL?
  /// Where the files being downloaded are written.
  private var files: [ObjectIdentifier: URL] = [:]

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    let configuration = WKWebViewConfiguration()
    configuration.allowsInlineMediaPlayback = true
    configuration.userContentController.addUserScript(
      WKUserScript(source: Self.bridge, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    configuration.userContentController.add(self, name: "nootion")
    web = WKWebView(frame: .zero, configuration: configuration)
    web.navigationDelegate = self
    web.uiDelegate = self
    web.allowsBackForwardNavigationGestures = true
    web.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(web)
    fill(web)

    Push.shared.onToken = { [weak self] token in self?.offerPhone(token) }
    load(Server.url("/"))
    // After it: the page of a notification takes its place.
    Push.shared.onOpen = { [weak self] path in self?.load(Server.url(path)) }
  }

  private func fill(_ child: UIView) {
    let area = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      child.topAnchor.constraint(equalTo: area.topAnchor),
      child.leadingAnchor.constraint(equalTo: area.leadingAnchor),
      child.trailingAnchor.constraint(equalTo: area.trailingAnchor),
      child.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
  }

  private func load(_ url: URL?) {
    guard let url else { return }
    wanted = url
    problem?.removeFromSuperview()
    problem = nil
    web.load(URLRequest(url: url))
  }

  /// Leaves for the choice of a server.
  private func leave() {
    Push.shared.onToken = nil
    Push.shared.onOpen = nil
    web.configuration.userContentController.removeAllScriptMessageHandlers()
    view.window?.rootViewController = ServerViewController()
  }

  private func switchServer() {
    guard let device = Server.deviceId, let quoted = json(device) else { return leave() }
    // The server left behind shouldn't write to this phone any more.
    web.evaluateJavaScript("fetch('/api/push/devices/' + \(quoted), { method: 'DELETE', keepalive: true }); 0", completionHandler: nil)
    Server.deviceId = nil
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.leave() }
  }

  private func json(_ value: Any) -> String? {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed) else { return nil }
    return String(data: data, encoding: .utf8)
  }

  // MARK: What the page says

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    // Heard from pages of the server only, and not from what they embed or where signing in leads.
    guard message.frameInfo.isMainFrame, Server.origin(of: message.frameInfo.request.url) == Server.origin,
      Server.origin(of: web.url) == Server.origin,
      let body = message.body as? String,
      let said = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any]
    else { return }
    switch said["type"] as? String {
    case "switch-server": switchServer()
    case "push-ready": Push.shared.ask()
    case "push-device": Server.deviceId = said["id"] as? String
    case "push-off": Server.deviceId = nil
    default: break
    }
  }

  /// Tells the page of this phone, which registers it with the account that is signed in.
  private func offerPhone(_ token: String) {
    guard Server.origin(of: web.url) == Server.origin else { return }
    let phone: [String: Any] = [
      "platform": "ios", "token": token, "sandbox": Push.sandbox, "name": UIDevice.current.name,
      "device": Server.deviceId as Any? ?? NSNull(),
    ]
    guard let detail = json(phone) else { return }
    web.evaluateJavaScript("window.dispatchEvent(new CustomEvent('nootion:push-token', { detail: \(detail) }))", completionHandler: nil)
  }

  // MARK: Where links lead

  func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
    if action.shouldPerformDownload { return .download }
    guard let url = action.request.url, action.targetFrame?.isMainFrame ?? true else { return .allow }
    if ["mailto", "tel", "sms"].contains(url.scheme?.lowercased()) {
      await UIApplication.shared.open(url)
      return .cancel
    }
    // Links of the server's pages to elsewhere go to the browser; signing in with another site (SSO) stays here.
    let here = Server.origin(of: webView.url) == Server.origin
    if here, action.navigationType == .linkActivated, let origin = Server.origin(of: url), origin != Server.origin {
      await UIApplication.shared.open(url)
      return .cancel
    }
    return .allow
  }

  /// What would open another tab: here when it is of the server, else in the browser.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    guard let url = action.request.url, let origin = Server.origin(of: url) else { return nil }
    if origin == Server.origin { webView.load(action.request) } else { UIApplication.shared.open(url) }
    return nil
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    let error = error as NSError
    // Left for another page, or turned into a download.
    if error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled { return }
    if error.domain != NSURLErrorDomain { return }
    showProblem()
  }

  /// iOS stopped the page to have its memory.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    webView.reload()
  }

  private func showProblem() {
    problem?.removeFromSuperview()
    let label = UILabel()
    label.text = text("The server can’t be reached.") + "\n" + (Server.origin ?? "")
    label.numberOfLines = 0
    label.textAlignment = .center
    let again = UIButton(configuration: .filled(), primaryAction: UIAction(title: text("Try again")) { [weak self] _ in self?.load(self?.wanted) })
    let other = UIButton(configuration: .plain(), primaryAction: UIAction(title: text("Switch server")) { [weak self] _ in self?.leave() })
    let column = UIStackView(arrangedSubviews: [label, again, other])
    column.axis = .vertical
    column.alignment = .center
    column.spacing = 16
    let screen = UIView()
    screen.backgroundColor = .systemBackground
    for child in [screen, column] { child.translatesAutoresizingMaskIntoConstraints = false }
    screen.addSubview(column)
    view.addSubview(screen)
    fill(screen)
    NSLayoutConstraint.activate([
      column.centerYAnchor.constraint(equalTo: screen.centerYAnchor),
      column.leadingAnchor.constraint(equalTo: screen.leadingAnchor, constant: 24),
      column.trailingAnchor.constraint(equalTo: screen.trailingAnchor, constant: -24),
    ])
    problem = screen
  }

  // MARK: Downloads

  func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
    let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "content-disposition") ?? ""
    return !response.canShowMIMEType || disposition.lowercased().hasPrefix("attachment") ? .download : .allow
  }

  func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
    download.delegate = self
  }

  func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
    download.delegate = self
  }

  func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let file = folder.appendingPathComponent(suggestedFilename)
    files[ObjectIdentifier(download)] = file
    return file
  }

  func downloadDidFinish(_ download: WKDownload) {
    guard let file = files.removeValue(forKey: ObjectIdentifier(download)) else { return }
    let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
    sheet.popoverPresentationController?.sourceView = view
    sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 0, height: 0)
    sheet.completionWithItemsHandler = { _, _, _, _ in try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
    present(sheet, animated: true)
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    files.removeValue(forKey: ObjectIdentifier(download))
    let alert = UIAlertController(title: nil, message: error.localizedDescription, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: text("OK"), style: .default))
    present(alert, animated: true)
  }

  // MARK: alert(), confirm() and prompt()

  func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
    _ = await ask(message, cancel: false)
  }

  func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
    await ask(message) != nil
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo
  ) async -> String? {
    await ask(prompt, field: defaultText ?? "")
  }

  /// What was typed (empty without a field), or nil when it was cancelled.
  private func ask(_ message: String, cancel: Bool = true, field: String? = nil) async -> String? {
    // Something else is shown: the page must not wait for ever.
    guard presentedViewController == nil else { return nil }
    return await withCheckedContinuation { answer in
      let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
      if let field { alert.addTextField { $0.text = field } }
      if cancel { alert.addAction(UIAlertAction(title: text("Cancel"), style: .cancel) { _ in answer.resume(returning: nil) }) }
      alert.addAction(UIAlertAction(title: text("OK"), style: .default) { [weak alert] _ in answer.resume(returning: alert?.textFields?.first?.text ?? "") })
      present(alert, animated: true)
    }
  }
}
