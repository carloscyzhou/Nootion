import UIKit
import UserNotifications

/// Notifications, which only Apple's service (APNs) brings to an iPhone.
@MainActor
final class Push {
  static let shared = Push()

  /// Hears of the phone's token, to tell the page.
  var onToken: ((String) -> Void)?
  /// Opens a page of the server.
  var onOpen: ((String) -> Void)? {
    didSet {
      if let path = waiting, let onOpen {
        waiting = nil
        onOpen(path)
      }
    }
  }
  /// The page of the notification that started the app, until there is a web view.
  private var waiting: String?

  /// Once someone is signed in: asks whether notifications may be shown, then Apple for the phone's token.
  func ask() {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
      guard granted else { return }
      DispatchQueue.main.async { UIApplication.shared.registerForRemoteNotifications() }
    }
  }

  func got(token: Data) {
    onToken?(token.map { String(format: "%02x", $0) }.joined())
  }

  func open(_ path: String) {
    if let onOpen { onOpen(path) } else { waiting = path }
  }

  /// Whether Apple's development servers know this phone: it depends on the profile the app was signed with. An app from
  /// the App Store or TestFlight has none in it.
  static let sandbox: Bool = {
    guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
      let data = try? Data(contentsOf: url), let text = String(data: data, encoding: .isoLatin1),
      let key = text.range(of: "<key>aps-environment</key>"),
      let value = text.range(of: "<string>", range: key.upperBound..<text.endIndex)
    else { return false }
    return text[value.upperBound...].hasPrefix("development")
  }()
}
