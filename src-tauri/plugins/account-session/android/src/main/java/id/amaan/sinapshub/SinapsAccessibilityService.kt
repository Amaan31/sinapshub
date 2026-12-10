package id.amaan.sinapshub

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Sinaps Hub: "Ambil alih HP" lewat layanan aksesibilitas.
 *
 * Layanan ini TIDAK bertindak sendiri. Ia hanya menjalankan satu aksi yang dikirim app
 * (lewat AccountSessionPlugin.phoneAction) setelah pengguna menyetujui kartu persetujuan
 * di Hub. Tidak ada aksi yang berjalan dari event aksesibilitas.
 */
class SinapsAccessibilityService : AccessibilityService() {
    companion object {
        @Volatile
        var instance: SinapsAccessibilityService? = null
            private set

        private const val MAX_SCREEN_TEXT = 6000
        private const val MAX_TYPE_TEXT = 4000
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        // Sengaja kosong: Android mewajibkan minimal satu jenis event di konfigurasi, tapi event
        // diabaikan; isi layar hanya dibaca saat aksi "read" yang sudah disetujui.
    }

    override fun onInterrupt() {}

    override fun onUnbind(intent: android.content.Intent?): Boolean {
        if (instance === this) instance = null
        return super.onUnbind(intent)
    }

    override fun onDestroy() {
        if (instance === this) instance = null
        super.onDestroy()
    }

    /** Jalankan satu aksi. Mengembalikan pesan hasil (untuk ditampilkan di Hub). */
    fun perform(action: String, x: Float, y: Float, text: String?, callback: (Boolean, String) -> Unit) {
        when (action) {
            "back" -> callback(performGlobalAction(GLOBAL_ACTION_BACK), "back")
            "home" -> callback(performGlobalAction(GLOBAL_ACTION_HOME), "home")
            "recents" -> callback(performGlobalAction(GLOBAL_ACTION_RECENTS), "recents")
            "notifications" -> callback(performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS), "notifications")
            "tap" -> tap(x, y, callback)
            "type" -> {
                val value = (text ?: "").take(MAX_TYPE_TEXT)
                callback(typeIntoFocused(value), "type")
            }
            "read" -> callback(true, readScreen())
            else -> callback(false, "unknown action")
        }
    }

    private fun tap(x: Float, y: Float, callback: (Boolean, String) -> Unit) {
        val metrics = resources.displayMetrics
        if (x < 0 || y < 0 || x >= metrics.widthPixels || y >= metrics.heightPixels) {
            callback(false, "tap outside the screen")
            return
        }
        val path = Path().apply { moveTo(x, y) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, 60L))
            .build()
        val ok = dispatchGesture(
            gesture,
            object : GestureResultCallback() {
                override fun onCompleted(gestureDescription: GestureDescription?) {
                    callback(true, "tap ${x.toInt()},${y.toInt()}")
                }

                override fun onCancelled(gestureDescription: GestureDescription?) {
                    callback(false, "tap cancelled")
                }
            },
            null,
        )
        if (!ok) callback(false, "tap rejected by the system")
    }

    private fun typeIntoFocused(value: String): Boolean {
        val root = rootInActiveWindow ?: return false
        val focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) ?: return false
        if (!focused.isEditable) return false
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
        }
        return focused.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
    }

    /** Teks yang terlihat di layar + posisi tengahnya, supaya agen bisa memilih titik ketuk. */
    private fun readScreen(): String {
        val root = rootInActiveWindow ?: return "(no active window)"
        val sb = StringBuilder()
        sb.append("package: ").append(root.packageName ?: "?").append('\n')
        val rect = Rect()
        fun walk(node: AccessibilityNodeInfo?, depth: Int) {
            if (node == null || depth > 40 || sb.length > MAX_SCREEN_TEXT) return
            if (node.isVisibleToUser) {
                // Kolom kata sandi tidak dibaca.
                val label = if (node.isPassword) null else (node.text ?: node.contentDescription)
                if (!label.isNullOrBlank()) {
                    node.getBoundsInScreen(rect)
                    sb.append("- \"").append(label.toString().replace('\n', ' ').take(120)).append("\" @")
                        .append(rect.centerX()).append(',').append(rect.centerY())
                    if (node.isClickable) sb.append(" [tap]")
                    if (node.isEditable) sb.append(" [input]")
                    sb.append('\n')
                }
            }
            for (i in 0 until node.childCount) walk(node.getChild(i), depth + 1)
        }
        try {
            walk(root, 0)
        } finally {
            if (Build.VERSION.SDK_INT < 33) {
                @Suppress("DEPRECATION")
                root.recycle()
            }
        }
        return sb.toString().take(MAX_SCREEN_TEXT)
    }
}
