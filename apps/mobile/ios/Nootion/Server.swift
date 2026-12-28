import Foundation

/// What the app keeps: its server, and what this phone was registered as there for notifications.
enum Server {
  private static let defaults = UserDefaults.standard

  /// The origin of the server: "https://notes.example.org".
  static var origin: String? {
    get { defaults.string(forKey: "server") }
    set { defaults.set(newValue, forKey: "server") }
  }

  static var deviceId: String? {
    get { defaults.string(forKey: "device") }
    set { defaults.set(newValue, forKey: "device") }
  }

  /// A page of the server, never of another site ("//elsewhere").
  static func url(_ path: String) -> URL? {
    guard let origin, path.hasPrefix("/"), let url = URL(string: origin + path), Server.origin(of: url) == origin else { return nil }
    return url
  }

  /// "https://notes.example.org" of any address on it; nil when it isn't one of the web.
  static func origin(of url: URL?) -> String? {
    guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
      let host = url.host?.lowercased(), !host.isEmpty
    else { return nil }
    let port = url.port.flatMap { $0 == (scheme == "https" ? 443 : 80) ? nil : ":\($0)" } ?? ""
    return "\(scheme)://\(host)\(port)"
  }

  /// The Nootion server at what was typed, HTTPS before HTTP.
  static func find(_ typed: String) async -> String? {
    let addresses = typed.contains("://") ? [typed] : ["https://\(typed)", "http://\(typed)"]
    for address in addresses {
      guard let origin = Server.origin(of: URL(string: address)), let url = URL(string: origin + "/api/health") else { continue }
      let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
      guard let (data, response) = try? await URLSession.shared.data(for: request),
        let said = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        said["ok"] as? Bool == true, said["version"] != nil
      else { continue }
      // Where it was sent on to (www, another port).
      return Server.origin(of: response.url)
    }
    return nil
  }
}
