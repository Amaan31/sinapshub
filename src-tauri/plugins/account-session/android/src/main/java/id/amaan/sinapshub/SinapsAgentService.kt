package id.amaan.sinapshub

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

/**
 * Sinaps Hub: layanan latar depan selama agen (API dengan mesin / CLI di mesin) bekerja, supaya Android
 * tidak langsung membekukan app saat layar dimatikan atau pindah app. Dimulai/dihentikan dari Rust
 * (`sinaps_agent::AgentForeground`). Tombol "Hentikan" mengirim event `agentStopRequested` ke Rust
 * (tombol darurat + batalkan perintah mesin).
 *
 * Batasannya: kalau sistem tetap mematikan proses app (memori habis, penghemat baterai vendor), tugas
 * berhenti dan kunci mesin lepas sendiri setelah batas waktunya (bawaan 10 menit).
 */
class SinapsAgentService : Service() {
    companion object {
        private const val CHANNEL_ID = "sinaps_agent"
        private const val NOTIFICATION_ID = 7342
        private const val ACTION_STOP = "id.amaan.sinapshub.AGENT_STOP"
        const val EXTRA_TEXT = "text"

        @Volatile
        var running: Boolean = false
            private set

        fun start(context: Context, text: String) {
            val intent = Intent(context, SinapsAgentService::class.java).putExtra(EXTRA_TEXT, text)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(intent) else context.startService(intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, SinapsAgentService::class.java))
        }
    }

    private var stopping = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopping = true
            AccountSessionCoordinator.emitAgentStopRequested()
            showNotification(AccountSessionLanguage.text("正在停止…", "Stopping…", "Menghentikan…"))
            return START_NOT_STICKY
        }
        stopping = false
        val text = intent?.getStringExtra(EXTRA_TEXT)?.takeIf { it.isNotBlank() }
            ?: AccountSessionLanguage.text("代理正在工作", "Agent is working", "Agen sedang bekerja")
        if (!showNotification(text)) {
            stopSelf()
            return START_NOT_STICKY
        }
        running = true
        // Tidak dihidupkan ulang otomatis: setelah proses mati, loop agen di Rust sudah tidak ada.
        return START_NOT_STICKY
    }

    private fun showNotification(text: String): Boolean {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    AccountSessionLanguage.text("代理任务", "Agent tasks", "Tugas agen"),
                    NotificationManager.IMPORTANCE_LOW,
                ),
            )
        }
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val openPi = launch?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        }
        val stopPi = PendingIntent.getService(
            this,
            1,
            Intent(this, SinapsAgentService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL_ID) else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }
        builder
            .setSmallIcon(applicationInfo.icon)
            .setContentTitle("Sinaps Hub")
            .setContentText(text)
            .setStyle(
                Notification.BigTextStyle().bigText(
                    text + "\n" + AccountSessionLanguage.text(
                        "若系统结束本应用，任务会停止，机器锁在超时后自动释放。",
                        "If Android closes the app, the task stops and the machine lock is released after its timeout.",
                        "Kalau Android menutup app, tugas berhenti dan kunci mesin lepas sendiri setelah batas waktunya.",
                    ),
                ),
            )
            .setOngoing(true)
            .apply { if (openPi != null) setContentIntent(openPi) }
        if (!stopping) {
            builder.addAction(
                Notification.Action.Builder(
                    null as android.graphics.drawable.Icon?,
                    AccountSessionLanguage.text("停止", "Stop", "Hentikan"),
                    stopPi,
                ).build(),
            )
        }
        val notification = builder.build()
        return runCatching {
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        }.isSuccess
    }

    /** Android 15+: jatah 6 jam/24 jam tipe dataSync habis. Wajib berhenti dalam beberapa detik. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        AccountSessionCoordinator.emitAgentStopRequested()
        stopSelf()
    }

    override fun onDestroy() {
        running = false
        super.onDestroy()
    }
}
