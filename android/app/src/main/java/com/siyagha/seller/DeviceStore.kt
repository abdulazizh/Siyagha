package com.siyagha.seller

import android.content.Context

data class PairedDevice(
    val origin: String,
    val certSha256: String,
    val username: String
)

class DeviceStore(context: Context) {
    private val prefs = context.getSharedPreferences("siyagha_seller_device", Context.MODE_PRIVATE)

    fun load(): PairedDevice? {
        val origin = prefs.getString("origin", null)?.trim().orEmpty()
        val certSha256 = prefs.getString("cert_sha256", null)?.trim().orEmpty()
        val username = prefs.getString("username", "").orEmpty()
        if (origin.isEmpty() || certSha256.isEmpty()) return null
        return PairedDevice(origin, certSha256, username)
    }

    fun save(device: PairedDevice) {
        prefs.edit()
            .putString("origin", device.origin)
            .putString("cert_sha256", device.certSha256)
            .putString("username", device.username)
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }
}
