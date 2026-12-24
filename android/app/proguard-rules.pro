# Keep JavascriptInterface bridge methods intact
-keepclassmembers class com.siyagha.seller.MainActivity$AndroidBridge {
    @android.webkit.JavascriptInterface <methods>;
}
