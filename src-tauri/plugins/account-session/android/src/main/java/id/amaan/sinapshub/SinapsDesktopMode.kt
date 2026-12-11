package id.amaan.sinapshub

import android.content.Context
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.UserAgentMetadata
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.WeakHashMap

/**
 * Sinaps Hub: "Mode desktop" per akun dan per situs.
 *
 * Urutan keputusan: pilihan akun (bila ada) -> bawaan situs/platform -> mati.
 * Saat aktif: User-Agent Chrome desktop, Client Hints mobile=false, viewport lebar
 * (1280 px) yang otomatis diperkecil pas layar, dan zoom cubit diizinkan.
 */
internal object SinapsDesktopMode {
    private const val PREFS = "sinaps_desktop_mode"
    const val VIEWPORT_WIDTH = 1280

    private val scriptHandlers = WeakHashMap<WebView, ScriptHandler>()
    private val appliedState = WeakHashMap<WebView, Boolean>()

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun accountKey(providerId: String, uuid: String) = "acc:$providerId:$uuid"
    private fun siteKey(providerId: String) = "site:$providerId"

    /** null = ikut bawaan situs. */
    fun accountOverride(context: Context, providerId: String, uuid: String): Boolean? {
        val p = prefs(context)
        val k = accountKey(providerId, uuid)
        return if (p.contains(k)) p.getBoolean(k, false) else null
    }

    fun siteDefault(context: Context, providerId: String): Boolean =
        prefs(context).getBoolean(siteKey(providerId), false)

    fun isEnabled(context: Context, providerId: String, uuid: String): Boolean =
        accountOverride(context, providerId, uuid) ?: siteDefault(context, providerId)

    fun setAccount(context: Context, providerId: String, uuid: String, value: Boolean?) {
        val e = prefs(context).edit()
        if (value == null) e.remove(accountKey(providerId, uuid)) else e.putBoolean(accountKey(providerId, uuid), value)
        e.apply()
    }

    fun setSite(context: Context, providerId: String, value: Boolean) {
        prefs(context).edit().putBoolean(siteKey(providerId), value).apply()
    }

    /** Semua pilihan tersimpan, untuk ditampilkan di Hub. */
    fun snapshot(context: Context): Map<String, Boolean> =
        prefs(context).all.mapNotNull { (k, v) -> (v as? Boolean)?.let { k to it } }.toMap()

    // Sinaps Hub: URL video avatar Muse yang bergerak, per akun (prefs terpisah, nilai String).
    private const val AVATAR_PREFS = "sinaps_avatar_video"

    fun setAvatarVideo(context: Context, providerId: String, uuid: String, url: String) {
        val p = context.applicationContext.getSharedPreferences(AVATAR_PREFS, Context.MODE_PRIVATE)
        val key = accountKey(providerId, uuid)
        if (p.getString(key, null) != url) p.edit().putString(key, url).apply()
    }

    fun avatarVideos(context: Context): Map<String, String> =
        context.applicationContext.getSharedPreferences(AVATAR_PREFS, Context.MODE_PRIVATE)
            .all.mapNotNull { (k, v) -> (v as? String)?.let { k to it } }.toMap()

    fun desktopUserAgent(mobileUa: String): String {
        val chrome = Regex("""Chrome/([\d.]+)""").find(mobileUa)?.groupValues?.get(1) ?: "131.0.0.0"
        val major = chrome.substringBefore('.')
        return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
            "Chrome/$major.0.0.0 Safari/537.36"
    }

    // Situs biasanya punya <meta name="viewport" content="width=device-width"> sendiri yang
    // diproses SETELAH skrip awal dokumen; Blink memakai meta viewport terakhir, jadi semua
    // meta viewport (termasuk yang ditambahkan SPA belakangan) dipaksa ke lebar desktop.
    private val viewportScript = """
        (function(){
          if (window.__sinapsDesktop) return; window.__sinapsDesktop = 1;
          var want = 'width=$VIEWPORT_WIDTH';
          var busy = false;
          function fix(){
            if (busy) return; busy = true;
            try {
              var list = document.querySelectorAll('meta[name="viewport"]');
              if (!list.length) {
                var host = document.head || document.documentElement;
                if (host) {
                  var m = document.createElement('meta'); m.name = 'viewport'; m.setAttribute('content', want); host.appendChild(m);
                }
              }
              for (var i = 0; i < list.length; i++) {
                if (list[i].getAttribute('content') !== want) list[i].setAttribute('content', want);
              }
            } catch (e) {}
            busy = false;
          }
          fix();
          try {
            new MutationObserver(function(){ fix(); }).observe(document.documentElement || document, {
              childList: true, subtree: true, attributes: true, attributeFilter: ['content']
            });
          } catch (e) {}
          document.addEventListener('DOMContentLoaded', fix);
          window.addEventListener('load', function(){ fix(); setTimeout(fix, 800); });
        })();
    """.trimIndent()

    /**
     * Muat ulang dengan navigasi baru. WebView.reload() bisa memakai ulang permintaan lama
     * (User-Agent lama), jadi pakai loadUrl(url) agar UA & Client Hints baru benar-benar terkirim.
     */
    fun reloadWithNewAgent(wv: WebView, fallbackUrl: String?) {
        val url = wv.url?.takeIf { it.isNotBlank() && it != "about:blank" } ?: fallbackUrl
        if (url.isNullOrBlank()) wv.reload() else wv.loadUrl(url)
    }

    /**
     * Pasang/lepas mode desktop di [wv]. Mengembalikan true bila status berubah
     * (pemanggil sebaiknya memuat ulang halaman).
     */
    fun apply(context: Context, wv: WebView, enabled: Boolean, sanitizedMobileUa: (String) -> String): Boolean {
        val previous = appliedState[wv]
        if (previous == enabled) return false
        val settings = wv.settings
        val defaultUa = sanitizedMobileUa(WebSettings.getDefaultUserAgent(context))
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        if (enabled) {
            settings.userAgentString = desktopUserAgent(defaultUa)
            settings.setSupportZoom(true)
            settings.builtInZoomControls = true
            settings.displayZoomControls = false
        } else {
            settings.userAgentString = defaultUa
            settings.builtInZoomControls = false
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.USER_AGENT_METADATA)) {
            runCatching {
                val current = WebSettingsCompat.getUserAgentMetadata(settings)
                val builder = UserAgentMetadata.Builder(current).setMobile(!enabled)
                if (enabled) {
                    builder.setPlatform("Windows").setPlatformVersion("10.0.0").setModel("").setArchitecture("x86").setBitness(64)
                } else {
                    builder.setPlatform("Android")
                }
                WebSettingsCompat.setUserAgentMetadata(settings, builder.build())
            }
        }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            scriptHandlers.remove(wv)?.let { runCatching { it.remove() } }
            if (enabled) {
                runCatching {
                    scriptHandlers[wv] = WebViewCompat.addDocumentStartJavaScript(wv, viewportScript, setOf("*"))
                }
            }
        }
        appliedState[wv] = enabled
        return previous != null
    }

    /** Cadangan untuk WebView tanpa DOCUMENT_START_SCRIPT: jalankan setelah halaman selesai dimuat. */
    fun onPageFinished(wv: WebView) {
        if (appliedState[wv] == true && !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            wv.evaluateJavascript(viewportScript, null)
        }
    }

    fun forget(wv: WebView) {
        scriptHandlers.remove(wv)
        appliedState.remove(wv)
    }
}
