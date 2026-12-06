package com.mclink.box

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/** 传输层抽象：P2P 直连或服务器中继，上层隧道不关心差别 */
interface Transport {
    val kind: String
    fun isReady(): Boolean
    fun send(type: Int, id: Int, payload: ByteArray?): Boolean
    fun sendRaw(bytes: ByteArray): Boolean
    fun buffered(): Long
    fun close()
}

/** Java 版 TCP 隧道（多路复用），语义与桌面端 tcp-tunnel.js 一致 */
class TcpTunnel(
    private val side: String, // host | guest
    private val transport: Transport,
    private val targetPort: Int = 25565,
    private val log: (String) -> Unit,
    private val onStreamOpen: () -> Unit = {}
) {
    private val streams = ConcurrentHashMap<Int, Socket>()
    private var server: ServerSocket? = null
    private var nextId = 1
    @Volatile private var closed = false

    fun listen(port: Int, host: String = "127.0.0.1"): Int {
        val ss = ServerSocket()
        ss.reuseAddress = true
        ss.bind(InetSocketAddress(host, port))
        server = ss
        thread(name = "tcp-accept", isDaemon = true) {
            while (!closed) {
                try {
                    val sock = ss.accept()
                    onGuestSocket(sock)
                } catch (_: Throwable) {
                    if (closed) break
                }
            }
        }
        return ss.localPort
    }

    private fun allocId(): Int {
        var guard = 0
        while (guard++ < 4096) {
            val id = nextId
            nextId = if (nextId >= Int.MAX_VALUE) 2 else nextId + 1
            if (!streams.containsKey(id)) return id
        }
        return 1
    }

    private fun onGuestSocket(sock: Socket) {
        val id = allocId()
        streams[id] = sock
        transport.send(Proto.T_OPEN, id, null)
        onStreamOpen()
        pump(sock, id)
    }

    private fun pump(sock: Socket, id: Int) {
        thread(name = "tcp-rx-$id", isDaemon = true) {
            try {
                sock.tcpNoDelay = true
                val input = sock.getInputStream()
                val buf = ByteArray(Proto.CHUNK)
                while (!closed) {
                    val n = input.read(buf)
                    if (n < 0) break
                    if (n == 0) continue
                    waitBackpressure()
                    transport.send(Proto.T_DATA, id, buf.copyOfRange(0, n))
                }
            } catch (_: Throwable) {
            } finally {
                streams.remove(id)
                transport.send(Proto.T_CLOSE, id, null)
                try {
                    sock.close()
                } catch (_: Throwable) {
                }
            }
        }
    }

    private fun waitBackpressure() {
        var guard = 0
        while (transport.buffered() > Proto.HIGH_WATER && guard++ < 200) {
            Thread.sleep(8)
        }
    }

    fun handle(type: Int, id: Int, payload: ByteArray) {
        when (type) {
            Proto.T_OPEN -> onRemoteOpen(id)
            Proto.T_DATA -> {
                val sock = streams[id]
                if (sock != null && sock.isConnected) {
                    try {
                        waitBackpressure()
                        sock.getOutputStream().write(payload)
                        sock.getOutputStream().flush()
                    } catch (_: Throwable) {
                        streams.remove(id)
                    }
                }
            }
            Proto.T_CLOSE -> {
                val sock = streams.remove(id)
                if (sock != null) {
                    try {
                        sock.close()
                    } catch (_: Throwable) {
                    }
                }
            }
        }
    }

    private fun onRemoteOpen(id: Int) {
        if (side != "host") return
        if (streams.size > Proto.MAX_STREAMS) {
            transport.send(Proto.T_CLOSE, id, null)
            return
        }
        try {
            val sock = Socket()
            sock.tcpNoDelay = true
            sock.connect(InetSocketAddress("127.0.0.1", targetPort), 5000)
            streams[id] = sock
            onStreamOpen()
            pump(sock, id)
        } catch (e: Throwable) {
            log("连接本机服务器 ${targetPort} 失败：${e.message}")
            transport.send(Proto.T_CLOSE, id, null)
        }
    }

    fun close() {
        if (closed) return
        closed = true
        streams.values.forEach {
            try {
                it.close()
            } catch (_: Throwable) {
            }
        }
        streams.clear()
        try {
            server?.close()
        } catch (_: Throwable) {
        }
        server = null
    }
}

/** 基岩版 UDP 隧道，语义与桌面端 udp-tunnel.js 一致 */
class UdpTunnel(
    private val side: String,
    private val transport: Transport,
    private val targetPort: Int = 19132,
    private val log: (String) -> Unit
) {
    private class Client(val id: Int, val key: String, var last: Long, val sock: DatagramSocket? = null)

    private val byId = ConcurrentHashMap<Int, Client>()
    private val byKey = ConcurrentHashMap<String, Int>()
    private var socket: DatagramSocket? = null
    private var nextId = 1
    @Volatile private var closed = false

    fun listen(port: Int, host: String = "127.0.0.1"): Int {
        val ds = DatagramSocket(null)
        ds.reuseAddress = true
        ds.bind(InetSocketAddress(InetAddress.getByName(host), port))
        socket = ds
        thread(name = "udp-rx", isDaemon = true) {
            val buf = ByteArray(4096)
            while (!closed) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    ds.receive(pkt)
                    val data = buf.copyOfRange(0, pkt.length)
                    val key = "${pkt.address.hostAddress}:${pkt.port}"
                    var id = byKey[key]
                    if (id == null) {
                        id = allocId()
                        byKey[key] = id
                        byId[id] = Client(id, key, System.currentTimeMillis())
                    }
                    byId[id]?.last = System.currentTimeMillis()
                    transport.send(Proto.T_UDP, id!!, data)
                } catch (_: Throwable) {
                    if (closed) break
                }
            }
        }
        return ds.localPort
    }

    private fun allocId(): Int {
        var guard = 0
        while (guard++ < 2048) {
            val id = nextId
            nextId = if (nextId >= Int.MAX_VALUE) 2 else nextId + 1
            if (!byId.containsKey(id)) return id
        }
        return 1
    }

    fun handle(type: Int, id: Int, payload: ByteArray) {
        if (type != Proto.T_UDP) return
        if (side == "guest") {
            val client = byId[id] ?: return
            val target = client.key.split(":")
            val ds = socket ?: return
            try {
                val addr = InetAddress.getByName(target[0])
                val portNum = target[1].toInt()
                ds.send(DatagramPacket(payload, payload.size, addr, portNum))
                client.last = System.currentTimeMillis()
            } catch (_: Throwable) {
            }
            return
        }

        // 房主：每个玩家独立 socket，保证游戏服务器回包能找到来源
        var client = byId[id]
        if (client == null) {
            val ds = DatagramSocket()
            client = Client(id, "", System.currentTimeMillis(), ds)
            byId[id] = client
            thread(name = "udp-up-$id", isDaemon = true) {
                val buf = ByteArray(4096)
                while (!closed) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        ds.receive(pkt)
                        byId[id]?.last = System.currentTimeMillis()
                        transport.send(Proto.T_UDP, id, buf.copyOfRange(0, pkt.length))
                    } catch (_: Throwable) {
                        if (closed) break
                    }
                }
            }
        }
        client.last = System.currentTimeMillis()
        try {
            client.sock?.send(
                DatagramPacket(payload, payload.size, InetAddress.getByName("127.0.0.1"), targetPort)
            )
        } catch (_: Throwable) {
        }
    }

    fun clientCount(): Int = byId.size

    fun close() {
        if (closed) return
        closed = true
        byId.values.forEach {
            try {
                it.sock?.close()
            } catch (_: Throwable) {
            }
        }
        byId.clear()
        byKey.clear()
        try {
            socket?.close()
        } catch (_: Throwable) {
        }
        socket = null
    }
}
