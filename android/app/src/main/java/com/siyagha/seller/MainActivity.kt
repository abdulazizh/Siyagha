package com.siyagha.seller

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.util.Size
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.google.zxing.BarcodeFormat
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : AppCompatActivity() {

    private enum class CameraPurpose { NONE, QR_SCANNER, BARCODE_SCANNER, WEBVIEW_BARCODE }

    private enum class ScanMode { NONE, PAIR_QR, BARCODE }

    private lateinit var deviceStore: DeviceStore
    private lateinit var analysisExecutor: ExecutorService
    private lateinit var ioExecutor: ExecutorService

    private lateinit var webView: WebView
    private lateinit var pairingContainer: View
    private lateinit var scannerContainer: View
    private lateinit var offlineContainer: View

    private lateinit var pairErrorText: TextView
    private lateinit var pairStatusText: TextView
    private lateinit var btnScanQr: Button
    private lateinit var btnToggleManual: Button
    private lateinit var manualPanel: View
    private lateinit var editManualUrl: EditText
    private lateinit var btnPairManual: Button
    private lateinit var btnBackToApp: Button

    private lateinit var previewView: PreviewView
    private lateinit var scanOverlay: ScanOverlayView
    private lateinit var scannerStatusText: TextView
    private lateinit var btnCloseScanner: Button
    private lateinit var btnScannerTorch: Button

    private lateinit var offlineTitleText: TextView
    private lateinit var offlineDetailText: TextView
    private lateinit var btnRetry: Button
    private lateinit var btnOfflineRepair: Button

    private var activeDevice: PairedDevice? = null
    private var mainFrameFailed = false
    private var cameraProvider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private val scannerBusy = AtomicBoolean(false)
    private val frameDecoder = FrameDecoder()

    @Volatile
    private var scannerGeneration = 0

    @Volatile
    private var scanMode = ScanMode.NONE

    private var torchOn = false
    private var lastDeliveredBarcode: String? = null
    private var lastDeliveredAt = 0L
    private var pendingBarcodeText: String? = null
    private var pendingBarcodeAt = 0L
    private var pendingBarcodeCount = 0

    @Volatile
    private var lastDecodeAt = 0L
    private var manualScannerZoom = false

    // Allow each zoom level time to focus and read before stepping up again.
    private val refocusTask = object : Runnable {
        override fun run() {
            if (scanMode == ScanMode.NONE || scannerContainer.visibility != View.VISIBLE) return
            if (SystemClock.elapsedRealtime() - lastDecodeAt > 1300L) {
                if (!tryAutoZoom()) {
                    focusAt(previewView.width / 2f, previewView.height / 2f, announce = false)
                }
            }
            previewView.postDelayed(this, 1800L)
        }
    }

    private var cameraPurpose = CameraPurpose.NONE
    private var pendingWebPermission: PermissionRequest? = null

    private val cameraPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        val purpose = cameraPurpose
        cameraPurpose = CameraPurpose.NONE
        when (purpose) {
            CameraPurpose.QR_SCANNER -> {
                if (granted) {
                    startScanner(ScanMode.PAIR_QR)
                } else {
                    showPairError("يلزم منح إذن الكاميرا لمسح رمز QR، أو يمكنك لصق رابط الربط يدوياً.")
                }
            }
            CameraPurpose.BARCODE_SCANNER -> {
                if (granted) {
                    startScanner(ScanMode.BARCODE)
                } else {
                    notifyScannerError("يلزم منح إذن الكاميرا لمسح الباركود.")
                }
            }
            CameraPurpose.WEBVIEW_BARCODE -> {
                val req = pendingWebPermission
                pendingWebPermission = null
                if (req != null) {
                    if (granted) req.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    else req.deny()
                }
            }
            CameraPurpose.NONE -> Unit
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        setTheme(R.style.Theme_SiyaghaSeller)
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        applySystemBars(dark = false)

        deviceStore = DeviceStore(this)
        analysisExecutor = Executors.newSingleThreadExecutor()
        ioExecutor = Executors.newSingleThreadExecutor()

        bindViews()
        setupScannerGestures()
        setupWebView()
        setupActions()
        setupBackNavigation()

        activeDevice = deviceStore.load()
        if (activeDevice != null) {
            loadSellerApp(activeDevice!!)
        } else {
            showPairingScreen(canReturn = false)
        }
    }

    private fun bindViews() {
        webView = findViewById(R.id.webView)
        pairingContainer = findViewById(R.id.pairingContainer)
        scannerContainer = findViewById(R.id.scannerContainer)
        offlineContainer = findViewById(R.id.offlineContainer)

        pairErrorText = findViewById(R.id.pairErrorText)
        pairStatusText = findViewById(R.id.pairStatusText)
        btnScanQr = findViewById(R.id.btnScanQr)
        btnToggleManual = findViewById(R.id.btnToggleManual)
        manualPanel = findViewById(R.id.manualPanel)
        editManualUrl = findViewById(R.id.editManualUrl)
        btnPairManual = findViewById(R.id.btnPairManual)
        btnBackToApp = findViewById(R.id.btnBackToApp)

        previewView = findViewById(R.id.previewView)
        scanOverlay = findViewById(R.id.scanOverlay)
        scannerStatusText = findViewById(R.id.scannerStatusText)
        btnCloseScanner = findViewById(R.id.btnCloseScanner)
        btnScannerTorch = findViewById(R.id.btnScannerTorch)
        previewView.scaleType = PreviewView.ScaleType.FILL_CENTER

        offlineTitleText = findViewById(R.id.offlineTitleText)
        offlineDetailText = findViewById(R.id.offlineDetailText)
        btnRetry = findViewById(R.id.btnRetry)
        btnOfflineRepair = findViewById(R.id.btnOfflineRepair)
    }

    /**
     * Tap on the preview to focus/expose at that point, pinch to zoom. Both make
     * a big difference for small Code 128 labels and for QR shown on a monitor.
     */
    @SuppressLint("ClickableViewAccessibility")
    private fun setupScannerGestures() {
        val scaleDetector = ScaleGestureDetector(
            this,
            object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
                override fun onScale(detector: ScaleGestureDetector): Boolean {
                    val cam = camera ?: return false
                    val state = try {
                        cam.cameraInfo.zoomState.value
                    } catch (_: Exception) {
                        null
                    } ?: return false
                    manualScannerZoom = true
                    val next = (state.zoomRatio * detector.scaleFactor)
                        .coerceIn(state.minZoomRatio, state.maxZoomRatio)
                    try {
                        cam.cameraControl.setZoomRatio(next)
                    } catch (_: Exception) {
                    }
                    return true
                }
            }
        )
        var scaledInGesture = false
        previewView.setOnTouchListener { view, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN) scaledInGesture = false
            scaleDetector.onTouchEvent(event)
            if (scaleDetector.isInProgress) scaledInGesture = true
            if (event.actionMasked == MotionEvent.ACTION_UP) {
                view.performClick()
                if (!scaledInGesture) focusAt(event.x, event.y, announce = true)
            }
            true
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, false)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            userAgentString = "$userAgentString SiyaghaAndroid/1.0"
        }

        webView.addJavascriptInterface(AndroidBridge(), "SiyaghaAndroid")

        webView.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                val pairedOrigin = activeDevice?.origin ?: run {
                    request.deny()
                    return
                }
                val reqOrigin = originOf(request.origin)
                if (reqOrigin != pairedOrigin ||
                    !request.resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
                ) {
                    request.deny()
                    return
                }
                runOnUiThread {
                    val granted = ContextCompat.checkSelfPermission(
                        this@MainActivity,
                        Manifest.permission.CAMERA
                    ) == PackageManager.PERMISSION_GRANTED
                    if (granted) {
                        request.grant(arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE))
                    } else {
                        pendingWebPermission?.deny()
                        pendingWebPermission = request
                        cameraPurpose = CameraPurpose.WEBVIEW_BARCODE
                        cameraPermLauncher.launch(Manifest.permission.CAMERA)
                    }
                }
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val expected = activeDevice?.origin ?: return true
                val targetOrigin = originOf(request.url)
                return targetOrigin != expected
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: SslErrorHandler,
                error: SslError
            ) {
                val paired = activeDevice
                if (paired == null) {
                    handler.cancel()
                    return
                }
                val errOrigin = try {
                    originOf(Uri.parse(error.url))
                } catch (_: Exception) {
                    null
                }
                val cert = PairingClient.extractX509(error.certificate)
                val actualSha = cert?.let { PairingClient.sha256Hex(it) }
                val matches = errOrigin == paired.origin &&
                    actualSha != null &&
                    MessageDigest.isEqual(
                        actualSha.lowercase().toByteArray(),
                        paired.certSha256.lowercase().toByteArray()
                    )

                if (matches) {
                    handler.proceed()
                } else {
                    handler.cancel()
                    runOnUiThread {
                        mainFrameFailed = true
                        showOfflineScreen(
                            title = "تغيّرت شهادة خادم المحل",
                            detail = "لأمانك، توقف الاتصال لأن شهادة الحاسوب تغيّرت أو لا تطابق الربط المحفوظ. امسح رمز QR جديد من شاشة المالك."
                        )
                    }
                }
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    mainFrameFailed = true
                    val host = activeDevice?.origin ?: ""
                    runOnUiThread {
                        showOfflineScreen(
                            title = getString(R.string.offline_title),
                            detail = "تحقق من اتصال الهاتف بشبكة Wi-Fi الخاصة بالمحل وتشغيل برنامج صياغة على الحاسوب.\n$host"
                        )
                    }
                }
            }

            override fun onPageFinished(view: WebView, url: String?) {
                if (!mainFrameFailed && pairingContainer.visibility != View.VISIBLE && scannerContainer.visibility != View.VISIBLE) {
                    offlineContainer.visibility = View.GONE
                    webView.visibility = View.VISIBLE
                }
            }
        }
    }

    private fun setupActions() {
        btnScanQr.setOnClickListener {
            clearPairMessages()
            val granted = ContextCompat.checkSelfPermission(
                this,
                Manifest.permission.CAMERA
            ) == PackageManager.PERMISSION_GRANTED
            if (granted) {
                startScanner(ScanMode.PAIR_QR)
            } else {
                cameraPurpose = CameraPurpose.QR_SCANNER
                cameraPermLauncher.launch(Manifest.permission.CAMERA)
            }
        }

        btnToggleManual.setOnClickListener {
            manualPanel.visibility = if (manualPanel.visibility == View.VISIBLE) View.GONE else View.VISIBLE
        }

        btnPairManual.setOnClickListener {
            val raw = editManualUrl.text?.toString().orEmpty()
            val invite = PairingClient.parseInvite(raw)
            if (invite == null) {
                showPairError("الرابط غير صالح. تأكد من لصق رابط الربط كاملاً (https://.../pair#pair=...).")
                return@setOnClickListener
            }
            submitInvite(invite)
        }

        btnBackToApp.setOnClickListener {
            val saved = activeDevice ?: deviceStore.load()
            if (saved != null) loadSellerApp(saved)
        }

        btnCloseScanner.setOnClickListener {
            handleCloseScanner()
        }

        btnScannerTorch.setOnClickListener {
            val cam = camera ?: return@setOnClickListener
            val next = !torchOn
            try {
                cam.cameraControl.enableTorch(next)
                torchOn = next
                btnScannerTorch.text = getString(
                    if (next) R.string.btn_scanner_torch_off else R.string.btn_scanner_torch_on
                )
            } catch (_: Exception) {
                btnScannerTorch.visibility = View.GONE
            }
        }

        btnRetry.setOnClickListener {
            val saved = activeDevice ?: deviceStore.load()
            if (saved != null) loadSellerApp(saved)
            else showPairingScreen(canReturn = false)
        }

        btnOfflineRepair.setOnClickListener {
            showPairingScreen(canReturn = activeDevice != null)
        }
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                Log.i(
                    "SiyaghaScan",
                    "back: scanner=${scannerContainer.visibility == View.VISIBLE} " +
                        "pairing=${pairingContainer.visibility == View.VISIBLE} " +
                        "web=${webView.visibility == View.VISIBLE} canGoBack=${webView.canGoBack()}"
                )
                when {
                    scannerContainer.visibility == View.VISIBLE -> {
                        handleCloseScanner()
                    }
                    pairingContainer.visibility == View.VISIBLE && activeDevice != null -> {
                        loadSellerApp(activeDevice!!)
                    }
                    webView.visibility == View.VISIBLE -> {
                        webView.evaluateJavascript(
                            """(function(){const el=document.activeElement;
                               if(!el || !el.matches('.m-price input[inputmode="none"]')) return false;
                               el.blur(); return true;})()"""
                        ) { closed ->
                            if (closed != "true" && webView.visibility == View.VISIBLE) {
                                if (webView.canGoBack()) webView.goBack() else moveTaskToBack(true)
                            }
                        }
                    }
                    else -> {
                        moveTaskToBack(true)
                    }
                }
            }
        })
    }

    private fun originOf(uri: Uri?): String? {
        if (uri == null || !"https".equals(uri.scheme, ignoreCase = true)) return null
        val host = uri.host ?: return null
        val port = if (uri.port > 0) uri.port else 8443
        return "https://$host:$port"
    }

    /** Match the system bars to the light/dark theme chosen inside the seller app. */
    private fun applySystemBars(dark: Boolean) {
        window.statusBarColor = Color.parseColor("#142E33")
        window.navigationBarColor = Color.parseColor(if (dark) "#1C302F" else "#FFFFFF")
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = !dark
    }

    private fun showPairingScreen(canReturn: Boolean) {
        stopScanner()
        applySystemBars(dark = false)
        webView.visibility = View.GONE
        offlineContainer.visibility = View.GONE
        pairingContainer.visibility = View.VISIBLE
        btnBackToApp.visibility = if (canReturn) View.VISIBLE else View.GONE
    }

    private fun showOfflineScreen(title: String, detail: String) {
        stopScanner()
        applySystemBars(dark = false)
        webView.visibility = View.GONE
        pairingContainer.visibility = View.GONE
        offlineTitleText.text = title
        offlineDetailText.text = detail
        offlineContainer.visibility = View.VISIBLE
    }

    private fun loadSellerApp(device: PairedDevice) {
        stopScanner()
        activeDevice = device
        mainFrameFailed = false
        pairingContainer.visibility = View.GONE
        offlineContainer.visibility = View.GONE
        webView.visibility = View.VISIBLE
        webView.loadUrl("${device.origin}/")
    }

    private fun clearPairMessages() {
        pairErrorText.visibility = View.GONE
        pairStatusText.visibility = View.GONE
    }

    private fun showPairError(msg: String) {
        pairStatusText.visibility = View.GONE
        pairErrorText.text = msg
        pairErrorText.visibility = View.VISIBLE
    }

    private fun showPairStatus(msg: String) {
        pairErrorText.visibility = View.GONE
        pairStatusText.text = msg
        pairStatusText.visibility = View.VISIBLE
    }

    private fun setPairingInputsEnabled(enabled: Boolean) {
        btnScanQr.isEnabled = enabled
        btnToggleManual.isEnabled = enabled
        btnPairManual.isEnabled = enabled
        editManualUrl.isEnabled = enabled
    }

    private fun submitInvite(invite: Invite) {
        setPairingInputsEnabled(false)
        showPairStatus("جارٍ الاتصال بـ ${invite.host} وإتمام الربط…")
        ioExecutor.execute {
            val result = PairingClient.redeem(invite)
            runOnUiThread {
                setPairingInputsEnabled(true)
                when (result) {
                    is PairResult.Success -> {
                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        cm.setCookie(result.origin, result.setCookieHeader)
                        cm.flush()

                        val device = PairedDevice(
                            origin = result.origin,
                            certSha256 = result.certSha256,
                            username = result.username
                        )
                        deviceStore.save(device)
                        editManualUrl.setText("")
                        clearPairMessages()
                        loadSellerApp(device)
                    }
                    is PairResult.Failure -> {
                        showPairError(result.message)
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Camera scanner (pairing QR + seller item barcode)
    // -----------------------------------------------------------------------

    private fun defaultScannerHint(mode: ScanMode): String = when (mode) {
        ScanMode.PAIR_QR -> getString(R.string.scanner_hint)
        ScanMode.BARCODE -> getString(R.string.barcode_scanner_hint)
        ScanMode.NONE -> ""
    }

    private fun setScannerStatus(text: String, isError: Boolean) {
        scannerStatusText.text = text
        scannerStatusText.setTextColor(
            if (isError) Color.parseColor("#FFB4AB") else Color.WHITE
        )
    }

    private fun handleCloseScanner() {
        Log.i("SiyaghaScan", "native close pressed mode=$scanMode")
        if (scanMode == ScanMode.BARCODE) {
            stopScanner()
            webView.evaluateJavascript(
                "window.__siyaghaNativeScanClosed && window.__siyaghaNativeScanClosed();",
                null
            )
        } else {
            stopScanner()
            showPairingScreen(canReturn = activeDevice != null)
        }
    }

    private fun startScanner(mode: ScanMode) {
        Log.i("SiyaghaScan", "startScanner mode=$mode")
        stopScanner()
        val generation = ++scannerGeneration
        scanMode = mode
        scannerBusy.set(false)
        lastDeliveredBarcode = null
        lastDeliveredAt = 0L
        pendingBarcodeText = null
        pendingBarcodeAt = 0L
        pendingBarcodeCount = 0
        lastDecodeAt = SystemClock.elapsedRealtime()
        manualScannerZoom = false
        torchOn = false

        pairingContainer.visibility = View.GONE
        offlineContainer.visibility = View.GONE
        if (mode == ScanMode.PAIR_QR) {
            webView.visibility = View.GONE
            scanOverlay.mode = ScanOverlayView.Mode.QR
        } else {
            // Keep the WebView alive behind the full-screen camera overlay.
            scanOverlay.mode = ScanOverlayView.Mode.BARCODE
        }
        setScannerStatus(defaultScannerHint(mode), false)
        btnCloseScanner.text = getString(
            if (mode == ScanMode.BARCODE) R.string.btn_close_barcode_scanner
            else R.string.btn_close_scanner
        )
        btnScannerTorch.text = getString(R.string.btn_scanner_torch_on)
        btnScannerTorch.visibility = View.GONE
        scannerContainer.visibility = View.VISIBLE
        scanOverlay.startLineAnimation()

        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (generation != scannerGeneration || scannerContainer.visibility != View.VISIBLE) return@addListener
            val provider = try {
                future.get()
            } catch (_: Exception) {
                failScanner("تعذّر تشغيل الكاميرا.")
                return@addListener
            }
            cameraProvider = provider

            val preview = Preview.Builder().build().also {
                it.surfaceProvider = previewView.surfaceProvider
            }

            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .setResolutionSelector(
                    ResolutionSelector.Builder()
                        .setResolutionStrategy(
                            ResolutionStrategy(
                                Size(1920, 1440),
                                ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER
                            )
                        )
                        .build()
                )
                .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                .build()

            analysis.setAnalyzer(analysisExecutor) { image ->
                analyzeFrame(image, mode, generation)
            }

            try {
                provider.unbindAll()
                val bound = provider.bindToLifecycle(
                    this,
                    CameraSelector.DEFAULT_BACK_CAMERA,
                    preview,
                    analysis
                )
                if (generation != scannerGeneration) {
                    provider.unbindAll()
                    return@addListener
                }
                camera = bound
                val hasFlash = try {
                    bound.cameraInfo.hasFlashUnit()
                } catch (_: Exception) {
                    false
                }
                btnScannerTorch.visibility = if (hasFlash) View.VISIBLE else View.GONE
                startInitialFocus(generation)
            } catch (_: Exception) {
                if (generation == scannerGeneration) failScanner("تعذّر فتح الكاميرا الخلفية.")
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun tryAutoZoom(): Boolean {
        if (scanMode != ScanMode.BARCODE || manualScannerZoom) return false
        val cam = camera ?: return false
        val zoom = cam.cameraInfo.zoomState.value ?: return false
        val limit = minOf(2f, zoom.maxZoomRatio)
        val next = minOf(limit, maxOf(1f, zoom.zoomRatio) * 1.26f)
        if (next - zoom.zoomRatio < 0.04f) return false

        val generation = scannerGeneration
        val request = cam.cameraControl.setZoomRatio(next)
        request.addListener({
            if (generation != scannerGeneration || manualScannerZoom) return@addListener
            if (SystemClock.elapsedRealtime() - lastDecodeAt <= 1300L) return@addListener
            if (runCatching { request.get() }.isSuccess) {
                Log.i("SiyaghaScan", "auto zoom $next")
            }
            focusAt(previewView.width / 2f, previewView.height / 2f, announce = false)
        }, ContextCompat.getMainExecutor(this))
        return true
    }

    private fun startInitialFocus(generation: Int) {
        previewView.post {
            if (generation != scannerGeneration) return@post
            focusAt(previewView.width / 2f, previewView.height / 2f, announce = false)
            // A second trigger helps cameras that need a moment to settle
            // their lens when pointed at a close barcode / screen.
            previewView.postDelayed({
                if (generation == scannerGeneration && camera != null) {
                    focusAt(previewView.width / 2f, previewView.height / 2f, announce = false)
                }
            }, 900L)
        }
    }

    private fun focusAt(x: Float, y: Float, announce: Boolean) {
        val cam = camera ?: return
        val vw = previewView.width
        val vh = previewView.height
        if (vw <= 0 || vh <= 0) return
        try {
            val point = previewView.meteringPointFactory.createPoint(
                x.coerceIn(0f, vw - 1f),
                y.coerceIn(0f, vh - 1f)
            )
            val action = FocusMeteringAction.Builder(
                point,
                FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE
            ).setAutoCancelDuration(2500, TimeUnit.MILLISECONDS).build()

            if (announce) {
                val focusText = getString(R.string.scanner_focusing)
                setScannerStatus(focusText, false)
                val generation = scannerGeneration
                val mode = scanMode
                cam.cameraControl.startFocusAndMetering(action).addListener({
                    if (generation == scannerGeneration &&
                        scanMode == mode &&
                        scannerContainer.visibility == View.VISIBLE &&
                        scannerStatusText.text.toString() == focusText
                    ) {
                        setScannerStatus(defaultScannerHint(mode), false)
                    }
                }, ContextCompat.getMainExecutor(this))
            } else {
                cam.cameraControl.startFocusAndMetering(action)
            }
        } catch (_: Exception) {
        }
    }

    /**
     * Maps the on-screen viewfinder window to a rectangle in the upright
     * analysis frame (PreviewView uses FILL_CENTER). Slightly expanded so hand
     * shake does not push the label out of the fast ROI pass.
     */
    private fun computeRoiInImage(image: ImageProxy): Rect? {
        val vw = previewView.width
        val vh = previewView.height
        if (vw <= 0 || vh <= 0) return null
        val window = scanOverlay.windowBounds
        if (window.isEmpty) return null

        val rotation = ((image.imageInfo.rotationDegrees % 360) + 360) % 360
        val imgW = if (rotation == 90 || rotation == 270) image.height else image.width
        val imgH = if (rotation == 90 || rotation == 270) image.width else image.height
        if (imgW <= 0 || imgH <= 0) return null

        val scale = maxOf(vw.toFloat() / imgW, vh.toFloat() / imgH)
        val offX = (vw - imgW * scale) / 2f
        val offY = (vh - imgH * scale) / 2f
        val marginX = window.width() * 0.14f
        val marginY = window.height() * 0.18f

        val left = ((window.left - marginX - offX) / scale).toInt().coerceIn(0, imgW - 1)
        val top = ((window.top - marginY - offY) / scale).toInt().coerceIn(0, imgH - 1)
        val right = ((window.right + marginX - offX) / scale).toInt().coerceIn(left + 1, imgW)
        val bottom = ((window.bottom + marginY - offY) / scale).toInt().coerceIn(top + 1, imgH)
        return Rect(left, top, right, bottom)
    }

    private fun analyzeFrame(image: ImageProxy, mode: ScanMode, generation: Int) {
        try {
            if (generation != scannerGeneration || scanMode != mode) return
            val roi = computeRoiInImage(image)
            val profile = if (mode == ScanMode.PAIR_QR) FrameDecoder.Profile.QR
            else FrameDecoder.Profile.BARCODE
            val decoded = frameDecoder.decode(image, profile, roi) ?: return
            val text = decoded.text
            if (text.isBlank() || generation != scannerGeneration || scanMode != mode) return

            if (mode == ScanMode.PAIR_QR) {
                handlePairingQrDecoded(text, generation)
            } else {
                handleSellerBarcodeDecoded(text, decoded.format, generation)
            }
        } catch (_: Exception) {
            // Ignore a bad frame and keep scanning the next one.
        } finally {
            image.close()
        }
    }

    private fun handlePairingQrDecoded(text: String, generation: Int) {
        val invite = PairingClient.parseInvite(text)
        if (invite == null) {
            runOnUiThread {
                if (generation == scannerGeneration && scanMode == ScanMode.PAIR_QR) {
                    val msg = "هذا الرمز ليس رابط ربط صياغة — امسح رمز QR من شاشة المالك."
                    if (scannerStatusText.text.toString() != msg) {
                        setScannerStatus(msg, true)
                    }
                }
            }
            return
        }

        if (scannerBusy.compareAndSet(false, true)) {
            runOnUiThread {
                if (generation != scannerGeneration) return@runOnUiThread
                scanOverlay.flashSuccess()
                scannerContainer.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                stopScanner()
                showPairingScreen(canReturn = activeDevice != null)
                submitInvite(invite)
            }
        }
    }

    private fun handleSellerBarcodeDecoded(text: String, format: BarcodeFormat, generation: Int) {
        val now = SystemClock.elapsedRealtime()
        // Only Code 128 is trusted from a single frame. Lenient retail
        // symbologies (EAN/UPC) must decode to the same text twice so a blurred
        // Code 128 cannot turn into a bogus 8/13-digit code.
        if (format != BarcodeFormat.CODE_128) {
            if (text == pendingBarcodeText && now - pendingBarcodeAt < 1800L) {
                pendingBarcodeCount++
            } else {
                pendingBarcodeText = text
                pendingBarcodeCount = 1
            }
            pendingBarcodeAt = now
            if (pendingBarcodeCount < 2) return
        } else {
            pendingBarcodeText = null
            pendingBarcodeCount = 0
        }
        if (text == lastDeliveredBarcode && now - lastDeliveredAt < 1800L) return
        lastDeliveredBarcode = text
        lastDeliveredAt = now
        runOnUiThread {
            if (generation != scannerGeneration || scanMode != ScanMode.BARCODE) return@runOnUiThread
            scanOverlay.flashSuccess()
            scannerContainer.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
            val js = "window.__siyaghaNativeBarcode && window.__siyaghaNativeBarcode(" +
                JSONObject.quote(text) + ");"
            webView.evaluateJavascript(js, null)
        }
    }

    private fun failScanner(message: String) {
        val wasBarcode = scanMode == ScanMode.BARCODE
        stopScanner()
        if (wasBarcode) {
            notifyScannerError(message)
        } else {
            showPairingScreen(canReturn = activeDevice != null)
            showPairError(message)
        }
    }

    private fun notifyScannerError(message: String) {
        Log.i("SiyaghaScan", "notifyScannerError: $message")
        stopScanner()
        val js = "window.__siyaghaNativeScannerError && window.__siyaghaNativeScannerError(" +
            JSONObject.quote(message) + ");"
        webView.evaluateJavascript(js, null)
    }

    private fun stopScanner() {
        if (scanMode != ScanMode.NONE) Log.i("SiyaghaScan", "stopScanner mode=$scanMode")
        scannerGeneration++
        scanMode = ScanMode.NONE
        try {
            cameraProvider?.unbindAll()
        } catch (_: Exception) {
        }
        camera = null
        torchOn = false
        try {
            scanOverlay.stopLineAnimation()
        } catch (_: Exception) {
        }
        btnScannerTorch.visibility = View.GONE
        scannerContainer.visibility = View.GONE
    }

    override fun onDestroy() {
        super.onDestroy()
        stopScanner()
        pendingWebPermission?.deny()
        pendingWebPermission = null
        analysisExecutor.shutdownNow()
        ioExecutor.shutdownNow()
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun openPairing() {
            runOnUiThread {
                showPairingScreen(canReturn = activeDevice != null)
            }
        }

        @JavascriptInterface
        fun startBarcodeScanner() {
            Log.i("SiyaghaScan", "JS startBarcodeScanner paired=${activeDevice != null} mode=$scanMode")
            runOnUiThread {
                if (activeDevice == null) return@runOnUiThread
                if (scanMode == ScanMode.BARCODE && scannerContainer.visibility == View.VISIBLE) {
                    return@runOnUiThread
                }
                val granted = ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED
                if (granted) {
                    startScanner(ScanMode.BARCODE)
                } else {
                    cameraPurpose = CameraPurpose.BARCODE_SCANNER
                    cameraPermLauncher.launch(Manifest.permission.CAMERA)
                }
            }
        }

        @JavascriptInterface
        fun stopBarcodeScanner() {
            Log.i("SiyaghaScan", "JS stopBarcodeScanner mode=$scanMode")
            runOnUiThread {
                if (scanMode == ScanMode.BARCODE) stopScanner()
            }
        }

        @JavascriptInterface
        fun showScannerMessage(message: String?) {
            runOnUiThread {
                if (scanMode != ScanMode.BARCODE ||
                    scannerContainer.visibility != View.VISIBLE
                ) {
                    return@runOnUiThread
                }
                val msg = message?.trim().orEmpty()
                if (msg.isEmpty()) {
                    setScannerStatus(defaultScannerHint(ScanMode.BARCODE), false)
                } else {
                    setScannerStatus(msg, true)
                }
            }
        }

        @JavascriptInterface
        fun setTheme(theme: String?) {
            val dark = theme == "dark"
            runOnUiThread { applySystemBars(dark) }
        }
    }
}
