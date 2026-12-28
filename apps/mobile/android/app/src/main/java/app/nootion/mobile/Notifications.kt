package app.nootion.mobile

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat

object Notifications {
  const val PATH = "path"
  const val CONNECTION_ID = 1
  private const val MESSAGES = "messages"
  private const val CONNECTION = "connection"
  private const val SAME_MS = 10 * 60_000L

  /** What was shown lately: the same notification may come both over the connection and from Google. */
  private val shown = HashMap<String, Long>()

  fun createChannels(context: Context) {
    val messages = NotificationChannel(MESSAGES, context.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH)
    val connection = NotificationChannel(CONNECTION, context.getString(R.string.channel_connection), NotificationManager.IMPORTANCE_MIN)
    connection.setShowBadge(false)
    context.getSystemService(NotificationManager::class.java).createNotificationChannels(listOf(messages, connection))
  }

  fun allowed(context: Context) =
    Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

  fun show(context: Context, title: String, body: String, url: String, tag: String) {
    synchronized(shown) {
      val now = SystemClock.elapsedRealtime()
      shown.values.removeAll { now - it > SAME_MS }
      if (shown.put("$tag\n$title\n$body", now) != null) return
    }
    val notification = NotificationCompat.Builder(context, MESSAGES)
      .setSmallIcon(R.drawable.notification)
      .setColor(context.getColor(R.color.brand))
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setAutoCancel(true)
      .setContentIntent(opens(context, url, tag.hashCode()))
      .build()
    // Without permission, Android drops it.
    context.getSystemService(NotificationManager::class.java).notify(tag, 0, notification)
  }

  /** The one Android asks for as long as the connection is kept. */
  fun connection(context: Context, connected: Boolean): Notification =
    NotificationCompat.Builder(context, CONNECTION)
      .setSmallIcon(R.drawable.notification)
      .setColor(context.getColor(R.color.brand))
      .setContentTitle(context.getString(if (connected) R.string.connected else R.string.connecting))
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setOngoing(true)
      .setShowWhen(false)
      .setContentIntent(opens(context, null, 0))
      .build()

  private fun opens(context: Context, path: String?, code: Int): PendingIntent {
    val intent = Intent(context, MainActivity::class.java)
    if (path != null) intent.putExtra(PATH, path)
    return PendingIntent.getActivity(context, code, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
  }
}
