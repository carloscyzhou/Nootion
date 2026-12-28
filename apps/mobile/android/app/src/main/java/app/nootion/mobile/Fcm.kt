package app.nootion.mobile

import android.app.Application
import android.content.Context
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.io.IOException
import org.json.JSONException
import org.json.JSONObject

class App : Application() {
  override fun onCreate() {
    super.onCreate()
    Notifications.createChannels(this)
    // Before any message of Google's is handed to FcmService.
    Fcm.setUp(this)
  }
}

/** Google's way, next to the connection of PushService: only where the server has it set up, and Google can be reached. */
object Fcm {
  private const val TAG = "NootionFcm"

  fun setUp(context: Context) {
    val said = Store(context).fcm ?: return
    try {
      if (FirebaseApp.getApps(context).isEmpty()) {
        val app = JSONObject(said)
        val options = FirebaseOptions.Builder()
          .setProjectId(app.getString("projectId"))
          .setApplicationId(app.getString("appId"))
          .setApiKey(app.getString("apiKey"))
          .setGcmSenderId(app.getString("senderId"))
          .build()
        FirebaseApp.initializeApp(context, options)
      }
      FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
        if (task.isSuccessful) send(context, task.result) else Log.i(TAG, "No token from Google: the connection does without it")
      }
    } catch (e: JSONException) {
      Log.w(TAG, "Unreadable settings", e)
    } catch (e: IllegalArgumentException) {
      Log.w(TAG, "Wrong settings", e)
    }
  }

  fun send(context: Context, token: String) {
    val store = Store(context)
    Thread {
      try {
        val http = store.request("/api/push/device") ?: return@Thread
        http.requestMethod = "PUT"
        http.doOutput = true
        http.setRequestProperty("content-type", "application/json")
        http.outputStream.use { it.write(JSONObject().put("token", token).toString().toByteArray()) }
        Log.i(TAG, "Token sent: ${http.responseCode}")
        http.disconnect()
      } catch (e: IOException) {
        // It is sent again the next time the app starts.
        Log.i(TAG, "Token not sent: ${e.message}")
      }
    }.start()
  }
}

class FcmService : FirebaseMessagingService() {
  override fun onNewToken(token: String) = Fcm.send(this, token)

  override fun onMessageReceived(message: RemoteMessage) {
    // Of a server that was left, or an account that signed out.
    if (Store(this).credentials == null) return
    val said = message.data
    Notifications.show(this, said["title"] ?: return, said["body"].orEmpty(), said["url"] ?: "/", said["tag"].orEmpty())
    PushService.start(this)
  }
}
