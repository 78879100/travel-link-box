package com.mclink.box

import android.annotation.SuppressLint
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    private lateinit var webView: WebView
    private lateinit var engine: Engine
    private val ui = Handler(Looper.getMainLooper())
    @Volatile private var lastPush = 0L
    private var ready = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        RtcFactory.init(applicationContext)

        engine = Engine(
            this,
            onUpdate = { pushState(false) },
            onLogLine = { line -> pushLog(line) }
        )
        engine.start()

        webView = WebView(this)
        webView.setBackgroundColor(0xFF0A0E13.toInt())
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = true
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            textZoom = 100
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
            webView.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
        }
        webView.addJavascriptInterface(Bridge(), "MCLink")
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = false
            override fun onPageFinished(view: WebView?, url: String?) {
                ready = true
                pushState(true)
            }
        }
        webView.loadUrl("file:///android_asset/web/index.html")

        setContentView(webView)
    }

    override fun onDestroy() {
        engine.stop()
        webView.destroy()
        super.onDestroy()
    }

    private fun pushState(force: Boolean) {
        if (!ready) return
        val now = System.currentTimeMillis()
        if (!force && now - lastPush < 700) return
        lastPush = now
        val json = try {
            engine.snapshot()
        } catch (_: Throwable) {
            return
        }
        val js = "window.MCLinkNative&&window.MCLinkNative.onState(${JSONObject.quote(json)});"
        ui.post { webView.evaluateJavascript(js, null) }
    }

    private fun pushPreflight(json: String) {
        if (!ready) return
        val js = "window.MCLinkNative&&window.MCLinkNative.onPreflight(${JSONObject.quote(json)});"
        ui.post { webView.evaluateJavascript(js, null) }
    }

    private fun pushLog(line: String) {
        if (!ready) return
        val js = "window.MCLinkNative&&window.MCLinkNative.onLog(${JSONObject.quote(line)});"
        ui.post { webView.evaluateJavascript(js, null) }
    }

    inner class Bridge {
        @JavascriptInterface
        fun host(java: Int, bedrock: Int, javaOn: Boolean, bedrockOn: Boolean, motd: String) {
            engine.host(java, bedrock, javaOn, bedrockOn, motd)
        }

        @JavascriptInterface
        fun preflight(java: Int, bedrock: Int, javaOn: Boolean, bedrockOn: Boolean) {
            engine.preflight(java, bedrock, javaOn, bedrockOn) { json -> pushPreflight(json) }
        }

        @JavascriptInterface
        fun join(code: String, java: Int, bedrock: Int) {
            engine.join(code, java, bedrock)
        }

        @JavascriptInterface
        fun leave() = engine.leave()

        @JavascriptInterface
        fun configure(url: String, nick: String) = engine.configure(url, nick)

        @JavascriptInterface
        fun snapshot(): String = engine.snapshot()

        @JavascriptInterface
        fun meta(): String = JSONObject()
            .put("version", BuildConfig.VERSION_NAME)
            .put("platform", "android")
            .put("abi", Build.SUPPORTED_ABIS.firstOrNull() ?: "")
            .toString()
    }
}
