package id.amaan.sinapshub

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat

object VoiceNoteBridge {
    @Volatile
    private var pendingCallback: ((String?, Boolean, String?) -> Unit)? = null

    fun setCallback(cb: (String?, Boolean, String?) -> Unit) {
        pendingCallback?.invoke(null, true, null)
        pendingCallback = cb
    }

    fun complete(text: String?, cancelled: Boolean, error: String?) {
        val cb = pendingCallback
        pendingCallback = null
        cb?.invoke(text, cancelled, error)
    }
}

/** VN native Android: SpeechRecognizer sistem, teks balik ke composer. Bukan WebView. */
class VoiceNoteActivity : AppCompatActivity() {
    private var recognizer: SpeechRecognizer? = null
    private var finished = false
    private lateinit var status: TextView

    private val micPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (granted) startListening()
            else finishWith(null, false, "Izinkan akses mikrofon di setelan sistem untuk VN.")
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        AccountSessionLanguage.init(this)
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.parseColor("#0c1226"))
            setPadding(64, 64, 64, 64)
        }
        status = TextView(this).apply {
            text = "Merekam VN… bicara sekarang"
            setTextColor(Color.parseColor("#f6eddd"))
            textSize = 20f
            gravity = Gravity.CENTER
        }
        val cancel = Button(this).apply {
            text = "Batal"
            setOnClickListener { finishWith(null, true, null) }
        }
        root.addView(status)
        root.addView(cancel)
        setContentView(root)

        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            finishWith(null, false, "Pengenalan suara tidak tersedia di perangkat ini, ketik saja.")
            return
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            startListening()
        } else {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    private fun startListening() {
        val lang = intent.getStringExtra("lang") ?: "id-ID"
        recognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
            setRecognitionListener(object : RecognitionListener {
                override fun onResults(results: Bundle?) {
                    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim()
                    if (text.isNullOrEmpty()) finishWith(null, false, "Suara tidak terdengar jelas, coba lagi atau ketik saja.")
                    else finishWith(text, false, null)
                }
                override fun onError(error: Int) {
                    val msg = when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
                            "Suara tidak terdengar jelas, coba lagi atau ketik saja."
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS ->
                            "Izinkan akses mikrofon di setelan sistem untuk VN."
                        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                            "VN butuh jaringan di perangkat ini, ketik saja."
                        else -> "VN gagal di perangkat ini, ketik saja."
                    }
                    finishWith(null, false, msg)
                }
                override fun onReadyForSpeech(params: Bundle?) { status.text = "Merekam VN… bicara sekarang" }
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() { status.text = "Mengubah suara jadi teks…" }
                override fun onPartialResults(partialResults: Bundle?) {}
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
            startListening(Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
            })
        }
    }

    private fun finishWith(text: String?, cancelled: Boolean, error: String?) {
        if (finished) return
        finished = true
        try { recognizer?.destroy() } catch (_: Throwable) {}
        recognizer = null
        VoiceNoteBridge.complete(text, cancelled, error)
        finish()
    }

    override fun onDestroy() {
        if (!finished) {
            finished = true
            try { recognizer?.destroy() } catch (_: Throwable) {}
            VoiceNoteBridge.complete(null, true, null)
        }
        super.onDestroy()
    }
}
