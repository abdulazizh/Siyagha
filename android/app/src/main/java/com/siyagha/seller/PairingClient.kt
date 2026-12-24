package com.siyagha.seller

import android.net.Uri
import android.net.http.SslCertificate
import android.os.Build
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.InetAddress
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

data class Invite(
    val origin: String,
    val host: String,
    val port: Int,
    val pin: String
)

sealed class PairResult {
    data class Success(
        val origin: String,
        val certSha256: String,
        val setCookieHeader: String,
        val username: String
    ) : PairResult()

    data class Failure(val message: String) : PairResult()
}

object PairingClient {
    private val PIN_REGEX = Regex("^[a-f0-9]{48}$")
    private val PRIVATE_IPV4_REGEX = Regex("^(192\\.168\\.|10\\.|172\\.(1[6-9]|2\\d|3[01])\\.).*$")

    fun parseInvite(raw: String): Invite? {
        val text = raw.trim()
        if (text.isEmpty()) return null
        val uri = try {
            Uri.parse(text)
        } catch (_: Exception) {
            return null
        }
        if (!"https".equals(uri.scheme, ignoreCase = true)) return null
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) return null
        val port = if (uri.port > 0) uri.port else 8443
        val fragment = uri.fragment.orEmpty()
        val pin = fragment.split('&')
            .mapNotNull { part ->
                val idx = part.indexOf('=')
                if (idx <= 0) null
                else part.substring(0, idx) to part.substring(idx + 1)
            }
            .firstOrNull { it.first == "pair" }
            ?.second
            ?.lowercase()
            .orEmpty()
        if (!PIN_REGEX.matches(pin)) return null
        // Allow private IPv4 (shop LAN) or custom shop domain
        val isIp = host.all { it.isDigit() || it == '.' }
        if (isIp && !PRIVATE_IPV4_REGEX.matches(host)) return null
        return Invite(
            origin = "https://$host:$port",
            host = host,
            port = port,
            pin = pin
        )
    }

    fun sha256Hex(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString("") { "%02x".format(it) }
    }

    fun extractX509(sslCert: SslCertificate?): X509Certificate? {
        if (sslCert == null) return null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            sslCert.x509Certificate?.let { return it }
        }
        val bundle = SslCertificate.saveState(sslCert)
        val bytes = bundle.getByteArray("x509-certificate") ?: return null
        return try {
            CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(bytes)) as? X509Certificate
        } catch (_: Exception) {
            null
        }
    }

    private fun certMatchesHost(cert: X509Certificate, host: String): Boolean {
        val sans = try {
            cert.subjectAlternativeNames
        } catch (_: Exception) {
            null
        } ?: return false
        val targetIp = try {
            if (host.all { it.isDigit() || it == '.' }) InetAddress.getByName(host).hostAddress else null
        } catch (_: Exception) {
            null
        }
        for (entry in sans) {
            if (entry.size < 2) continue
            val type = (entry[0] as? Number)?.toInt() ?: continue
            val value = entry[1]?.toString() ?: continue
            if (type == 7 && targetIp != null && value == targetIp) return true
            if (type == 2 && value.equals(host, ignoreCase = true)) return true
        }
        return false
    }

    fun redeem(invite: Invite): PairResult {
        var capturedCert: X509Certificate? = null
        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {}
            override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull()
                    ?: throw java.security.cert.CertificateException("شهادة الخادم مفقودة")
                leaf.checkValidity()
                if (!certMatchesHost(leaf, invite.host)) {
                    throw java.security.cert.CertificateException("شهادة الخادم لا تطابق عنوان المحل")
                }
                capturedCert = leaf
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())

        var conn: HttpsURLConnection? = null
        return try {
            val url = URL("${invite.origin}/api/auth:session")
            conn = (url.openConnection() as HttpsURLConnection).apply {
                sslSocketFactory = sslContext.socketFactory
                hostnameVerifier = HostnameVerifier { hostname, _ ->
                    hostname.equals(invite.host, ignoreCase = true)
                }
                requestMethod = "POST"
                connectTimeout = 8000
                readTimeout = 8000
                doOutput = true
                setRequestProperty("Origin", invite.origin)
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("X-Pair", invite.pin)
            }
            conn.outputStream.use { it.write("{}".toByteArray(Charsets.UTF_8)) }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = try {
                JSONObject(body)
            } catch (_: Exception) {
                null
            }

            if (code !in 200..299 || json == null || !json.optBoolean("ok", false)) {
                val msg = json?.optJSONObject("error")?.optString("message")
                    ?.takeIf { it.isNotBlank() }
                    ?: "تعذر إتمام الربط (رمز $code). تأكد من صلاحية الرمز في شاشة المالك."
                return PairResult.Failure(msg)
            }

            val cert = capturedCert ?: return PairResult.Failure("تعذر التحقق من شهادة الخادم.")
            val sha256 = sha256Hex(cert)

            val cookieHeaders = conn.headerFields.entries
                .firstOrNull { it.key.equals("Set-Cookie", ignoreCase = true) }
                ?.value
                .orEmpty()
            val pairCookie = cookieHeaders.firstOrNull { it.startsWith("__Host-sg-mobile=") }
                ?: return PairResult.Failure("لم يُصدر الخادم رمز تعريف لهذا الهاتف.")

            val username = json.optJSONObject("data")?.optString("pairedUsername", "").orEmpty()
            PairResult.Success(
                origin = invite.origin,
                certSha256 = sha256,
                setCookieHeader = pairCookie,
                username = username
            )
        } catch (e: Exception) {
            PairResult.Failure(
                "تعذّر الاتصال بخدمة المحل (${invite.host}:${invite.port}). تأكد من اتصال الهاتف بنفس شبكة المحل وتشغيل البرنامج على الحاسوب."
            )
        } finally {
            conn?.disconnect()
        }
    }
}
