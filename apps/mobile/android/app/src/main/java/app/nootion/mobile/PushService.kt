package app.nootion.mobile

import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat
import java.io.IOException
import java.net.HttpURLConnection
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import org.json.JSONException
import org.json.JSONObject

/**
 * Keeps a connection open to the person's own server, over which their notifications come (GET /api/push/stream).
 * It needs neither Google Play services nor the maker of the phone, so it also works where FCM doesn't.
 */
class PushService : Service() {
  private val store by lazy { Store(this) }
  private val hurry = Semaphore(0)
  @Volatile private var running = true
  @Volatile private var connection: HttpURLConnection? = null
  @Volatile private var heardAt = 0L
  private val onNetwork = object : ConnectivityManager.NetworkCallback() {
    override fun onAvailable(network: Network) = reconnect()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    ServiceCompat.startForeground(this, Notifications.CONNECTION_ID, Notifications.connection(this, false), type)
    getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(onNetwork)
    Thread({ stay() }, "nootion-push").start()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (store.credentials == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    // While the phone sleeps no timer runs: now and then it is woken to see that the connection still stands.
    getSystemService(AlarmManager::class.java)
      .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + LOOK_MS, alarm(this))
    if (intent?.action == RESTART || SystemClock.elapsedRealtime() - heardAt > SILENCE_MS) reconnect()
    return START_STICKY
  }

  override fun onDestroy() {
    running = false
    getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(onNetwork)
    if (store.credentials == null) getSystemService(AlarmManager::class.java).cancel(alarm(this))
    reconnect()
    super.onDestroy()
  }

  /** Leaves the connection there is, and makes another at once. */
  private fun reconnect() {
    val old = connection
    // Closing it may wait for the network, which the main thread may not.
    if (old != null) Thread { old.disconnect() }.start()
    hurry.release()
  }

  private fun stay() {
    var wait = FIRST_WAIT_MS
    while (running) {
      val before = heardAt
      try {
        listen()
      } catch (e: IOException) {
        Log.i(TAG, "Connection lost: ${e.message}")
      }
      connection = null
      if (!running) return
      tell(false)
      // Longer each time the server didn't answer at all.
      wait = if (heardAt != before) FIRST_WAIT_MS else minOf(wait * 2, LAST_WAIT_MS)
      if (hurry.tryAcquire(wait, TimeUnit.MILLISECONDS)) hurry.drainPermits()
    }
  }

  /** Reads what comes until the connection ends. */
  private fun listen() {
    val credentials = store.credentials
    val http = store.request("/api/push/stream") ?: return stopSelf()
    connection = http
    http.readTimeout = SILENCE_MS.toInt()
    http.setRequestProperty("accept", "text/event-stream")
    store.lastSeq?.let { http.setRequestProperty("last-event-id", it) }
    val status = http.responseCode
    if (status != 200) {
      http.disconnect()
      // Signed out elsewhere, or the account is closed. The page registers this phone again when it is opened.
      if (status == 401 && store.credentials == credentials) {
        store.unregister()
        stopSelf()
      }
      return
    }
    tell(true)
    http.inputStream.bufferedReader().use { reader ->
      var seq: String? = null
      val data = StringBuilder()
      while (running) {
        val line = reader.readLine() ?: return
        heardAt = SystemClock.elapsedRealtime()
        if (line.startsWith("id:")) {
          seq = line.substring(3).trim()
        } else if (line.startsWith("data:")) {
          data.append(line.substring(5).trim())
        } else if (line.isEmpty() && data.isNotEmpty()) {
          // Of an account that signed out, or was replaced, meanwhile.
          if (store.credentials != credentials) return
          show(data.toString())
          if (seq != null) store.lastSeq = seq
          data.setLength(0)
        }
      }
    }
  }

  private fun show(data: String) {
    // Awake until it is shown.
    getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nootion:push").acquire(5_000)
    try {
      val said = JSONObject(data)
      Notifications.show(this, said.getString("title"), said.optString("body"), said.optString("url", "/"), said.optString("tag"))
    } catch (e: JSONException) {
      Log.w(TAG, "Unreadable notification", e)
    }
  }

  private fun tell(connected: Boolean) {
    if (running) getSystemService(NotificationManager::class.java).notify(Notifications.CONNECTION_ID, Notifications.connection(this, connected))
  }

  companion object {
    private const val TAG = "NootionPush"
    private const val RESTART = "restart"
    private const val FIRST_WAIT_MS = 2_000L
    private const val LAST_WAIT_MS = 5 * 60_000L
    private const val LOOK_MS = 10 * 60_000L

    /** The server says something every 45 seconds. */
    private const val SILENCE_MS = 100_000L

    private fun alarm(context: Context): PendingIntent {
      val intent = Intent(context, PushService::class.java)
      return PendingIntent.getForegroundService(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    /** As long as this phone is registered. */
    fun start(context: Context, anew: Boolean = false) {
      if (Store(context).credentials == null) return
      try {
        context.startForegroundService(Intent(context, PushService::class.java).setAction(if (anew) RESTART else null))
      } catch (e: IllegalStateException) {
        // Android doesn't let every app start from the background: the next opening of the app does it.
        Log.w(TAG, "Couldn't start", e)
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, PushService::class.java))
    }
  }
}

/** After the phone starts, or the app is updated. */
class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) PushService.start(context)
  }
}
