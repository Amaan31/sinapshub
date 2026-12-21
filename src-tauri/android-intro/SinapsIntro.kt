package id.amaan.sinapshub
import android.animation.Animator
import android.animation.AnimatorListenerAdapter
import android.animation.ValueAnimator
import android.app.Activity
import android.os.Build
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import com.airbnb.lottie.LottieAnimationView

fun Activity.showSinapsIntro() {
    if (Build.VERSION.SDK_INT >= 26 && !ValueAnimator.areAnimatorsEnabled()) return
    // Cover dipasang ke decorView, bukan content view biasa: WebView
    // Tauri/Wry dibuat dan ditambah ke content sesudah onCreate, jadi cover
    // di content tertumpuk WebView kosong dan animasi tidak pernah terlihat
    // (flash krem sekejap, POCO F6 22 Des 2026). decorView adalah lapisan
    // paling atas jendela, WebView di dalam content tidak bisa menutupinya.
    val root = window.decorView as ViewGroup
    val cover = FrameLayout(this).apply {
        setBackgroundColor(0xFFF6EDDD.toInt())
        isClickable = true
        elevation = 100f
    }
    val logo = LottieAnimationView(this)
    val side = (resources.displayMetrics.widthPixels * 2 / 3)
        .coerceAtMost((280 * resources.displayMetrics.density).toInt())
    cover.addView(logo, FrameLayout.LayoutParams(side, side, Gravity.CENTER))
    root.addView(cover, ViewGroup.LayoutParams(-1, -1))
    cover.bringToFront()
    val remove = Runnable { root.removeView(cover) }
    cover.postDelayed(remove, 3000)
    logo.setFailureListener { cover.post(remove) }
    logo.addAnimatorUpdateListener {
        cover.alpha = ((1f - logo.progress) / 0.19f).coerceIn(0f, 1f)
    }
    logo.addAnimatorListener(object : AnimatorListenerAdapter() {
        override fun onAnimationEnd(animation: Animator) {
            cover.removeCallbacks(remove)
            cover.post(remove)
        }
    })
    logo.setAnimation(R.raw.sinapshub)
    // Mulai sesudah cover ter-attach dan ter-layout, bukan sebelumnya.
    logo.post { logo.playAnimation() }
}
