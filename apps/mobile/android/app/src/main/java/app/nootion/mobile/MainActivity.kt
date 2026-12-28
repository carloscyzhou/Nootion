package app.nootion.mobile

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.PowerManager
import android.provider.MediaStore
import android.provider.Settings
import android.text.InputType
import android.util.Base64
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONException
import org.json.JSONObject

/** The web app of the person's server, or the question which one it is. */
class MainActivity : ComponentActivity() {
  private lateinit var store: Store
  private lateinit var root: FrameLayout
  private var web: WebView? = null
  private var picked: ValueCallback<Array<Uri>>? = null

  private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
    val data = result.data
    val several = data?.clipData
    val files = when {
      result.resultCode != RESULT_OK || data == null -> null
      several != null -> Array(several.itemCount) { several.getItemAt(it).uri }
      else -> data.data?.let { arrayOf(it) }
    }
    picked?.onReceiveValue(files)
    picked = null
  }
  private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) offerPhone()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    store = Store(this)
    root = FrameLayout(this)
    // Pages don't know of the system's bars in every web view: the window leaves them room instead.
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    setContentView(root)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val page = web
        if (page != null && page.canGoBack()) page.goBack() else moveTaskToBack(true)
      }
    })
    if (store.server == null) askServer() else openServer(pathIn(intent))
    PushService.start(this)
  }

  /** A notification was touched while the app was open. */
  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    val path = pathIn(intent) ?: return
    val page = web
    if (page == null) openServer(path) else page.loadUrl(store.server + path)
  }

  override fun onDestroy() {
    web?.destroy()
    super.onDestroy()
  }

  /** A path of the server, never another site ("//elsewhere"). */
  private fun pathIn(intent: Intent?): String? {
    val server = store.server ?: return null
    return intent?.getStringExtra(Notifications.PATH)?.takeIf { it.startsWith("/") && originOf(server + it) == server }
  }

  // --- Which server ---

  private fun askServer() {
    leavePage()
    val column = column()
    val address = EditText(this).apply {
      hint = "notes.example.org"
      inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
      imeOptions = EditorInfo.IME_ACTION_GO
      setSingleLine()
      setText(store.server.orEmpty())
    }
    val said = TextView(this)
    val open = Button(this).apply { setText(R.string.open) }
    column.addView(TextView(this).apply {
      setText(R.string.server_title)
      textSize = 22f
    })
    column.addView(address)
    column.addView(said)
    column.addView(open)

    fun connect() {
      val typed = address.text.toString().trim()
      if (typed.isEmpty() || !open.isEnabled) return
      open.isEnabled = false
      said.setText(R.string.connecting)
      Thread {
        val found = findServer(typed)
        runOnUiThread {
          if (isDestroyed) return@runOnUiThread
          open.isEnabled = true
          said.text = if (found == null) getString(R.string.no_server) else ""
          if (found == null) return@runOnUiThread
          if (found.startsWith("https:")) return@runOnUiThread choose(found)
          AlertDialog.Builder(this)
            .setMessage(R.string.not_encrypted)
            .setPositiveButton(R.string.open) { _, _ -> choose(found) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
        }
      }.start()
    }
    open.setOnClickListener { connect() }
    address.setOnEditorActionListener { _, _, _ ->
      connect()
      true
    }
  }

  private fun choose(server: String) {
    if (server != store.server) forgetPhone()
    store.server = server
    openServer(null)
  }

  /** The Nootion server at what was typed, HTTPS before HTTP. */
  private fun findServer(typed: String): String? {
    val addresses = if (typed.contains("://")) listOf(typed) else listOf("https://$typed", "http://$typed")
    return addresses.mapNotNull { originOf(it) }.firstNotNullOfOrNull { answering(it) }
  }

  private fun answering(origin: String): String? {
    try {
      val http = URL("$origin/api/health").openConnection() as HttpURLConnection
      http.connectTimeout = 8_000
      http.readTimeout = 8_000
      try {
        val said = JSONObject(http.inputStream.bufferedReader().readText())
        // Where it was sent on to (www, another port).
        return if (said.optBoolean("ok") && said.has("version")) originOf(http.url.toString()) else null
      } finally {
        http.disconnect()
      }
    } catch (_: IOException) {
      return null
    } catch (_: JSONException) {
      return null
    }
  }

  private fun switchServer() {
    val page = web
    val device = store.deviceId
    if (page == null || device == null) return askServer()
    // The server left behind shouldn't write to this phone any more.
    page.evaluateJavascript("fetch('/api/push/devices/' + ${JSONObject.quote(device)}, { method: 'DELETE', keepalive: true }); 0") {
      forgetPhone()
      page.postDelayed({ if (!isDestroyed) askServer() }, 500)
    }
  }

  private fun unreachable(path: String?) {
    leavePage()
    val column = column()
    column.addView(TextView(this).apply {
      text = getString(R.string.unreachable) + "\n" + store.server
      textSize = 18f
    })
    column.addView(Button(this).apply {
      setText(R.string.retry)
      setOnClickListener { openServer(path) }
    })
    column.addView(Button(this).apply {
      setText(R.string.switch_server)
      setOnClickListener { askServer() }
    })
  }

  private fun column(): LinearLayout {
    val gap = (24 * resources.displayMetrics.density).toInt()
    val column = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      setPadding(gap, gap, gap, gap)
      dividerDrawable = GradientDrawable().apply { setSize(0, gap / 2) }
      showDividers = LinearLayout.SHOW_DIVIDER_MIDDLE
    }
    val width = minOf(resources.displayMetrics.widthPixels, gap * 20)
    root.addView(column, FrameLayout.LayoutParams(width, MATCH_PARENT, Gravity.CENTER))
    return column
  }

  private fun leavePage() {
    root.removeAllViews()
    web?.destroy()
    web = null
  }

  // --- The page ---

  @SuppressLint("SetJavaScriptEnabled")
  private fun openServer(path: String?) {
    leavePage()
    val server = store.server ?: return askServer()
    val page = WebView(this)
    web = page
    page.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      allowFileAccess = false
      allowContentAccess = false
    }
    page.webViewClient = Client(server)
    page.webChromeClient = Chrome()
    page.setDownloadListener { url, _, disposition, type, _ -> download(url, disposition, type) }
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
      WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
    ) {
      // Heard from pages of the server only, and not from what they embed.
      WebViewCompat.addWebMessageListener(page, "nootionNative", setOf(server)) { _, message, _, isMainFrame, _ ->
        if (isMainFrame) message.data?.let { heard(it) }
      }
      WebViewCompat.addDocumentStartJavaScript(page, BRIDGE, setOf(server))
    }
    root.addView(page, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
    page.loadUrl(server + (path ?: "/"))
  }

  private inner class Client(private val server: String) : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
      if (!request.isForMainFrame) return false
      val url = request.url
      val onWeb = url.scheme == "http" || url.scheme == "https"
      // Links of the server's pages to elsewhere go to the browser; signing in with another site (SSO) stays here.
      val leaves = originOf(url.toString()) != server && originOf(view.url) == server && request.hasGesture() && !request.isRedirect
      if (onWeb && !leaves) return false
      if (onWeb || url.scheme in listOf("mailto", "tel", "sms")) {
        try {
          startActivity(Intent(Intent.ACTION_VIEW, url))
        } catch (_: ActivityNotFoundException) {
          // No app for it on this phone.
        }
      }
      return true
    }

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
      if (!request.isForMainFrame || view !== web) return
      val at = request.url
      val path = (at.encodedPath ?: "/") + (at.encodedQuery?.let { "?$it" } ?: "")
      view.post { if (view === web) unreachable(path.takeIf { originOf(at.toString()) == server }) }
    }
  }

  private inner class Chrome : WebChromeClient() {
    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
      picked?.onReceiveValue(null)
      picked = callback
      val several = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
      return try {
        pickFiles.launch(params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, several))
        true
      } catch (_: ActivityNotFoundException) {
        picked = null
        false
      }
    }
  }

  private fun download(url: String, disposition: String?, type: String?) {
    // Files the page makes itself (blob:) come over the bridge.
    if (originOf(url) == null) return
    val name = URLUtil.guessFileName(url, disposition, type)
    val request = DownloadManager.Request(Uri.parse(url))
      .setMimeType(type)
      .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
      .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
    CookieManager.getInstance().getCookie(url)?.let { request.addRequestHeader("cookie", it) }
    getSystemService(DownloadManager::class.java).enqueue(request)
  }

  // --- What the page says (window.nootionApp) ---

  private fun heard(json: String) {
    val said = try {
      JSONObject(json)
    } catch (_: JSONException) {
      return
    }
    when (said.optString("type")) {
      "switch-server" -> switchServer()
      "push-ready" ->
        if (Notifications.allowed(this)) offerPhone()
        else if (Build.VERSION.SDK_INT >= 33) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
      "push-device" -> {
        val id = said.optString("id")
        val secret = said.optString("secret")
        if (id.isEmpty() || secret.isEmpty()) return
        store.register(id, secret, said.optJSONObject("fcm")?.toString())
        PushService.start(this, anew = true)
        Fcm.setUp(applicationContext)
        askBattery()
      }
      "push-off" -> forgetPhone()
      "file" -> save(said.optString("name"), said.optString("data"))
    }
  }

  /** Tells the page of this phone, which registers it with the account that is signed in. */
  private fun offerPhone() {
    val page = web ?: return
    if (originOf(page.url) != store.server) return
    val maker = Build.MANUFACTURER.replaceFirstChar { it.uppercase() }
    val phone = JSONObject()
      .put("platform", "android")
      // Google's comes later, by PUT /api/push/device: it may never answer.
      .put("token", JSONObject.NULL)
      .put("sandbox", false)
      .put("name", if (Build.MODEL.startsWith(maker, ignoreCase = true)) Build.MODEL else maker + " " + Build.MODEL)
      .put("device", store.deviceId ?: JSONObject.NULL)
    page.evaluateJavascript("window.dispatchEvent(new CustomEvent('nootion:push-token', { detail: $phone }))", null)
  }

  private fun forgetPhone() {
    store.unregister()
    PushService.stop(this)
  }

  /** Once: a phone that sleeps cuts the connection of the apps that aren't exempted. */
  @SuppressLint("BatteryLife")
  private fun askBattery() {
    if (store.askedBattery || getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)) return
    store.askedBattery = true
    try {
      startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    } catch (_: ActivityNotFoundException) {
      // Some makers have settings of their own only (docs/MOBILE.md).
    }
  }

  /** A file the page made itself, as a data: address. */
  private fun save(name: String, data: String) {
    Thread {
      val saved = try {
        write(name.ifBlank { "nootion" }, data)
      } catch (_: IOException) {
        false
      } catch (_: IllegalArgumentException) {
        false
      }
      runOnUiThread { Toast.makeText(this, if (saved) R.string.saved else R.string.not_saved, Toast.LENGTH_LONG).show() }
    }.start()
  }

  private fun write(name: String, data: String): Boolean {
    val bytes = Base64.decode(data.substringAfter(","), Base64.DEFAULT)
    val type = data.substringAfter("data:").substringBefore(",").substringBefore(";")
    val values = ContentValues()
    values.put(MediaStore.Downloads.DISPLAY_NAME, name)
    values.put(MediaStore.Downloads.MIME_TYPE, type.ifEmpty { "application/octet-stream" })
    val file = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: return false
    val out = contentResolver.openOutputStream(file) ?: return false
    out.use { it.write(bytes) }
    return true
  }

  private companion object {
    /** What pages find in window.nootionApp (apps/web/src/lib/nativeApp.ts), and the files they make, which a web view can't save. */
    const val BRIDGE = """
      (() => {
        if (window.top !== window) return;
        const native = window.nootionNative;
        window.nootionApp = {
          switchServer: () => native.postMessage('{"type":"switch-server"}'),
          send: (message) => native.postMessage(String(message)),
        };
        const made = new Map();
        const create = URL.createObjectURL;
        URL.createObjectURL = (of) => {
          const url = create.call(URL, of);
          if (of instanceof Blob) {
            made.set(url, of);
            if (made.size > 20) made.delete(made.keys().next().value);
          }
          return url;
        };
        const click = HTMLAnchorElement.prototype.click;
        HTMLAnchorElement.prototype.click = function () {
          const blob = this.hasAttribute('download') && made.get(this.href);
          if (!blob) return click.call(this);
          const name = this.download;
          const reader = new FileReader();
          reader.onload = () => native.postMessage(JSON.stringify({ type: 'file', name, data: reader.result }));
          reader.readAsDataURL(blob);
        };
      })();
    """
  }
}
