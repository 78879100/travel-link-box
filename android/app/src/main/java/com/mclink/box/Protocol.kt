package com.mclink.box

import java.nio.ByteBuffer

/**
 * 隧道帧格式，与桌面端 src/core/framing.js 完全一致。
 *
 *   0      : type (u8)
 *   1..4   : streamId (u32 BE)
 *   5..8   : length (u32 BE)
 *   9..    : payload
 *
 * 只用 9 字节头，8KB 负载时开销约 0.1%，避免 JSON 序列化带来的额外延迟。
 */
object Proto {
    const val T_DATA = 1
    const val T_OPEN = 2
    const val T_CLOSE = 3
    const val T_UDP = 4
    const val T_PING = 5
    const val T_PONG = 6
    const val T_INFO = 7

    const val HEADER = 9
    const val CHUNK = 8192
    const val HIGH_WATER = 1024 * 1024
    const val LOW_WATER = 256 * 1024
    const val MAX_STREAMS = 256

    const val CH_CTRL = "ctrl"
    const val CH_TCP = "tcp"
    const val CH_UDP = "udp"

    fun encode(type: Int, id: Int, payload: ByteArray?): ByteArray {
        val len = payload?.size ?: 0
        val buf = ByteBuffer.allocate(HEADER + len)
        buf.put(type.toByte())
        buf.putInt(id)
        buf.putInt(len)
        if (len > 0) buf.put(payload)
        return buf.array()
    }

    fun infoFrame(json: String): ByteArray =
        encode(T_INFO, 0, json.toByteArray(Charsets.UTF_8))

    fun parse(frame: ByteArray): Triple<Int, Int, ByteArray>? {
        if (frame.size < HEADER) return null
        val bb = ByteBuffer.wrap(frame)
        val type = bb.get().toInt() and 0xFF
        val id = bb.int
        val len = bb.int
        if (len < 0 || frame.size < HEADER + len) return null
        val payload = ByteArray(len)
        bb.get(payload)
        return Triple(type, id, payload)
    }

    fun channelOf(type: Int): String = when (type) {
        T_UDP -> CH_UDP
        T_PING, T_PONG, T_INFO -> CH_CTRL
        else -> CH_TCP
    }

    fun keepAliveFrame(now: Long): ByteArray {
        val buf = ByteBuffer.allocate(8)
        buf.putLong(now)
        return encode(T_PING, 0, buf.array())
    }

    fun readTimestamp(payload: ByteArray): Long {
        if (payload.size < 8) return 0L
        return ByteBuffer.wrap(payload).long
    }
}
