import UIKit

func text(_ key: String.LocalizationValue) -> String { String(localized: key) }

/// Asks which server to show.
class ServerViewController: UIViewController, UITextFieldDelegate {
  private let address = UITextField()
  private let said = UILabel()
  private let button = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground

    let title = UILabel()
    title.text = text("Your Nootion server")
    title.font = .preferredFont(forTextStyle: .title1)
    title.numberOfLines = 0

    address.placeholder = "notes.example.org"
    address.text = Server.origin
    address.borderStyle = .roundedRect
    address.keyboardType = .URL
    address.textContentType = .URL
    address.autocapitalizationType = .none
    address.autocorrectionType = .no
    address.returnKeyType = .go
    address.delegate = self

    said.font = .preferredFont(forTextStyle: .callout)
    said.textColor = .secondaryLabel
    said.numberOfLines = 0

    button.configuration = .filled()
    button.setTitle(text("Open"), for: .normal)
    button.addTarget(self, action: #selector(connect), for: .touchUpInside)

    let column = UIStackView(arrangedSubviews: [title, address, said, button])
    column.axis = .vertical
    column.spacing = 16
    column.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(column)
    let wide = column.widthAnchor.constraint(equalTo: view.safeAreaLayoutGuide.widthAnchor, constant: -48)
    wide.priority = .defaultHigh
    NSLayoutConstraint.activate([
      column.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 72),
      column.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      column.widthAnchor.constraint(lessThanOrEqualToConstant: 440),
      wide,
    ])
  }

  func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    connect()
    return true
  }

  @objc private func connect() {
    let typed = (address.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !typed.isEmpty, button.isEnabled else { return }
    button.isEnabled = false
    said.text = text("Connecting…")
    Task {
      let found = await Server.find(typed)
      button.isEnabled = true
      said.text = found == nil ? text("No Nootion server answers at this address.") : nil
      guard let found else { return }
      if found.hasPrefix("https:") { return choose(found) }
      let alert = UIAlertController(
        title: nil,
        message: text("This address isn’t encrypted (http): others on the network can read what you type, your password included. Go on?"),
        preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: text("Cancel"), style: .cancel))
      alert.addAction(UIAlertAction(title: text("Open"), style: .default) { [weak self] _ in self?.choose(found) })
      present(alert, animated: true)
    }
  }

  private func choose(_ origin: String) {
    if origin != Server.origin { Server.deviceId = nil }
    Server.origin = origin
    view.window?.rootViewController = WebViewController()
  }
}
