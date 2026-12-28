package app.nootion.mobile

import android.content.Context
import android.content.SharedPreferences
import android.net.Uri
import androidx.core.content.edit
import java.net.HttpURLConnection
import java.net.URL

/** What the app keeps: its server, and what this phone was registered as there for notifications. */
class Store(context: Context) {
  private val prefs: SharedPreferences = context.getSharedPreferences("nootion", Context.MODE_PRIVATE)

  /** The origin of the server: "https://notes.example.org". */
  var server: String?
    get() = prefs.getString("server", null)
    set(value) = prefs.edit { putString("server", value) }

  /** "<id>.<secret>", as the server wants it in x-nootion-device. */
  val credentials: String?
    get() = deviceId?.let { "$it.${prefs.getString("secret", "")}" }
  val deviceId: String?
    get() = prefs.getString("device", null)

  /** The last notification that came over the connection. */
  var lastSeq: String?
    get() = prefs.getString("seq", null)
    set(value) = prefs.edit { putString("seq", value) }

  /** What Google's FCM is reached with, when the server has it (JSON). */
  val fcm: String?
    get() = prefs.getString("fcm", null)

  var askedBattery: Boolean
    get() = prefs.getBoolean("battery", false)
    set(value) = prefs.edit { putBoolean("battery", value) }

  fun register(id: String, secret: String, fcm: String?) = prefs.edit {
    putString("device", id)
    putString("secret", secret)
    putString("fcm", fcm)
    remove("seq")
  }

  fun unregister() = prefs.edit {
    for (key in listOf("device", "secret", "fcm", "seq")) remove(key)
  }

  /** A request to the server as this phone; null when it isn't registered. */
  fun request(path: String): HttpURLConnection? {
    val to = server ?: return null
    val device = credentials ?: return null
    return (URL(to + path).openConnection() as HttpURLConnection).apply {
      connectTimeout = 20_000
      readTimeout = 20_000
      // The secret is for this server only.
      instanceFollowRedirects = false
      setRequestProperty("x-nootion-device", device)
    }
  }
}

/** "https://notes.example.org" of any address on it; null when it isn't one of the web. */
fun originOf(address: String?): String? {
  val uri = Uri.parse(address ?: return null)
  val scheme = uri.scheme?.lowercase()
  val host = uri.host?.lowercase()
  if ((scheme != "http" && scheme != "https") || host.isNullOrEmpty()) return null
  val port = uri.port.takeIf { it != -1 && it != (if (scheme == "https") 443 else 80) }
  return "$scheme://$host" + (port?.let { ":$it" } ?: "")
}
