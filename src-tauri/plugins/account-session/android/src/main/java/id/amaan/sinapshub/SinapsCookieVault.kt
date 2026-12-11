package id.amaan.sinapshub

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Sinaps Hub: brankas cookie per akun di Android.
 *
 * Isi (JSON dari Rust) dienkripsi AES-256-GCM dengan kunci di Android Keystore yang tidak bisa
 * diekspor; AAD = uuid akun, jadi berkas satu akun tidak bisa dibuka sebagai akun lain.
 * Format berkas: "SCV1" + 12 byte IV + ciphertext+tag. Ditulis lewat berkas sementara + rename.
 *
 * Tidak ada isi cookie yang masuk ke log. Database cookie WebView sendiri tetap dikelola
 * WebView sistem dan tidak dienkripsi oleh kelas ini.
 */
internal object SinapsCookieVault {
    private const val KEY_ALIAS = "sinaps_cookie_vault_v1"
    private const val DIR_NAME = "sinaps-cookie-vault"
    private const val EXT = ".bin"
    private val MAGIC = byteArrayOf('S'.code.toByte(), 'C'.code.toByte(), 'V'.code.toByte(), '1'.code.toByte())
    private const val IV_LEN = 12
    private const val TAG_BITS = 128
    private val lock = Any()

    class VaultUnavailable(message: String) : Exception(message)

    private fun validUuid(uuid: String): Boolean =
        uuid.isNotEmpty() && uuid.length <= 64 && uuid.all { (it.isLetterOrDigit() && it.code < 128) || it == '-' }

    private fun dir(context: Context): File = File(context.applicationContext.filesDir, DIR_NAME)

    private fun entryFile(context: Context, uuid: String): File = File(dir(context), uuid + EXT)

    private fun keyStore(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun existingKey(): SecretKey? = (keyStore().getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.secretKey

    private fun createKey(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    /** Kunci dibuat hanya bila belum ada; kunci yang ada tidak pernah diganti diam-diam. */
    private fun keyForWrite(): SecretKey = existingKey() ?: createKey()

    fun put(context: Context, uuid: String, payload: String) {
        if (!validUuid(uuid)) throw IllegalArgumentException("invalid account id")
        synchronized(lock) {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            try {
                cipher.init(Cipher.ENCRYPT_MODE, keyForWrite())
            } catch (e: KeyPermanentlyInvalidatedException) {
                throw VaultUnavailable("cookie vault key is no longer usable")
            }
            cipher.updateAAD(uuid.toByteArray(Charsets.UTF_8))
            val plain = payload.toByteArray(Charsets.UTF_8)
            val ct = try {
                cipher.doFinal(plain)
            } finally {
                plain.fill(0)
            }
            val iv = cipher.iv
            if (iv == null || iv.size != IV_LEN) throw VaultUnavailable("unexpected cipher iv")
            val d = dir(context)
            if (!d.isDirectory && !d.mkdirs()) throw VaultUnavailable("cookie vault dir unavailable")
            val tmp = File(d, ".$uuid.tmp")
            try {
                FileOutputStream(tmp).use { out ->
                    out.write(MAGIC)
                    out.write(iv)
                    out.write(ct)
                    out.flush()
                    out.fd.sync()
                }
                if (!tmp.renameTo(entryFile(context, uuid))) throw VaultUnavailable("cookie vault write failed")
            } finally {
                if (tmp.exists()) tmp.delete()
            }
        }
    }

    /** null = tidak ada cadangan. Berkas yang tak bisa dibuka dihapus dan dilaporkan. */
    fun get(context: Context, uuid: String): String? {
        if (!validUuid(uuid)) throw IllegalArgumentException("invalid account id")
        synchronized(lock) {
            val f = entryFile(context, uuid)
            if (!f.isFile) return null
            val raw = f.readBytes()
            val ok = raw.size >= MAGIC.size + IV_LEN + TAG_BITS / 8 &&
                raw.copyOfRange(0, MAGIC.size).contentEquals(MAGIC)
            val key = existingKey()
            if (!ok || key == null) {
                wipe(f)
                throw VaultUnavailable("cookie vault entry could not be decrypted and was removed")
            }
            return try {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(
                    Cipher.DECRYPT_MODE,
                    key,
                    GCMParameterSpec(TAG_BITS, raw, MAGIC.size, IV_LEN),
                )
                cipher.updateAAD(uuid.toByteArray(Charsets.UTF_8))
                val plain = cipher.doFinal(raw, MAGIC.size + IV_LEN, raw.size - MAGIC.size - IV_LEN)
                try {
                    String(plain, Charsets.UTF_8)
                } finally {
                    plain.fill(0)
                }
            } catch (e: KeyPermanentlyInvalidatedException) {
                wipe(f)
                throw VaultUnavailable("cookie vault entry could not be decrypted and was removed")
            } catch (e: AEADBadTagException) {
                wipe(f)
                throw VaultUnavailable("cookie vault entry could not be decrypted and was removed")
            }
        }
    }

    fun delete(context: Context, uuid: String) {
        if (!validUuid(uuid)) throw IllegalArgumentException("invalid account id")
        synchronized(lock) {
            val f = entryFile(context, uuid)
            if (f.exists() && !wipe(f)) throw VaultUnavailable("cookie vault delete failed")
        }
    }

    /** (uuid, waktu simpan ms dari waktu ubah berkas). Tidak mendekripsi apa pun. */
    fun list(context: Context): List<Pair<String, Long>> {
        synchronized(lock) {
            val files = dir(context).listFiles() ?: return emptyList()
            return files
                .filter { it.isFile && it.name.endsWith(EXT) }
                .map { it.name.removeSuffix(EXT) to it.lastModified() }
                .filter { validUuid(it.first) }
                .sortedBy { it.first }
        }
    }

    /** Timpa nol lalu hapus. Isinya sudah terenkripsi; penimpaan hanya usaha tambahan di flash. */
    private fun wipe(f: File): Boolean {
        runCatching {
            val len = f.length().coerceAtMost(8L * 1024 * 1024).toInt()
            FileOutputStream(f, false).use { out ->
                out.write(ByteArray(len))
                out.flush()
                out.fd.sync()
            }
        }
        return f.delete() || !f.exists()
    }
}
