package id.amaan.sinapshub

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.IBinder
import android.provider.Settings
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import kotlin.math.abs

/**
 * Sinaps Hub: gelembung mengambang (overlay) di atas app lain.
 * Ketuk = buka Sinaps Hub. Geser = pindah posisi. Tekan lama = tutup gelembung.
 * Angka di gelembung = jumlah yang menunggu (persetujuan + balasan), dikirim dari Hub.
 */
class SinapsBubbleService : Service() {
    companion object {
        private const val CHANNEL_ID = "sinaps_bubble"
        private const val NOTIFICATION_ID = 7341
        const val EXTRA_BADGE = "badge"

        @Volatile
        var running: Boolean = false
            private set

        fun canDraw(context: Context): Boolean =
            Build.VERSION.SDK_INT < 23 || Settings.canDrawOverlays(context)

        fun start(context: Context, badge: Int) {
            val intent = Intent(context, SinapsBubbleService::class.java).putExtra(EXTRA_BADGE, badge)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SinapsBubbleService::class.java))
        }
    }

    private var windowManager: WindowManager? = null
    private var bubble: TextView? = null
    private var params: WindowManager.LayoutParams? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        startAsForeground()
        if (!canDraw(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (bubble == null && !runCatching { addBubble() }.isSuccess) {
            // Izin overlay dicabut di tengah jalan / token jendela ditolak: berhenti tanpa crash.
            stopSelf()
            return START_NOT_STICKY
        }
        val badge = intent?.getIntExtra(EXTRA_BADGE, -1) ?: -1
        if (badge >= 0) setBadge(badge)
        running = true
        // Tidak dihidupkan ulang otomatis oleh sistem: gelembung hanya muncul saat pengguna menyalakannya.
        return START_NOT_STICKY
    }

    private fun startAsForeground() {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    AccountSessionLanguage.text("悬浮球", "Floating bubble", "Gelembung mengambang"),
                    NotificationManager.IMPORTANCE_MIN,
                ),
            )
        }
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val pi = launch?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        val notification = builder
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle("Sinaps Hub")
            .setContentText(AccountSessionLanguage.text("悬浮球已开启", "Floating bubble is on", "Gelembung mengambang aktif"))
            .setOngoing(true)
            .apply { if (pi != null) setContentIntent(pi) }
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    @SuppressLint("ClickableViewAccessibility")
    private fun addBubble() {
        val wm = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        windowManager = wm
        val size = dp(52)
        val view = TextView(this).apply {
            text = "S"
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.parseColor("#2B5CE6"))
                setStroke(dp(2), Color.parseColor("#9DB8FF"))
            }
            contentDescription = AccountSessionLanguage.text("打开 Sinaps Hub", "Open Sinaps Hub", "Buka Sinaps Hub")
            elevation = dp(6).toFloat()
        }
        val type = if (Build.VERSION.SDK_INT >= 26) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            @Suppress("DEPRECATION")
            WindowManager.LayoutParams.TYPE_PHONE
        }
        val lp = WindowManager.LayoutParams(
            size,
            size,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = resources.displayMetrics.widthPixels - size - dp(8)
            y = resources.displayMetrics.heightPixels / 3
        }
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        var moved = false
        var downAt = 0L
        view.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.rawX; downY = ev.rawY; startX = lp.x; startY = lp.y; moved = false
                    downAt = ev.eventTime
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = ev.rawX - downX
                    val dy = ev.rawY - downY
                    if (abs(dx) > dp(6) || abs(dy) > dp(6)) moved = true
                    if (moved) {
                        lp.x = (startX + dx).toInt()
                        lp.y = (startY + dy).toInt()
                        runCatching { wm.updateViewLayout(v, lp) }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (!moved) {
                        if (ev.eventTime - downAt > 700) stopSelf() else openApp()
                    }
                    true
                }
                else -> false
            }
        }
        wm.addView(view, lp)
        bubble = view
        params = lp
    }

    private fun setBadge(count: Int) {
        bubble?.text = if (count <= 0) "S" else if (count > 99) "99+" else count.toString()
    }

    private fun openApp() {
        val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
        startActivity(launch)
    }

    override fun onDestroy() {
        running = false
        bubble?.let { v -> runCatching { windowManager?.removeView(v) } }
        bubble = null
        super.onDestroy()
    }
}
