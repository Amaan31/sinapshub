package id.amaan.sinapshub

import android.app.Activity
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PersistableBundle
import android.os.SystemClock
import android.provider.Settings
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.browser.customtabs.CustomTabsClient
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

internal object AccountSessionLanguage {
    private const val PREFS_NAME = "maam_ui_prefs"
    private const val PREF_ENGLISH_KEY = "ui_english"
    // Sinaps Hub: mode bahasa ketiga (Bahasa Indonesia) untuk teks native.
    private const val PREF_INDONESIAN_KEY = "ui_indonesian"

    @Volatile
    var english = Locale.getDefault().language != "zh"

    @Volatile
    var indonesian = true

    fun init(context: Context) {
        val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        english = if (prefs.contains(PREF_ENGLISH_KEY)) {
            prefs.getBoolean(PREF_ENGLISH_KEY, english)
        } else {
            Locale.getDefault().language != "zh"
        }
        // Instalasi baru Sinaps Hub memakai Bahasa Indonesia sampai frontend mengirim pilihan lain.
        indonesian = if (prefs.contains(PREF_INDONESIAN_KEY)) {
            prefs.getBoolean(PREF_INDONESIAN_KEY, true)
        } else {
            !prefs.contains(PREF_ENGLISH_KEY)
        }
        if (indonesian) english = true
    }

    fun setLanguage(context: Context, english: Boolean, indonesian: Boolean) {
        this.english = english || indonesian
        this.indonesian = indonesian
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putBoolean(PREF_ENGLISH_KEY, this.english)
            .putBoolean(PREF_INDONESIAN_KEY, indonesian)
            .apply()
    }

    fun setEnglish(context: Context, value: Boolean) = setLanguage(context, value, false)

    fun text(chinese: String, english: String): String = if (this.english) english else chinese

    fun text(chinese: String, english: String, indonesian: String): String = when {
        this.indonesian -> indonesian
        this.english -> english
        else -> chinese
    }

    fun localizeTitle(raw: String): String {
        if (!this.english) return raw
        return raw
            .replace("小豆 · 豆包", "Xiaodou · Doubao")
            .replace("小豆", "Xiaodou")
            .replace("已登录账号", if (indonesian) "Akun yang sudah masuk" else "Signed-in account")
    }
}

@InvokeArg
class UiLanguageArgs {
    var english: Boolean = false
    var indonesian: Boolean = false
}

@InvokeArg
class PhoneControlArgs {
    /** bubbleStatus | bubbleStart | bubbleStop | bubbleBadge | openOverlaySettings |
     *  accessibilityStatus | openAccessibilitySettings | phoneAction |
     *  agentServiceStart | agentServiceStop (dipanggil Rust, bukan frontend)
     *  termuxStatus | termuxRequestPermission | termuxStartSshd (Gelombang H) */
    var op: String = ""
    var badge: Int = 0
    var action: String = ""
    var x: Double = 0.0
    var y: Double = 0.0
    var text: String? = null
}

@InvokeArg
class EvalAccountScriptArgs {
    var providerId: String = ""
    var uuid: String = ""
    var script: String = ""
}

@InvokeArg
class DesktopModeArgs {
    var providerId: String = ""
    var uuid: String? = null
    /** "on" | "off" | "default" (hapus pilihan akun, ikut bawaan situs). */
    var mode: String = "default"
}

@InvokeArg
class SubscribeEventsArgs {
    lateinit var channel: Channel
}

@InvokeArg
class OpenSessionArgs {
    var providerId: String = ""
    var providerName: String = ""
    var uuid: String = ""
    var alias: String = ""
    var autoAlias: Boolean = false
    var entryUrl: String = ""
    var allowedHosts: Array<String> = emptyArray()
    var proxyUrl: String? = null
    var timezone: String? = null
    var timezoneInitScript: String? = null
    var switchSeq: Long = 0L
    var viewInstanceId: Long = 0L
    var isColdStart: Boolean = false
}

@InvokeArg
class UpdateTitleArgs {
    var switchSeq: Long = 0L
    var title: String = ""
}

@InvokeArg
class CloseSessionArgs {
    var switchSeq: Long = 0L
}

@InvokeArg
class SaveDownloadArgs {
    var source: String = ""
    var filename: String = ""
    var mimeType: String = ""
}

@InvokeArg
class DeleteProfileArgs {
    var uuid: String = ""
}

@InvokeArg
class CopyProfileCookieArgs {
    var uuid: String = ""
    var url: String = ""
    var text: String? = null
}

@InvokeArg
class MobileCookieSpecArg {
    var name: String = ""
    var value: String = ""
    var domain: String = ""
    var path: String = "/"
    var secure: Boolean = true
    var httpOnly: Boolean = false
    var sameSite: String? = null
    var maxAgeSecs: Long? = null
}

@InvokeArg
class ImportProfileCookiesArgs {
    var uuid: String = ""
    var url: String = ""
    var cookies: Array<String> = emptyArray()
    var cookieSpecs: Array<MobileCookieSpecArg> = emptyArray()
}

@InvokeArg
class ExportProfileCookiesArgs {
    var uuid: String = ""
    var allowedHosts: Array<String> = emptyArray()
    var urls: Array<String> = emptyArray()
}

@InvokeArg
class CookieVaultPutArgs {
    var uuid: String = ""
    var payload: String = ""
}

@InvokeArg
class CookieVaultUuidArgs {
    var uuid: String = ""
}

@InvokeArg
class OpenExternalUrlArgs {
    var url: String = ""
}

@InvokeArg
class FetchTextArgs {
    var url: String = ""
    var userAgent: String = ""
    var accept: String? = null
}

@InvokeArg
class HttpRequestArgs {
    var method: String = "GET"
    var url: String = ""
    var headers: Map<String, String>? = null
    var body: String? = null
}

@InvokeArg
class DownloadApkArgs {
    var url: String = ""
    var sha256: String? = null
    var filename: String = ""
    var userAgent: String = ""
    // Sinaps Hub: true = unduh saja (Rust memverifikasi tanda tangan dulu, lalu memanggil
    // installDownloadedApk). false = perilaku lama (unduh lalu langsung buka pemasang).
    var downloadOnly: Boolean = false
}

@InvokeArg
class InstallDownloadedApkArgs {
    var path: String = ""
}

@TauriPlugin
class AccountSessionPlugin(private val activity: Activity) : Plugin(activity) {
    init {
        AccountSessionLanguage.init(activity)
    }

    @Volatile
    private var lastDownloadedUrl: String? = null

    @Volatile
    private var lastDownloadedPath: String? = null

    @Volatile
    private var lastBackPressMs: Long = 0L

    @Volatile
    private var backCallbackInstalled: Boolean = false

    // Sinaps Hub: inset sistem (status bar, navigasi 3 tombol, notch) untuk CSS.
    // Tauri memakai edge-to-edge, tapi WebView di sebagian HP (mis. Mi 9 SE, Android 15)
    // melaporkan env(safe-area-inset-*) = 0, sehingga tab bawah tertimpa tombol navigasi.
    // Nilai asli dikirim sebagai --sinaps-safe-top/right/bottom/left (px CSS); CSS memakai
    // max(env(...), var(--sinaps-safe-...)) jadi tidak dobel di WebView yang sudah benar.
    @Volatile
    private var insetScript: ScriptHandler? = null

    @Volatile
    private var insetsInstalled: Boolean = false

    private fun installSafeInsets(webView: WebView) {
        if (insetsInstalled) return
        insetsInstalled = true
        activity.runOnUiThread {
            ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
                val bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
                )
                val d = v.resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
                fun px(value: Int): String = String.format(Locale.US, "%.2fpx", value / d)
                val js = "(function(){try{var r=document.documentElement;if(!r)return;var s=r.style;" +
                    "s.setProperty('--sinaps-safe-top','${px(bars.top)}');" +
                    "s.setProperty('--sinaps-safe-right','${px(bars.right)}');" +
                    "s.setProperty('--sinaps-safe-bottom','${px(bars.bottom)}');" +
                    "s.setProperty('--sinaps-safe-left','${px(bars.left)}');}catch(_){}})();"
                webView.evaluateJavascript(js, null)
                // Juga dipasang sebagai skrip awal dokumen supaya tetap ada setelah halaman dimuat ulang.
                if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                    try {
                        insetScript?.remove()
                        insetScript = WebViewCompat.addDocumentStartJavaScript(webView, js, setOf("*"))
                    } catch (_: Throwable) {
                    }
                }
                ViewCompat.onApplyWindowInsets(v, insets)
            }
            ViewCompat.requestApplyInsets(webView)
        }
    }

    override fun load(webView: WebView) {
        installSafeInsets(webView)
        if (backCallbackInstalled) return
        val compActivity = activity as? ComponentActivity ?: return
        backCallbackInstalled = true
        activity.runOnUiThread {
            compActivity.onBackPressedDispatcher.addCallback(
                compActivity,
                object : OnBackPressedCallback(true) {
                    override fun handleOnBackPressed() {
                        webView.evaluateJavascript(
                            "(function(){ try { return typeof window.__maamHandleAndroidBack === 'function' ? Boolean(window.__maamHandleAndroidBack()) : false; } catch (_) { return false; } })()"
                        ) { result ->
                            if (result != "true") {
                                val now = SystemClock.elapsedRealtime()
                                if (lastBackPressMs > 0L && now - lastBackPressMs <= 2000L) {
                                    lastBackPressMs = 0L
                                    activity.moveTaskToBack(true)
                                } else {
                                    lastBackPressMs = now
                                    Toast.makeText(
                                        activity,
                                        AccountSessionLanguage.text("再按一次返回退出应用", "Press back again to exit", "Tekan kembali sekali lagi untuk keluar"),
                                        Toast.LENGTH_SHORT
                                    ).show()
                                }
                            }
                        }
                    }
                }
            )
        }
    }

    @Command
    fun setUiLanguage(invoke: Invoke) {
        val args = invoke.parseArgs(UiLanguageArgs::class.java)
        AccountSessionLanguage.setLanguage(activity, args.english, args.indonesian)
        invoke.resolve(JSObject())
    }

    // Sinaps Hub Gelombang L: jalankan skrip cek sesi/keepalive di WebView akun yang sedang terbuka
    // (cookie diurus WebView itu sendiri). open=false bila akun itu tidak sedang terbuka.
    @Command
    fun evalAccountScript(invoke: Invoke) {
        val args = invoke.parseArgs(EvalAccountScriptArgs::class.java)
        activity.runOnUiThread {
            val act = AccountSessionCoordinator.currentActivity()
            if (act == null || !act.evaluateForAccount(args.providerId, args.uuid, args.script) { raw ->
                    invoke.resolve(JSObject().apply {
                        put("open", true)
                        put("raw", raw ?: "null")
                    })
                }) {
                invoke.resolve(JSObject().apply { put("open", false) })
            }
        }
    }

    // Sinaps Hub: mode desktop per akun (uuid diisi) atau bawaan per situs (uuid kosong).
    @Command
    fun setDesktopMode(invoke: Invoke) {
        val args = invoke.parseArgs(DesktopModeArgs::class.java)
        if (args.providerId.isBlank()) {
            invoke.reject("providerId kosong")
            return
        }
        val uuid = args.uuid?.takeIf { it.isNotBlank() }
        if (uuid != null) {
            val value = when (args.mode) { "on" -> true; "off" -> false; else -> null }
            SinapsDesktopMode.setAccount(activity, args.providerId, uuid, value)
        } else {
            SinapsDesktopMode.setSite(activity, args.providerId, args.mode == "on")
        }
        activity.runOnUiThread {
            AccountSessionCoordinator.currentActivity()?.refreshDesktopModeFromPrefs()
        }
        invoke.resolve(JSObject().apply { put("modes", desktopModesJson()) })
    }

    // Sinaps Hub: gelembung mengambang + ambil alih HP (aksesibilitas). Aksi HP hanya dikirim
    // oleh Hub setelah kartu persetujuan disetujui pengguna.
    @Command
    fun phoneControl(invoke: Invoke) {
        val args = invoke.parseArgs(PhoneControlArgs::class.java)
        val ctx = activity.applicationContext
        fun status(): JSObject = JSObject().apply {
            put("overlayAllowed", SinapsBubbleService.canDraw(ctx))
            put("bubbleRunning", SinapsBubbleService.running)
            put("accessibilityOn", SinapsAccessibilityService.instance != null)
        }
        when (args.op) {
            "bubbleStatus", "accessibilityStatus" -> invoke.resolve(status())
            "bubbleStart" -> {
                if (!SinapsBubbleService.canDraw(ctx)) {
                    invoke.reject(AccountSessionLanguage.text("请先允许在其他应用上层显示", "Allow display over other apps first", "Izinkan tampil di atas app lain dulu"))
                    return
                }
                runCatching { SinapsBubbleService.start(ctx, args.badge) }
                    .onSuccess { invoke.resolve(status().apply { put("bubbleRunning", true) }) }
                    .onFailure { invoke.reject(it.message ?: "bubble failed") }
            }
            "bubbleStop" -> {
                SinapsBubbleService.stop(ctx)
                invoke.resolve(status().apply { put("bubbleRunning", false) })
            }
            "bubbleBadge" -> {
                if (SinapsBubbleService.running) runCatching { SinapsBubbleService.start(ctx, args.badge) }
                invoke.resolve(status())
            }
            "openOverlaySettings" -> {
                val intent = Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:${ctx.packageName}"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { activity.startActivity(intent) }
                invoke.resolve(status())
            }
            "openAccessibilitySettings" -> {
                runCatching { activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                invoke.resolve(status())
            }
            "phoneAction" -> {
                val svc = SinapsAccessibilityService.instance
                if (svc == null) {
                    invoke.reject(AccountSessionLanguage.text("无障碍服务未开启", "Accessibility service is off", "Layanan aksesibilitas belum aktif"))
                    return
                }
                activity.runOnUiThread {
                    svc.perform(args.action, args.x.toFloat(), args.y.toFloat(), args.text) { ok, msg ->
                        invoke.resolve(JSObject().apply { put("ok", ok); put("result", msg) })
                    }
                }
            }
            // Sinaps Hub Gelombang H: layanan latar depan agen (dipanggil dari Rust sinaps_agent).
            "agentServiceStart" -> {
                runCatching { SinapsAgentService.start(ctx, args.text ?: "") }
                    .onSuccess { invoke.resolve(JSObject().apply { put("agentServiceRunning", true) }) }
                    .onFailure { invoke.reject(it.message ?: "agent service failed") }
            }
            "agentServiceStop" -> {
                SinapsAgentService.stop(ctx)
                invoke.resolve(JSObject().apply { put("agentServiceRunning", false) })
            }
            // Gelombang H: Termux di HP ini (lihat SinapsTermux).
            "termuxStatus" -> invoke.resolve(termuxStatus(ctx))
            "termuxRequestPermission" -> {
                if (!SinapsTermux.installed(ctx)) {
                    invoke.reject(AccountSessionLanguage.text("未安装 Termux", "Termux is not installed", "Termux belum terpasang"))
                    return
                }
                activity.runOnUiThread {
                    runCatching { SinapsTermux.requestPermission(activity) }
                    invoke.resolve(termuxStatus(ctx))
                }
            }
            "termuxStartSshd" -> {
                val err = SinapsTermux.startSshd(ctx)
                if (err != null) invoke.reject(err) else invoke.resolve(termuxStatus(ctx).apply { put("sent", true) })
            }
            else -> invoke.reject("unknown op")
        }
    }

    private fun termuxStatus(ctx: Context): JSObject = JSObject().apply {
        put("termuxInstalled", SinapsTermux.installed(ctx))
        put("termuxPermission", SinapsTermux.permissionGranted(ctx))
    }

    @Command
    fun getDesktopModes(invoke: Invoke) {
        val videos = JSObject()
        SinapsDesktopMode.avatarVideos(activity).forEach { (k, v) -> videos.put(k, v) }
        invoke.resolve(JSObject().apply {
            put("modes", desktopModesJson())
            put("avatarVideos", videos)
        })
    }

    private fun desktopModesJson(): JSObject {
        val out = JSObject()
        SinapsDesktopMode.snapshot(activity).forEach { (k, v) -> out.put(k, v) }
        return out
    }

    @Command
    fun subscribeEvents(invoke: Invoke) {
        val args = invoke.parseArgs(SubscribeEventsArgs::class.java)
        AccountSessionCoordinator.setEventChannel(args.channel)
        invoke.resolve(JSObject())
    }

    @Command
    fun checkCapabilities(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val supported = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
                val profiles = JSArray()
                if (supported) {
                    for (name in ProfileStore.getInstance().allProfileNames) {
                        profiles.put(name)
                    }
                }
                val ret = JSObject().apply {
                    put("multiProfileSupported", supported)
                    put("profileNames", profiles)
                }
                invoke.resolve(ret)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("检测 Android WebView 能力异常", "Failed to check Android WebView capabilities", "Gagal memeriksa kemampuan WebView Android"))
            }
        }
    }

    @Command
    fun openAccountSession(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(OpenSessionArgs::class.java)
            activity.runOnUiThread {
                try {
                    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        invoke.reject(AccountSessionLanguage.text("系统 WebView 不支持 MULTI_PROFILE", "System WebView does not support MULTI_PROFILE", "WebView sistem tidak mendukung MULTI_PROFILE"))
                        return@runOnUiThread
                    }
                    if (args.isColdStart) {
                        val allNames = ProfileStore.getInstance().allProfileNames
                        if (!allNames.contains(args.uuid)) {
                            invoke.reject(AccountSessionLanguage.text("已提交账号的 Profile 不存在", "Account profile does not exist", "Profil akun tidak ditemukan"))
                            return@runOnUiThread
                        }
                    }

                    val spec = AndroidAccountSessionSpec(
                        providerId = args.providerId,
                        providerName = args.providerName,
                        uuid = args.uuid,
                        alias = args.alias,
                        autoAlias = args.autoAlias,
                        entryUrl = args.entryUrl,
                        allowedHosts = args.allowedHosts.toList(),
                        timezone = args.timezone,
                        timezoneInitScript = args.timezoneInitScript,
                        proxyUrl = args.proxyUrl,
                        switchSeq = args.switchSeq,
                        viewInstanceId = args.viewInstanceId,
                        isColdStart = args.isColdStart,
                    )

                    val existing = AccountSessionCoordinator.beginSession(spec)
                    if (!AccountSessionCoordinator.isCurrent(spec.switchSeq, spec.viewInstanceId)) {
                        invoke.reject(AccountSessionLanguage.text("切换请求已过期", "Switch request expired", "Permintaan ganti akun sudah kedaluwarsa"))
                        return@runOnUiThread
                    }
                    if (existing != null && !existing.isFinishing && !existing.isDestroyed) {
                        existing.bindSessionSpec(spec)
                    } else {
                        val intent = Intent(activity, AccountWebActivity::class.java).apply {
                            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                        }
                        activity.startActivity(intent)
                    }
                    invoke.resolve(JSObject())
                } catch (t: Throwable) {
                    val detail = t.message ?: t.javaClass.simpleName
                    invoke.reject(AccountSessionLanguage.text("打开账号会话失败: $detail", "Failed to open account session: $detail", "Gagal membuka sesi akun: $detail"))
                }
            }
        } catch (t: Throwable) {
            val detail = t.message ?: t.javaClass.simpleName
            invoke.reject(AccountSessionLanguage.text("打开账号会话失败: $detail", "Failed to open account session: $detail", "Gagal membuka sesi akun: $detail"))
        }
    }

    @Command
    fun updateAccountTitle(invoke: Invoke) {
        val args = invoke.parseArgs(UpdateTitleArgs::class.java)
        activity.runOnUiThread {
            AccountSessionCoordinator.markCommittedAndReveal(args.switchSeq, args.title)
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun closeActiveSession(invoke: Invoke) {
        val args = invoke.parseArgs(CloseSessionArgs::class.java)
        activity.runOnUiThread {
            val previous = AccountSessionCoordinator.currentActiveSpec()
            val act = AccountSessionCoordinator.invalidateAndClose(args.switchSeq)
            act?.closeAndFinishFromManager(keepPage = previous != null && args.switchSeq > previous.switchSeq)
            invoke.resolve(JSObject())
        }
    }

    @Command
    fun deleteProfile(invoke: Invoke) {
        val args = invoke.parseArgs(DeleteProfileArgs::class.java)
        activity.runOnUiThread {
            try {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    invoke.resolve(JSObject())
                    return@runOnUiThread
                }
                if (AccountSessionCoordinator.isUuidActive(args.uuid)) {
                    invoke.reject(AccountSessionLanguage.text("目标 Profile 视图尚未销毁", "Target profile view is still active", "Tampilan profil tujuan masih aktif"))
                    return@runOnUiThread
                }
                RecentAccountPages.discardProfile(args.uuid)
                val store = ProfileStore.getInstance()
                if (store.allProfileNames.contains(args.uuid)) {
                    val deleted = store.deleteProfile(args.uuid)
                    if (!deleted) {
                        invoke.reject(AccountSessionLanguage.text("系统 Profile 正在被占用，待下次启动重试", "System profile is busy; retry after restart", "Profil sistem sedang dipakai; coba lagi setelah app dibuka ulang"))
                        return@runOnUiThread
                    }
                }
                invoke.resolve(JSObject())
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("删除 Android Profile 失败", "Failed to delete Android profile", "Gagal menghapus profil Android"))
            }
        }
    }

    @Command
    fun copyProfileCookie(invoke: Invoke) {
        val args = invoke.parseArgs(CopyProfileCookieArgs::class.java)
        activity.runOnUiThread {
            try {
                val cookies = if (!args.text.isNullOrEmpty()) {
                    args.text!!
                } else {
                    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                        invoke.reject(AccountSessionLanguage.text("系统 WebView 不支持 MULTI_PROFILE", "System WebView does not support MULTI_PROFILE", "WebView sistem tidak mendukung MULTI_PROFILE"))
                        return@runOnUiThread
                    }
                    ProfileStore.getInstance().getProfile(args.uuid)
                        ?.cookieManager?.getCookie(args.url)
                }
                if (cookies.isNullOrEmpty()) {
                    invoke.reject(AccountSessionLanguage.text("该账号暂无可复制的 Cookie，请先登录", "No cookies to copy yet. Please sign in first.", "Belum ada cookie untuk disalin. Masuk dulu ke akunnya."))
                    return@runOnUiThread
                }
                val clipboard = activity.getSystemService(ClipboardManager::class.java)
                if (clipboard == null) {
                    invoke.reject(AccountSessionLanguage.text("无法写入系统剪贴板，请重试", "Failed to write to clipboard. Please retry.", "Gagal menyalin ke papan klip. Coba lagi."))
                    return@runOnUiThread
                }
                val clip = ClipData.newPlainText("Cookie", cookies)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    clip.description.extras = PersistableBundle().apply {
                        putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
                    }
                }
                clipboard.setPrimaryClip(clip)
                invoke.resolve(JSObject())
            } catch (error: Exception) {
                invoke.reject(AccountSessionLanguage.text("复制 Cookie 失败，请稍后重试", "Failed to copy cookies. Please retry later.", "Gagal menyalin cookie. Coba lagi nanti."))
            }
        }
    }

    @Command
    fun importProfileCookies(invoke: Invoke) {
        val args = invoke.parseArgs(ImportProfileCookiesArgs::class.java)
        activity.runOnUiThread {
            try {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    invoke.reject(AccountSessionLanguage.text("系统 WebView 不支持 MULTI_PROFILE", "System WebView does not support MULTI_PROFILE", "WebView sistem tidak mendukung MULTI_PROFILE"))
                    return@runOnUiThread
                }
                val cookieManager = ProfileStore.getInstance().getOrCreateProfile(args.uuid).cookieManager
                cookieManager.setAcceptCookie(true)
                val pairs = ArrayList<Pair<String, String>>()
                if (args.cookieSpecs.isNotEmpty()) {
                    for (spec in args.cookieSpecs) {
                        val name = spec.name.trim()
                        if (name.isEmpty()) continue
                        val rawDom = spec.domain.trim().lowercase()
                        val bareHost = rawDom.trimStart('.')
                        val targetUrl = if (bareHost.isNotEmpty() && !bareHost.contains('/') && !bareHost.contains(' ')) {
                            "https://$bareHost/"
                        } else {
                            args.url
                        }
                        val path = spec.path.ifBlank { "/" }
                        val maxAge = (spec.maxAgeSecs ?: 604800L).coerceIn(60L, 365L * 86400L)
                        val sb = StringBuilder()
                        sb.append(name).append('=').append(spec.value)
                        if (!name.startsWith("__Host-") && rawDom.startsWith(".")) {
                            sb.append("; Domain=").append(rawDom)
                        }
                        sb.append("; Path=").append(path)
                        sb.append("; Max-Age=").append(maxAge)
                        if (spec.secure) sb.append("; Secure")
                        if (spec.httpOnly) sb.append("; HttpOnly")
                        when (spec.sameSite?.trim()?.lowercase()) {
                            "lax" -> sb.append("; SameSite=Lax")
                            "strict" -> sb.append("; SameSite=Strict")
                            "none", "no_restriction" -> sb.append("; SameSite=None")
                        }
                        pairs.add(Pair(targetUrl, sb.toString()))
                    }
                } else {
                    for (header in args.cookies) {
                        if (header.isNotBlank()) {
                            val targetUrl = resolveCookieTargetUrl(header, args.url)
                            pairs.add(Pair(targetUrl, header))
                        }
                    }
                }
                if (pairs.isEmpty()) {
                    invoke.reject(AccountSessionLanguage.text("未生成可写入 Android 容器的 Cookie，请检查格式", "No valid cookies found for Android profile. Check format.", "Tidak ada cookie valid untuk profil Android. Periksa formatnya."))
                    return@runOnUiThread
                }
                RecentAccountPages.discardProfile(args.uuid)
                val remaining = AtomicInteger(pairs.size)
                for ((targetUrl, header) in pairs) {
                    cookieManager.setCookie(targetUrl, header) {
                        if (remaining.decrementAndGet() == 0) {
                            cookieManager.flush()
                            invoke.resolve(JSObject())
                        }
                    }
                }
            } catch (error: Exception) {
                invoke.reject(AccountSessionLanguage.text("导入 Cookie 失败，请检查格式后重试", "Failed to import cookies. Check format and retry.", "Gagal mengimpor cookie. Periksa format lalu coba lagi."))
            }
        }
    }

    private fun resolveCookieTargetUrl(header: String, fallbackUrl: String): String {
        val parts = header.split(';')
        for (i in 1 until parts.size) {
            val kv = parts[i].trim()
            if (kv.startsWith("domain=", ignoreCase = true)) {
                val rawDomain = kv.substring(7).trim().trim('.', ' ', '"')
                if (rawDomain.isNotEmpty() && !rawDomain.contains('/') && !rawDomain.contains(' ')) {
                    return "https://$rawDomain/"
                }
            }
        }
        return fallbackUrl
    }

    @Command
    fun exportProfileCookies(invoke: Invoke) {
        val args = invoke.parseArgs(ExportProfileCookiesArgs::class.java)
        activity.runOnUiThread {
            try {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    invoke.reject(AccountSessionLanguage.text("系统 WebView 不支持 MULTI_PROFILE", "System WebView does not support MULTI_PROFILE", "WebView sistem tidak mendukung MULTI_PROFILE"))
                    return@runOnUiThread
                }
                val cookieManager = ProfileStore.getInstance().getProfile(args.uuid)?.cookieManager
                val arr = JSArray()
                val allowedSet = args.allowedHosts
                    .map { it.trim().trimStart('.').lowercase() }
                    .filter { it.isNotEmpty() }
                    .toSet()
                if (cookieManager != null) {
                    val seen = HashSet<String>()
                    for (rawUrl in args.urls) {
                        val u = rawUrl.trim()
                        if (u.isEmpty()) continue
                        val host = try {
                            Uri.parse(u).host?.lowercase()?.trimStart('.') ?: ""
                        } catch (_: Exception) {
                            ""
                        }
                        if (host.isEmpty()) continue
                        val rawCookie = cookieManager.getCookie(u) ?: continue
                        for (pair in rawCookie.split(';')) {
                            val trimmed = pair.trim()
                            val eqIdx = trimmed.indexOf('=')
                            if (eqIdx <= 0) continue
                            val name = trimmed.substring(0, eqIdx).trim()
                            val value = trimmed.substring(eqIdx + 1).trim()
                            if (name.isEmpty()) continue
                            val dedupKey = "$host|$name"
                            if (!seen.add(dedupKey)) continue
                            val exportedDomain = if (!name.startsWith("__Host-") && allowedSet.contains(host)) {
                                ".$host"
                            } else {
                                host
                            }
                            val item = JSObject().apply {
                                put("name", name)
                                put("value", value)
                                put("domain", exportedDomain)
                                put("path", "/")
                                put("secure", u.startsWith("https://", ignoreCase = true))
                                put("httpOnly", false)
                                put("maxAgeSecs", 604800L)
                            }
                            arr.put(item)
                        }
                    }
                }
                val ret = JSObject().apply {
                    put("cookies", arr)
                }
                invoke.resolve(ret)
            } catch (error: Exception) {
                invoke.reject(AccountSessionLanguage.text("导出 Cookie 失败，请稍后重试", "Failed to export cookies. Please retry later.", "Gagal mengekspor cookie. Coba lagi nanti."))
            }
        }
    }

    // Sinaps Hub: brankas cookie per akun (Android Keystore). Isi tidak pernah di-log; pesan
    // error hanya teks umum tanpa isi cookie.
    @Command
    fun cookieVaultPut(invoke: Invoke) {
        val args = invoke.parseArgs(CookieVaultPutArgs::class.java)
        val ctx = activity.applicationContext
        thread {
            try {
                SinapsCookieVault.put(ctx, args.uuid, args.payload)
                invoke.resolve(JSObject())
            } catch (e: SinapsCookieVault.VaultUnavailable) {
                invoke.reject(e.message ?: "cookie vault unavailable")
            } catch (t: Throwable) {
                invoke.reject("cookie vault write failed")
            }
        }
    }

    @Command
    fun cookieVaultGet(invoke: Invoke) {
        val args = invoke.parseArgs(CookieVaultUuidArgs::class.java)
        val ctx = activity.applicationContext
        thread {
            try {
                val payload = SinapsCookieVault.get(ctx, args.uuid)
                invoke.resolve(JSObject().apply { if (payload != null) put("payload", payload) })
            } catch (e: SinapsCookieVault.VaultUnavailable) {
                invoke.reject(e.message ?: "cookie vault unavailable")
            } catch (t: Throwable) {
                invoke.reject("cookie vault read failed")
            }
        }
    }

    @Command
    fun cookieVaultDelete(invoke: Invoke) {
        val args = invoke.parseArgs(CookieVaultUuidArgs::class.java)
        val ctx = activity.applicationContext
        thread {
            try {
                SinapsCookieVault.delete(ctx, args.uuid)
                invoke.resolve(JSObject())
            } catch (e: SinapsCookieVault.VaultUnavailable) {
                invoke.reject(e.message ?: "cookie vault unavailable")
            } catch (t: Throwable) {
                invoke.reject("cookie vault delete failed")
            }
        }
    }

    @Command
    fun cookieVaultList(invoke: Invoke) {
        val ctx = activity.applicationContext
        thread {
            try {
                val arr = JSArray()
                for ((uuid, savedAt) in SinapsCookieVault.list(ctx)) {
                    arr.put(JSObject().apply {
                        put("uuid", uuid)
                        put("savedAtMs", savedAt)
                    })
                }
                invoke.resolve(JSObject().apply { put("items", arr) })
            } catch (t: Throwable) {
                invoke.reject("cookie vault list failed")
            }
        }
    }

    @Command
    fun openExternalUrl(invoke: Invoke) {
        val args = invoke.parseArgs(OpenExternalUrlArgs::class.java)
        activity.runOnUiThread {
            try {
                val uri = Uri.parse(args.url)
                val scheme = uri.scheme?.lowercase() ?: ""
                if (scheme != "http" && scheme != "https") {
                    invoke.reject(AccountSessionLanguage.text("仅允许打开 http/https 外部链接", "Only http/https external URLs are allowed", "Hanya tautan luar http/https yang diizinkan"))
                    return@runOnUiThread
                }
                val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(intent)
                invoke.resolve(JSObject())
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("无法调用系统浏览器打开链接", "Failed to open URL in system browser", "Gagal membuka tautan di browser sistem"))
            }
        }
    }

    @Command
    fun openAuthTab(invoke: Invoke) {
        val args = invoke.parseArgs(OpenExternalUrlArgs::class.java)
        activity.runOnUiThread {
            try {
                val uri = Uri.parse(args.url)
                val scheme = uri.scheme?.lowercase() ?: ""
                if (scheme != "http" && scheme != "https") {
                    invoke.reject(AccountSessionLanguage.text("仅允许打开 http/https 授权链接", "Only http/https authorization URLs are allowed", "Hanya tautan otorisasi http/https yang diizinkan"))
                    return@runOnUiThread
                }
                val customTabPkg = runCatching {
                    CustomTabsClient.getPackageName(activity, null)
                }.getOrNull()
                val customTabsIntent = CustomTabsIntent.Builder()
                    .setShowTitle(true)
                    .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
                    .setInstantAppsEnabled(false)
                    .build()
                if (!customTabPkg.isNullOrBlank()) {
                    customTabsIntent.intent.`package` = customTabPkg
                }
                try {
                    customTabsIntent.launchUrl(activity, uri)
                } catch (_: Throwable) {
                    val fallback = Intent(Intent.ACTION_VIEW, uri).apply {
                        addCategory(Intent.CATEGORY_BROWSABLE)
                    }
                    activity.startActivity(fallback)
                }
                invoke.resolve(JSObject())
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("无法打开授权弹窗", "Unable to open auth tab", "Tidak bisa membuka tab otorisasi"))
            }
        }
    }

    @Command
    fun fetchText(invoke: Invoke) {
        val args = invoke.parseArgs(FetchTextArgs::class.java)
        thread(name = "maam-update-fetch") {
            var conn: HttpURLConnection? = null
            try {
                conn = openHttpConnection(args.url, args.userAgent, args.accept, 20_000)
                val status = conn.responseCode
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val body = if (stream != null) {
                    stream.use { input ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        var totalRead = 0
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            totalRead += n
                            if (totalRead > 2 * 1024 * 1024) {
                                throw IllegalStateException(AccountSessionLanguage.text("响应内容过大", "Response body too large", "Isi respons terlalu besar"))
                            }
                            out.write(buf, 0, n)
                        }
                        out.toString(Charsets.UTF_8.name())
                    }
                } else {
                    ""
                }
                val ret = JSObject().apply {
                    put("status", status)
                    put("body", body)
                }
                invoke.resolve(ret)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("网络请求失败", "Network request failed", "Permintaan jaringan gagal"))
            } finally {
                conn?.disconnect()
            }
        }
    }

    @Command
    fun httpRequest(invoke: Invoke) {
        val args = invoke.parseArgs(HttpRequestArgs::class.java)
        thread(name = "maam-relay-http") {
            var conn: HttpURLConnection? = null
            try {
                val method = args.method.uppercase()
                if (method !in setOf("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")) {
                    throw IllegalArgumentException(AccountSessionLanguage.text("不支持的 HTTP 方法", "Unsupported HTTP method", "Metode HTTP tidak didukung"))
                }
                val parsed = URL(args.url)
                val allowLocalHttp =
                    parsed.protocol.equals("http", ignoreCase = true) && isPrivateOrLocalHost(parsed.host ?: "")
                if (!parsed.protocol.equals("https", ignoreCase = true) && !allowLocalHttp) {
                    throw IllegalArgumentException(AccountSessionLanguage.text("仅允许 HTTPS 或局域网内网 WebDAV 地址", "Only HTTPS or private LAN HTTP URLs are allowed", "Hanya alamat HTTPS atau HTTP jaringan lokal yang diizinkan"))
                }
                conn = (parsed.openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    requestMethod = method
                    useCaches = false
                    args.headers?.forEach { (k, v) ->
                        setRequestProperty(k, v)
                    }
                    if (args.body != null && (method == "POST" || method == "PUT" || method == "PATCH")) {
                        doOutput = true
                        val bytes = args.body!!.toByteArray(Charsets.UTF_8)
                        setFixedLengthStreamingMode(bytes.size)
                        outputStream.use { it.write(bytes) }
                    }
                }
                val status = conn.responseCode
                val stream = if (status in 200..299) conn.inputStream else conn.errorStream
                val body = if (stream != null) {
                    stream.use { input ->
                        val out = ByteArrayOutputStream()
                        val buf = ByteArray(8192)
                        var totalRead = 0
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            totalRead += n
                            if (totalRead > 24 * 1024 * 1024) {
                                throw IllegalStateException(AccountSessionLanguage.text("响应内容过大", "Response body too large", "Isi respons terlalu besar"))
                            }
                            out.write(buf, 0, n)
                        }
                        out.toString(Charsets.UTF_8.name())
                    }
                } else {
                    ""
                }
                val ret = JSObject().apply {
                    put("status", status)
                    put("body", body)
                }
                invoke.resolve(ret)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("网络请求失败", "Network request failed", "Permintaan jaringan gagal"))
            } finally {
                conn?.disconnect()
            }
        }
    }

    private fun isPrivateOrLocalHost(host: String): Boolean {
        val lower = host.trim().lowercase()
        if (lower == "localhost" || lower.endsWith(".local") || lower == "127.0.0.1" || lower == "::1" || lower == "[::1]") {
            return true
        }
        val parts = lower.split(".").mapNotNull { it.toIntOrNull() }
        if (parts.size != 4 || parts.any { it !in 0..255 }) {
            return false
        }
        if (parts[0] == 10 || parts[0] == 127) return true
        if (parts[0] == 192 && parts[1] == 168) return true
        if (parts[0] == 172 && parts[1] in 16..31) return true
        if (parts[0] == 169 && parts[1] == 254) return true
        return false
    }

    private fun launchApkInstall(invoke: Invoke, targetFile: File) {
        activity.runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
                    val permIntent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"),
                    ).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    activity.startActivity(permIntent)
                    val msg = AccountSessionLanguage.text("请先开启“允许安装未知来源应用”，开启后返回再次点击安装", "Enable \"Install unknown apps\" in settings, then return and tap Install again.", "Nyalakan \"Instal aplikasi tidak dikenal\" di setelan, lalu kembali dan ketuk Pasang lagi.")
                    AccountSessionCoordinator.emitUpdateProgress(
                        stage = "needs_permission",
                        downloaded = targetFile.length(),
                        total = targetFile.length(),
                        percent = 100,
                        message = msg,
                    )
                    val ret = JSObject().apply {
                        put("status", "needs_permission")
                        put("message", msg)
                    }
                    invoke.resolve(ret)
                    return@runOnUiThread
                }

                val apkUri = FileProvider.getUriForFile(
                    activity,
                    "${activity.packageName}.fileprovider",
                    targetFile,
                )
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.startActivity(installIntent)
                val msg = AccountSessionLanguage.text("已调起系统安装器，请按提示完成覆盖更新", "System installer opened. Follow prompts to update.", "Pemasang sistem terbuka. Ikuti petunjuknya untuk memperbarui.")
                AccountSessionCoordinator.emitUpdateProgress(
                    stage = "ready",
                    downloaded = targetFile.length(),
                    total = targetFile.length(),
                    percent = 100,
                    message = msg,
                )
                val ret = JSObject().apply {
                    put("status", "installer_launched")
                    put("message", msg)
                }
                invoke.resolve(ret)
            } catch (t: Throwable) {
                val err = t.message ?: AccountSessionLanguage.text("调起系统安装器失败", "Failed to open system installer", "Gagal membuka pemasang sistem")
                AccountSessionCoordinator.emitUpdateProgress("error", 0L, null, null, err)
                invoke.reject(err)
            }
        }
    }

    /** Sinaps Hub: pasang APK yang sudah diunduh (downloadOnly) dan lolos cek tanda tangan di Rust. */
    @Command
    fun installDownloadedApk(invoke: Invoke) {
        val args = invoke.parseArgs(InstallDownloadedApkArgs::class.java)
        val updatesDir = File(activity.cacheDir, "updates").canonicalFile
        val target = runCatching { File(args.path).canonicalFile }.getOrNull()
        if (target == null || target.parentFile != updatesDir || !target.isFile || !target.name.endsWith(".apk", ignoreCase = true)) {
            invoke.reject(AccountSessionLanguage.text("安装包路径无效", "Invalid installer path", "Lokasi file pemasang tidak valid"))
            return
        }
        launchApkInstall(invoke, target)
    }

    @Command
    fun downloadAndInstallApk(invoke: Invoke) {
        val args = invoke.parseArgs(DownloadApkArgs::class.java)
        thread(name = "maam-update-apk") {
            var conn: HttpURLConnection? = null
            val rawName = args.filename.substringAfterLast('/').substringAfterLast('\\').trim()
            val safeName = rawName
                .replace(Regex("""[^A-Za-z0-9._-]"""), "_")
                .trimStart('.')
                .ifEmpty { "update.apk" }
                .let { if (it.endsWith(".apk", ignoreCase = true)) it else "$it.apk" }
            val updatesDir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val targetFile = File(updatesDir, safeName)
            val partFile = File(updatesDir, "$safeName.part")
            val expectedSha = args.sha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }

            try {
                val canReuse = targetFile.exists() && targetFile.length() > 0L && (
                    (expectedSha != null && computeSha256Hex(targetFile) == expectedSha) ||
                        (expectedSha == null && lastDownloadedUrl == args.url && lastDownloadedPath == targetFile.absolutePath)
                )

                if (!canReuse) {
                    AccountSessionCoordinator.emitUpdateProgress(
                        stage = "downloading",
                        downloaded = 0L,
                        total = null,
                        percent = 0,
                        message = AccountSessionLanguage.text("正在连接下载服务器...", "Connecting to download server…", "Menghubungkan ke server unduhan…"),
                    )
                    conn = openHttpConnection(args.url, args.userAgent, null, 60_000)
                    val status = conn.responseCode
                    if (status !in 200..299) {
                        throw IllegalStateException(AccountSessionLanguage.text("下载更新包失败（HTTP $status）", "Failed to download update (HTTP $status)", "Gagal mengunduh pembaruan (HTTP $status)"))
                    }
                    val totalBytes = conn.contentLengthLong.takeIf { it > 0L }
                    val digest = MessageDigest.getInstance("SHA-256")
                    var downloaded = 0L
                    var lastEmitTime = 0L
                    var lastEmitPercent = -1

                    if (partFile.exists()) {
                        partFile.delete()
                    }
                    conn.inputStream.use { input ->
                        FileOutputStream(partFile).use { output ->
                            val buf = ByteArray(16 * 1024)
                            while (true) {
                                val n = input.read(buf)
                                if (n <= 0) break
                                output.write(buf, 0, n)
                                digest.update(buf, 0, n)
                                downloaded += n
                                val pct = totalBytes?.let { ((downloaded * 100L) / it).toInt().coerceIn(0, 100) }
                                val now = System.currentTimeMillis()
                                if (now - lastEmitTime >= 150L || (pct != null && pct != lastEmitPercent)) {
                                    lastEmitTime = now
                                    if (pct != null) lastEmitPercent = pct
                                    AccountSessionCoordinator.emitUpdateProgress(
                                        stage = "downloading",
                                        downloaded = downloaded,
                                        total = totalBytes,
                                        percent = pct,
                                        message = AccountSessionLanguage.text("正在下载安装包...", "Downloading installer…", "Mengunduh file pemasang…"),
                                    )
                                }
                            }
                            output.fd.sync()
                        }
                    }

                    AccountSessionCoordinator.emitUpdateProgress(
                        stage = "verifying",
                        downloaded = downloaded,
                        total = totalBytes,
                        percent = 100,
                        message = AccountSessionLanguage.text("正在校验安装包完整性...", "Verifying installer integrity…", "Memeriksa keutuhan file pemasang…"),
                    )
                    val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                    if (expectedSha != null && actualSha != expectedSha) {
                        partFile.delete()
                        throw IllegalStateException(AccountSessionLanguage.text("安装包 SHA-256 校验失败，请重试", "Installer SHA-256 verification failed. Please retry.", "Cek SHA-256 file pemasang gagal. Coba lagi."))
                    }

                    if (targetFile.exists()) {
                        targetFile.delete()
                    }
                    if (!partFile.renameTo(targetFile)) {
                        FileInputStream(partFile).use { input ->
                            FileOutputStream(targetFile).use { output ->
                                input.copyTo(output)
                                output.fd.sync()
                            }
                        }
                        partFile.delete()
                    }

                    updatesDir.listFiles()?.forEach { f ->
                        if (f.name != targetFile.name) {
                            f.delete()
                        }
                    }
                    lastDownloadedUrl = args.url
                    lastDownloadedPath = targetFile.absolutePath
                }

                if (args.downloadOnly) {
                    val ret = JSObject().apply {
                        put("status", "downloaded")
                        put("message", AccountSessionLanguage.text("安装包已下载，正在校验签名...", "Installer downloaded, checking signature…", "File pemasang terunduh, memeriksa tanda tangan…"))
                        put("path", targetFile.absolutePath)
                    }
                    invoke.resolve(ret)
                    return@thread
                }
                launchApkInstall(invoke, targetFile)
            } catch (t: Throwable) {
                if (partFile.exists()) {
                    partFile.delete()
                }
                val err = t.message ?: AccountSessionLanguage.text("下载更新包失败", "Failed to download update", "Gagal mengunduh pembaruan")
                AccountSessionCoordinator.emitUpdateProgress("error", 0L, null, null, err)
                invoke.reject(err)
            } finally {
                conn?.disconnect()
            }
        }
    }

    private fun openHttpConnection(
        rawUrl: String,
        userAgent: String,
        accept: String?,
        readTimeoutMs: Int,
    ): HttpURLConnection {
        var currentUrl = URL(rawUrl)
        if (!currentUrl.protocol.equals("https", ignoreCase = true)) {
            throw IllegalArgumentException(AccountSessionLanguage.text("仅允许 HTTPS 更新地址", "Only HTTPS update URLs are allowed", "Hanya alamat pembaruan HTTPS yang diizinkan"))
        }
        for (hop in 0 until 10) {
            val conn = (currentUrl.openConnection() as HttpURLConnection).apply {
                connectTimeout = 15_000
                readTimeout = readTimeoutMs
                instanceFollowRedirects = false
                if (userAgent.isNotEmpty()) {
                    setRequestProperty("User-Agent", userAgent)
                }
                if (!accept.isNullOrEmpty()) {
                    setRequestProperty("Accept", accept)
                }
            }
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_MOVED_PERM ||
                code == HttpURLConnection.HTTP_MOVED_TEMP ||
                code == HttpURLConnection.HTTP_SEE_OTHER ||
                code == 307 ||
                code == 308
            ) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrEmpty()) {
                    throw IllegalStateException(AccountSessionLanguage.text("重定向缺少 Location 头", "Redirect missing Location header", "Pengalihan tanpa header Location"))
                }
                val nextUrl = URL(currentUrl, location)
                if (!nextUrl.protocol.equals("https", ignoreCase = true)) {
                    throw IllegalStateException(AccountSessionLanguage.text("重定向到非 HTTPS 地址已被拒绝", "Redirect to non-HTTPS URL rejected", "Pengalihan ke alamat non-HTTPS ditolak"))
                }
                currentUrl = nextUrl
                continue
            }
            return conn
        }
        throw IllegalStateException(AccountSessionLanguage.text("网络重定向次数过多", "Too many network redirects", "Terlalu banyak pengalihan jaringan"))
    }

    @Command
    fun saveDownload(invoke: Invoke) {
        val args = invoke.parseArgs(SaveDownloadArgs::class.java)
        val context = activity.applicationContext
        thread {
            try {
                val mediaCache = File(context.applicationInfo.dataDir, "media_cache").canonicalFile
                val staging = File(context.cacheDir, "download_staging").canonicalFile
                val source = File(args.source).canonicalFile
                require((source.parentFile == mediaCache || source.parentFile == staging) && source.isFile) {
                    AccountSessionLanguage.text("缓存文件不存在", "Cached file not found", "File cache tidak ditemukan")
                }
                val saved = AndroidDownloads.save(context, args.filename, args.mimeType) { out ->
                    source.inputStream().use { input -> input.copyTo(out) }
                }
                val location = if (saved.publicDownloads) {
                    "Download/${saved.filename}"
                } else {
                    saved.directory?.resolve(saved.filename)?.absolutePath ?: saved.filename
                }
                invoke.resolve(JSObject().apply { put("location", location) })
            } catch (error: Exception) {
                invoke.reject(error.message ?: AccountSessionLanguage.text("保存文件失败", "Could not save file", "Gagal menyimpan file"))
            }
        }
    }

    @Command
    fun scanQrCode(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                QrScannerBridge.setCallback { content, cancelled, error ->
                    if (error != null) {
                        invoke.reject(error)
                    } else {
                        val ret = JSObject().apply {
                            put("content", content ?: "")
                            put("cancelled", cancelled)
                        }
                        invoke.resolve(ret)
                    }
                }
                val intent = Intent(activity, QrScannerActivity::class.java)
                activity.startActivity(intent)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: AccountSessionLanguage.text("无法打开扫码界面", "Could not open the QR scanner", "Gagal membuka pemindai QR"))
            }
        }
    }

    @Command
    fun voiceNote(invoke: Invoke) {
        val lang = try { invoke.getArgs().getString("lang") } catch (_: Throwable) { null } ?: "id-ID"
        activity.runOnUiThread {
            try {
                VoiceNoteBridge.setCallback { text, cancelled, error ->
                    if (error != null) invoke.reject(error)
                    else invoke.resolve(JSObject().apply { put("text", text ?: ""); put("cancelled", cancelled) })
                }
                val intent = Intent(activity, VoiceNoteActivity::class.java).putExtra("lang", lang)
                activity.startActivity(intent)
            } catch (t: Throwable) {
                invoke.reject(t.message ?: "VN gagal di perangkat ini, ketik saja.")
            }
        }
    }

    private fun computeSha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        FileInputStream(file).use { input ->
            val buf = ByteArray(16 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }
}
