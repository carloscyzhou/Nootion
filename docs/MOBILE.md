# The phone apps

Nootion for Android and iPhone, in `apps/mobile`: small native apps that show your server's own web app, and bring its
notifications to the phone (blocked tasks of agents, questions that wait for an answer, reminders, mentions). The web app
can also be installed from the browser, without them: see
[Installing the app](DEPLOYMENT.md#installing-the-app-on-a-phone-or-computer).

- [Getting them](#getting-them)
- [Android](#android)
- [iPhone and iPad](#iphone-and-ipad)
- [Notifications](#notifications)
- [How they work](#how-they-work)

## Getting them

The [Mobile workflow](../.github/workflows/mobile.yml) builds both on GitHub Actions, at each change to them or with *Run
workflow*. On GitHub: **Actions › Mobile › the latest run › Artifacts** (signed in to GitHub, for as long as GitHub keeps
artifacts). A tag attaches them to a draft release instead:

```sh
git tag mobile-v6.2.0 && git push origin mobile-v6.2.0
```

| Artifact | What is in it |
| --- | --- |
| `nootion-android` | The `.apk`, ready to install |
| `nootion-ios-unsigned` | The unsigned `.ipa`, the Xcode project, the entitlements |

## Android

Android 10 or later. Unzip the artifact, open the `.apk` on the phone, and allow the browser or file manager to install
apps when asked. Then type the address of your server, sign in, and allow notifications.

Android only updates an app with one signed by the same key. Make the key once and keep it safe:

```sh
keytool -genkeypair -keystore nootion-android.p12 -storetype PKCS12 -alias nootion -keyalg RSA -keysize 4096 -validity 10000 -dname "CN=Nootion"
base64 -i nootion-android.p12 # the ANDROID_KEYSTORE secret
```

then, in the repository's *Settings › Secrets and variables › Actions*, the secrets `ANDROID_KEYSTORE`,
`ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS` (`nootion`). Without them each build has a key of its own: it installs,
but the previous one must be uninstalled first.

**So that notifications arrive while the phone sleeps**, Nootion must be left alone by the battery savings. The app asks
for it once. Many phones have a second setting of their own: look in the app's settings for *autostart*, *background
activity* or *no battery restrictions* (Xiaomi, Huawei, Honor, OPPO, vivo and others), and allow them.

## iPhone and iPad

iOS 15 or later. iPhones only install apps signed for them, so the `.ipa` of the workflow can't be installed as it is.
To sign it you need, all of it made on [developer.apple.com](https://developer.apple.com/account):

| What | For |
| --- | --- |
| Membership of the **Apple Developer Program** | A free account can't sign an app with push notifications |
| An **App ID** (Identifiers): explicit, such as `com.example.nootion`, with the **Push Notifications** capability | The app's identity. `app.nootion.mobile` is only the default here: use one of your own |
| A **certificate** with its private key (`.p12`): *Apple Development* for your own devices from Xcode, *Apple Distribution* for Ad Hoc, TestFlight and the App Store | Signing |
| The **devices** (their UDID), for Development and Ad Hoc | Which phones may install it. TestFlight and the App Store don't need them |
| A **provisioning profile** (`.mobileprovision`) for that App ID, certificate and devices | It must allow `aps-environment`: `development` for a Development profile, `production` for the others. Make it after turning on Push Notifications |
| An **APNs key** (Keys, `.p8`, downloadable once), its Key ID, and the Team ID | On the Nootion server, to send: `APNS_*` in [Deployment](DEPLOYMENT.md#notifications-on-phones), with `APNS_TOPIC` set to the App ID |

**With Xcode** (it makes the certificate and the profile by itself): open `Nootion.xcodeproj` of the artifact, choose the
team and the bundle identifier under *Signing & Capabilities*, then *Run* on a connected iPhone, or *Product › Archive ›
Distribute App*. From the repository, the project is made first:

```sh
brew install xcodegen
NOOTION_BUNDLE_ID=com.example.nootion sh apps/mobile/ios/prepare.sh
```

**With the `.ipa`**, on a Mac that has the certificate in its keychain. The entitlements are those of the profile (tools
that ask for a file of them can take the `App.entitlements` next to it, with `development` instead of `production` for a
Development profile):

```sh
unzip Nootion-ios-unsigned-*.ipa
cp my.mobileprovision Payload/Nootion.app/embedded.mobileprovision
plutil -replace CFBundleIdentifier -string com.example.nootion Payload/Nootion.app/Info.plist
security cms -D -i my.mobileprovision > profile.plist
plutil -extract Entitlements xml1 -o entitlements.plist profile.plist
codesign -f -s "Apple Distribution: Your Name (TEAMID)" --entitlements entitlements.plist Payload/Nootion.app
zip -qry Nootion-signed.ipa Payload
```

The app tells the server whether it was signed for Apple's development or production servers, so both work side by side.

## Notifications

On the phone, they are turned on and off in Nootion's **Reminders**, where a test can be sent. A touch opens the task or
the page. Signing out, or switching to another server, ends them.

- **Android** keeps a connection open to your server. Nobody else takes part, and it works without Google Play services.
  Android shows a silent notification for as long as it stands. Google's FCM can be added on the server for phones that
  reach Google; a notification that comes both ways is shown once.
- **iPhone** is only reached through Apple, whose servers are given the title and the text.

## How they work

```
apps/mobile/
  android/   Kotlin, a web view and a service. Gradle, without a wrapper: Android Studio, or see the workflow.
  ios/       Swift, a web view. project.yml describes the Xcode project, prepare.sh makes it.
```

Pages of the server, and no others, find `window.nootionApp` (`apps/web/src/lib/nativeApp.ts`):

- `send('{"type":"push-ready"}')`, once someone is signed in. The app asks for permission, and answers with the event
  `nootion:push-token`: `{ platform, token, sandbox, name, device }`. The page registers the phone
  (`POST /api/push/devices`) and hands over what the server gave: `{"type":"push-device", id, secret, fcm}`.
- `{"type":"push-off"}` at sign-out, and `switchServer()`.

The Android app then reads `GET /api/push/stream` with the header `x-nootion-device: <id>.<secret>`. That secret only
receives notifications; it doesn't give access to anything else.
