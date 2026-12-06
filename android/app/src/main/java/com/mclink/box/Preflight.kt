package com.mclink.box

import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket

/**
 * 开房前预检：手机本机上游戏是否已经「对局域网开放」。
 *
 * Java 版：对 127.0.0.1:端口 做 TCP 握手，能连上说明有服务在监听。
 * 基岩版：发 RakNet UnconnectedPing（0x01 + magic），能收到 0x1c 回包才算真的开了。
 */
object Preflight {

    private const val JAVA_TIMEOUT = 800
    private const val BEDROCK_TIMEOUT = 900

    fun check(javaPort: Int, bedrockPort: Int, javaOn: Boolean, bedrockOn: Boolean): JSONObject {
        val editions = JSONObject()
        val found = JSONArray()
        val lacking = JSONArray()

        var javaOk = false
        var javaInfo: JSONObject? = null
        if (javaOn) {
            javaInfo = pingJava(javaPort)
            javaOk = javaInfo != null
        }
        editions.put("java", edition(javaOn, javaPort, javaOk, javaInfo))

        var bedrockOk = false
        var bedrockInfo: JSONObject? = null
        if (bedrockOn) {
            bedrockInfo = pingBedrock(bedrockPort)
            bedrockOk = bedrockInfo != null
        }
        editions.put("bedrock", edition(bedrockOn, bedrockPort, bedrockOk, bedrockInfo))

        if (javaOn) {
            if (javaOk) found.put(JSONObject().put("edition", "java").put("port", javaPort).put("info", javaInfo))
            else lacking.put("java")
        }
        if (bedrockOn) {
            if (bedrockOk) found.put(JSONObject().put("edition", "bedrock").put("port", bedrockPort).put("info", bedrockInfo))
            else lacking.put("bedrock")
        }

        val ready = (if (javaOn || bedrockOn) lacking.length() == 0 else false)
        return JSONObject()
            .put("ready", ready)
            .put("checkedAt", System.currentTimeMillis())
            .put("editions", editions)
            .put("found", found)
            .put("lacking", lacking)
            .put("suggestion", JSONObject())
            .put("hint", if (ready) "" else "没有检测到已开放的世界")
    }

    private fun edition(enabled: Boolean, port: Int, ok: Boolean, info: JSONObject?): JSONObject =
        JSONObject()
            .put("enabled", enabled)
            .put("ok", ok)
            .put("port", port)
            .put("info", info ?: JSONObject.NULL)

    /** Java 版：TCP 连通性探测 */
    private fun pingJava(port: Int): JSONObject? {
        if (port <= 0 || port > 65535) return null
        val socket = Socket()
        return try {
            socket.connect(InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), JAVA_TIMEOUT)
            socket.soTimeout = JAVA_TIMEOUT
            JSONObject()
                .put("edition", "java")
                .put("port", port)
                .put("motd", "")
                .put("version", "")
                .put("online", 0)
                .put("max", 0)
        } catch (_: Throwable) {
            null
        } finally {
            try { socket.close() } catch (_: Throwable) {}
        }
    }

    /** 基岩版：RakNet UnconnectedPing */
    private fun pingBedrock(port: Int): JSONObject? {
        if (port <= 0 || port > 65535) return null
        val magic = byteArrayOf(
            0x00, 0xFF.toByte(), 0xFF.toByte(), 0x00,
            0xFE.toByte(), 0xFE.toByte(), 0xFE.toByte(), 0xFE.toByte(),
            0xFD.toByte(), 0xFD.toByte(), 0xFD.toByte(), 0xFD.toByte(),
            0x12, 0x34, 0x56, 0x78
        )
        val ping = ByteArray(33)
        ping[0] = 0x01
        System.arraycopy(magic, 0, ping, 9, magic.size)
        ping[29] = 0x4D
        ping[30] = 0x43
        ping[31] = 0x4C
        ping[32] = 0x4B

        var socket: DatagramSocket? = null
        return try {
            socket = DatagramSocket()
            socket.soTimeout = BEDROCK_TIMEOUT
            val addr = InetAddress.getByName("127.0.0.1")
            socket.send(DatagramPacket(ping, ping.size, addr, port))
            val buf = ByteArray(2048)
            val reply = DatagramPacket(buf, buf.size)
            socket.receive(reply)
            if (reply.length < 34 || buf[0] != 0x1C.toByte()) return null
            val payload = String(buf, 33, reply.length - 33, Charsets.UTF_8)
            val parts = payload.split(";")
            JSONObject()
                .put("edition", "bedrock")
                .put("port", port)
                .put("motd", parts.getOrNull(1) ?: "")
                .put("version", parts.getOrNull(3) ?: "")
                .put("protocol", (parts.getOrNull(2) ?: "0").toIntOrNull() ?: 0)
                .put("online", (parts.getOrNull(4) ?: "0").toIntOrNull() ?: 0)
                .put("max", (parts.getOrNull(5) ?: "0").toIntOrNull() ?: 0)
                .put("levelName", parts.getOrNull(7) ?: "")
        } catch (_: Throwable) {
            null
        } finally {
            try { socket?.close() } catch (_: Throwable) {}
        }
    }
}
