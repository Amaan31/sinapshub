package id.amaan.sinapshub

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build

/**
 * Sinaps Hub Gelombang H: Termux di HP ini.
 *
 * Mengikuti wiki resmi Termux "RUN_COMMAND Intent" (github.com/termux/termux-app/wiki/RUN_COMMAND-Intent,
 * dibaca 11 Des 2026):
 * - app pengirim meminta izin `com.termux.permission.RUN_COMMAND` (manifest) dan pengguna mengizinkannya
 *   (Info aplikasi > Izin > Izin tambahan, atau dialog izin runtime);
 * - di Termux `allow-external-apps=true` harus ada di `~/.termux/termux.properties`;
 * - target SDK >= 30 butuh `<queries><package android:name="com.termux"/></queries>`;
 * - intent eksplisit ke `com.termux/com.termux.app.RunCommandService`, action `com.termux.RUN_COMMAND`,
 *   extra `com.termux.RUN_COMMAND_PATH` boleh berawalan `$PREFIX/`.
 * Hasil perintah tidak diminta (tanpa PendingIntent); app memeriksa sshd lewat "Uji SSH" biasa.
 * Hanya satu perintah tetap yang dikirim: `$PREFIX/bin/sshd` (latar belakang). Tidak ada perintah bebas.
 */
internal object SinapsTermux {
    const val PACKAGE = "com.termux"
    const val PERMISSION = "com.termux.permission.RUN_COMMAND"
    private const val SERVICE = "com.termux.app.RunCommandService"
    private const val ACTION = "com.termux.RUN_COMMAND"
    private const val REQUEST_CODE = 0x5E7A

    fun installed(ctx: Context): Boolean = try {
        if (Build.VERSION.SDK_INT >= 33) {
            ctx.packageManager.getPackageInfo(PACKAGE, PackageManager.PackageInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            ctx.packageManager.getPackageInfo(PACKAGE, 0)
        }
        true
    } catch (_: Exception) {
        false
    }

    fun permissionGranted(ctx: Context): Boolean =
        ctx.checkSelfPermission(PERMISSION) == PackageManager.PERMISSION_GRANTED

    /** Dialog izin runtime (izin Termux berjenis "dangerous"). Hasil dibaca ulang lewat status. */
    fun requestPermission(activity: Activity) {
        activity.requestPermissions(arrayOf(PERMISSION), REQUEST_CODE)
    }

    /** Kirim RUN_COMMAND `$PREFIX/bin/sshd` (latar). Mengembalikan null bila terkirim, atau pesan galat. */
    fun startSshd(ctx: Context): String? {
        if (!installed(ctx)) return AccountSessionLanguage.text("未安装 Termux", "Termux is not installed", "Termux belum terpasang")
        if (!permissionGranted(ctx)) {
            return AccountSessionLanguage.text("尚未允许运行 Termux 命令", "Permission to run Termux commands is not granted yet", "Izin menjalankan perintah Termux belum diberikan")
        }
        val intent = Intent().apply {
            setClassName(PACKAGE, SERVICE)
            action = ACTION
            putExtra("com.termux.RUN_COMMAND_PATH", "\$PREFIX/bin/sshd")
            // Hanya kunci extra yang tertulis literal di contoh wiki; folder kerja = home Termux (bawaan).
            putExtra("com.termux.RUN_COMMAND_BACKGROUND", true)
        }
        return try {
            ctx.startService(intent)
            null
        } catch (e: IllegalStateException) {
            // Android 8+: layanan app lain yang sedang di latar belakang bisa menolak startService.
            if (Build.VERSION.SDK_INT >= 26) {
                try {
                    ctx.startForegroundService(intent)
                    null
                } catch (e2: Exception) {
                    e2.message ?: e2.javaClass.simpleName
                }
            } else {
                e.message ?: e.javaClass.simpleName
            }
        } catch (e: SecurityException) {
            AccountSessionLanguage.text(
                "Termux 拒绝了命令（检查权限与 allow-external-apps）",
                "Termux refused the command (check the permission and allow-external-apps)",
                "Termux menolak perintah (cek izin dan allow-external-apps)"
            ) + ": " + (e.message ?: "")
        } catch (e: Exception) {
            e.message ?: e.javaClass.simpleName
        }
    }
}
