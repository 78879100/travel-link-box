package com.mclink.box

import android.content.Context
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * 联机引擎（Android 端），与桌面端 Engine 行为一致：
 * 开房 / 加入 / P2P 直连 / 打洞失败自动中继。
 */
class Engine(
    private val ctx: Context,
    private val onUpdate: () -> Unit,
    private val onLogLine: (String) -> Unit
) {
    private val worker = Executors.newSingleThreadExecutor { r -> Thread(r, "mclink-worker").apply { isDaemon = true } }
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile var signalUrl = "ws://127.0.0.1:65300"
    @Volatile var name = "玩家"
    @Volatile var mode = "idle" // idle | host | guest
    @Volatile var status = "idle" // idle | connecting | online | error
    @Volatile var error = ""
    @Volatile var roomCode = ""
    @Volatile var selfId = ""
    @Volatile var hostInfo: JSONObject? = null
    @Volatile var startedAt = 0L
    @Volatile var rttMs = 0.0

    private var hostJava = 25565
    private var hostBedrock = 19132
    private var enableJava = true
    private var enableBedrock = true
    private var motd = ""
    private var guestJava = 25565
    private var guestBedrock = 19132
    private var actualGuest = JSONObject()

    private var signalWs: WebSocket? = null
    private val sessions = ConcurrentHashMap<String, Session>()
    private var guestSession: Session? = null

    private val logs = ArrayDeque<String>()
    private var ticker: Thread? = null
    private var pingThread: Thread? = null
    @Volatile private var closed = true

    /* ---------------- 会话 ---------------- */

    class Session(val remoteId: String, val remoteName: String, val isHost: Boolean) {
        var rtc: RtcSession? = null
        var transport: Transport? = null
        var tcp: TcpTunnel? = null
        var udp: UdpTunnel? = null
        @Volatile var state = "connecting" // connecting | p2p | relay | online | failed | closed
        @Volatile var rtt = 0.0
        @Volatile var up = 0L
        @Volatile var down = 0L
        @Volatile var guestStarted = false
        var relayStarted = false
    }

    private class RtcTransport(private val owner: Session) : Transport {
        override val kind = "p2p"
        override fun isReady() = owner.rtc?.ready() == true
        override fun send(type: Int, id: Int, payload: ByteArray?): Boolean {
            val ok = owner.rtc?.sendFrame(type, id, payload) ?: return false
            if (ok) owner.up += (payload?.size ?: 0).toLong() + 9
            return ok
        }

        override fun sendRaw(bytes: ByteArray) = false
        override fun buffered() = owner.rtc?.buffered(Proto.CH_TCP) ?: 0L
        override fun close() {}
    }

    private class RelayTransport(private val ws: WebSocket, private val owner: Session, private val log: (String) -> Unit) :
        Transport {
        override val kind = "relay"
        @Volatile private var open = false
        override fun isReady() = open
        fun markOpen() {
            open = true
        }

        override fun send(type: Int, id: Int, payload: ByteArray?): Boolean {
            val ok = sendRaw(Proto.encode(type, id, payload))
            if (ok) owner.up += (payload?.size ?: 0).toLong() + 9
            return ok
        }

        override fun sendRaw(bytes: ByteArray): Boolean {
            val ok = ws.send(ByteString.of(*bytes))
            if (!ok) log("中继发送失败")
            return ok
        }

        override fun buffered() = 0L
        override fun close() {
            try {
                ws.close(1000, "bye")
            } catch (_: Throwable) {
            }
        }
    }

    /* ---------------- 生命周期 ---------------- */

    fun start() {
        closed = false
        log("引擎就绪")
    }

    fun stop() {
        closed = true
        leaveInternal(true)
    }

    fun configure(url: String, nickname: String) {
        if (url.isNotBlank()) signalUrl = url.trim()
        if (nickname.isNotBlank()) name = nickname.trim().take(16)
        log("已保存设置：信令 ${signalUrl}")
        onUpdate()
    }

    /* ---------------- 开房 / 加入 ---------------- */

    fun host(javaPort: Int, bedrockPort: Int, enableJava: Boolean, enableBedrock: Boolean, motd: String) {
        if (mode != "idle") leaveInternal(false)
        closed = false
        mode = "host"
        status = "connecting"
        error = ""
        this.hostJava = javaPort
        this.hostBedrock = bedrockPort
        this.enableJava = enableJava
        this.enableBedrock = enableBedrock
        this.motd = motd
        this.guestJava = javaPort
        this.guestBedrock = bedrockPort
        onUpdate()

        worker.execute {
            try {
                connectSignal {
                    sendJson(
                        JSONObject()
                            .put("t", "create")
                            .put("ports", JSONObject().put("java", javaPort).put("bedrock", bedrockPort))
                            .put("enable", JSONObject().put("java", enableJava).put("bedrock", enableBedrock))
                            .put("motd", motd)
                            .put("lan", JSONArray())
                    )
                }
            } catch (e: Throwable) {
                status = "error"
                error = e.message ?: "开房失败"
                log("开房失败：$error")
                onUpdate()
            }
        }
    }

    /** 开房前预检：确认本机游戏已「对局域网开放」，结果以 JSON 字符串回调 */
    fun preflight(javaPort: Int, bedrockPort: Int, enableJava: Boolean, enableBedrock: Boolean, cb: (String) -> Unit) {
        worker.execute {
            val json = try {
                Preflight.check(javaPort, bedrockPort, enableJava, enableBedrock).toString()
            } catch (e: Throwable) {
                ""
            }
            cb(json)
        }
    }

    fun join(code: String, localJava: Int, localBedrock: Int) {
        if (mode != "idle") leaveInternal(false)
        closed = false
        mode = "guest"
        status = "connecting"
        error = ""
        roomCode = code.trim().uppercase()
        guestJava = localJava
        guestBedrock = localBedrock
        onUpdate()

        worker.execute {
            try {
                connectSignal {
                    sendJson(JSONObject().put("t", "join").put("code", roomCode))
                }
            } catch (e: Throwable) {
                status = "error"
                error = e.message ?: "加入失败"
                log("加入失败：$error")
                onUpdate()
            }
        }
    }

    fun leave() = leaveInternal(false)

    private fun leaveInternal(silent: Boolean) {
        sessions.values.forEach { closeSession(it) }
        sessions.clear()
        guestSession?.let { closeSession(it) }
        guestSession = null
        try {
            if (!silent) sendJson(JSONObject().put("t", "leave"))
        } catch (_: Throwable) {
        }
        try {
            signalWs?.close(1000, "leave")
        } catch (_: Throwable) {
        }
        signalWs = null
        mode = "idle"
        status = "idle"
        roomCode = ""
        hostInfo = null
        startedAt = 0L
        rttMs = 0.0
        actualGuest = JSONObject()
        if (!silent) {
            log("已断开会话")
            onUpdate()
        }
    }

    /* ---------------- 信令 ---------------- */

    private fun connectSignal(afterWelcome: () -> Unit) {
        if (signalWs != null) {
            afterWelcome()
            return
        }
        val url = normalizeWs(signalUrl)
        val latch = java.util.concurrent.CountDownLatch(1)
        var err: Throwable? = null
        val req = Request.Builder().url(url).build()
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                signalWs = webSocket
                sendJson(JSONObject().put("t", "hello").put("name", name).put("ver", "1.0.0"))
                latch.countDown()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    handleSignal(JSONObject(text))
                } catch (e: Throwable) {
                    log("信令解析失败：${e.message}")
                }
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {}

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                err = t
                signalWs = null
                latch.countDown()
                if (status != "idle") {
                    status = "error"
                    error = "信令连接失败：${t.message}"
                    log(error)
                    onUpdate()
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (signalWs === webSocket) signalWs = null
            }
        }
        http.newWebSocket(req, listener)
        latch.await(10, TimeUnit.SECONDS)
        err?.let { throw it }
        afterWelcome()
        // 等 welcome 拿到 selfId
        val end = System.currentTimeMillis() + 3000
        while (selfId.isEmpty() && System.currentTimeMillis() < end) Thread.sleep(20)
    }

    private fun normalizeWs(url: String): String {
        var u = url.trim()
        if (u.startsWith("http://")) u = "ws://" + u.removePrefix("http://")
        if (u.startsWith("https://")) u = "wss://" + u.removePrefix("https://")
        if (!u.startsWith("ws://") && !u.startsWith("wss://")) u = "ws://$u"
        return u
    }

    private fun sendJson(obj: JSONObject) {
        signalWs?.send(obj.toString())
    }

    private fun handleSignal(msg: JSONObject) {
        when (msg.optString("t")) {
            "welcome" -> {
                selfId = msg.optString("id")
                onUpdate()
            }

            "room" -> {
                roomCode = msg.optString("code")
                status = "online"
                startedAt = System.currentTimeMillis()
                log("房间已创建：$roomCode")
                startTimers()
                onUpdate()
            }

            "joined" -> {
                val host = msg.optJSONObject("host") ?: JSONObject()
                hostInfo = host
                status = "online"
                startedAt = System.currentTimeMillis()
                enableJava = host.optJSONObject("enable")?.optBoolean("java", true) ?: true
                enableBedrock = host.optJSONObject("enable")?.optBoolean("bedrock", true) ?: true
                log("已加入房间 $roomCode，房主 ${host.optString("name")}")
                startTimers()
                val s = Session(host.optString("id"), host.optString("name", "房主"), false)
                guestSession = s
                onUpdate()
            }

            "peer-join" -> {
                if (mode != "host") return
                val peer = msg.optJSONObject("peer") ?: return
                val id = peer.optString("id")
                if (id.isEmpty() || sessions.containsKey(id)) return
                log("玩家 ${peer.optString("name")} 加入房间")
                startHostSession(id, peer.optString("name", "玩家"))
            }

            "peer-left" -> {
                val id = msg.optString("id")
                sessions.remove(id)?.let {
                    closeSession(it)
                    log("玩家 ${it.remoteName} 已离开")
                }
                onUpdate()
            }

            "sig" -> onSignal(msg.optString("from"), msg.optJSONObject("data"))

            "error" -> {
                status = "error"
                error = msg.optString("msg")
                log("服务器提示：$error")
                onUpdate()
            }
        }
    }

    private fun onSignal(from: String, data: JSONObject?) {
        if (data == null) return
        val type = data.optString("type")
        when (type) {
            "offer" -> {
                if (mode != "guest") return
                val s = guestSession ?: Session(from, "房主", false).also { guestSession = it }
                worker.execute { acceptOffer(s, data.optString("sdp")) }
            }

            "answer" -> {
                val s = sessions[from] ?: return
                s.rtc?.acceptAnswer(data.optString("sdp"))
            }

            "cand" -> {
                val s = if (mode == "guest") guestSession else sessions[from]
                s?.rtc?.addCandidate(data.optString("candidate"), data.optString("mid"))
            }
        }
    }

    /* ---------------- P2P ---------------- */

    private fun newRtc(s: Session): RtcSession {
        lateinit var rtc: RtcSession
        rtc = RtcSession(
            label = (if (s.isHost) "host-" else "guest-") + s.remoteId.take(6),
            isHost = s.isHost,
            onFrame = { _, bytes -> onFrame(s, bytes) },
            onCandidate = { cand, mid ->
                sendJson(
                    JSONObject().put("t", "sig").put("to", s.remoteId)
                        .put("data", JSONObject().put("type", "cand").put("candidate", cand).put("mid", mid))
                )
            },
            onChannelOpen = { checkReady(s) },
            onConnectionState = { st ->
                if (st == "connected") {
                    s.state = "p2p"
                }
                if (st == "failed" && !s.relayStarted) fallbackRelay(s)
                onUpdate()
            },
            onClosed = { }
        )
        s.rtc = rtc
        return rtc
    }

    private fun startHostSession(peerId: String, peerName: String) {
        val s = Session(peerId, peerName, true)
        sessions[peerId] = s
        worker.execute {
            try {
                val rtc = newRtc(s)
                val offer = rtc.createOffer()
                if (offer.isNullOrEmpty()) {
                    log("生成 offer 失败")
                    return@execute
                }
                sendJson(
                    JSONObject().put("t", "sig").put("to", peerId)
                        .put("data", JSONObject().put("type", "offer").put("sdp", offer))
                )
                log("已向 $peerName 发起 P2P 协商")
                scheduleP2pTimeout(s)
            } catch (e: Throwable) {
                log("向 $peerName 发起连接失败：${e.message}")
            }
        }
    }

    private fun acceptOffer(s: Session, sdp: String) {
        try {
            val rtc = newRtc(s)
            val answer = rtc.acceptOffer(sdp)
            if (answer.isNullOrEmpty()) {
                log("生成 answer 失败")
                return
            }
            sendJson(
                JSONObject().put("t", "sig").put("to", s.remoteId)
                    .put("data", JSONObject().put("type", "answer").put("sdp", answer))
            )
            scheduleP2pTimeout(s)
        } catch (e: Throwable) {
            log("应答失败：${e.message}")
        }
    }

    private fun scheduleP2pTimeout(s: Session) {
        Thread {
            Thread.sleep(9000)
            if (s.state == "connecting" && !s.relayStarted && !closed) {
                log("P2P 打洞超时，切换到服务器中继")
                fallbackRelay(s)
            }
        }.apply { isDaemon = true }.start()
    }

    private fun fallbackRelay(s: Session) {
        if (s.relayStarted) return
        s.relayStarted = true
        val relayWsUrl = buildRelayUrl(s)
        log("正在通过服务器中继建立连接…")
        val holder = arrayOfNulls<RelayTransport>(1)
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val rt = holder[0] ?: return
                rt.markOpen()
                log("中继连接已建立")
                s.rtc?.let { it.markDead(); it.close() }
                s.rtc = null
                s.tcp?.close(); s.udp?.close()
                s.tcp = null; s.udp = null
                s.guestStarted = false
                s.transport = rt
                checkReady(s, forceRelay = true)
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                onFrame(s, bytes.toByteArray())
            }

            override fun onMessage(webSocket: WebSocket, text: String) {}

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                log("中继连接失败：${t.message}")
                s.state = "failed"
                onUpdate()
            }
        }
        val ws = http.newWebSocket(Request.Builder().url(relayWsUrl).build(), listener)
        holder[0] = RelayTransport(ws, s, ::log)
    }

    private fun buildRelayUrl(s: Session): String {
        val base = normalizeWs(signalUrl).removeSuffix("/")
        val peer = if (s.isHost) s.remoteId else selfId
        val role = if (s.isHost) "host" else "guest"
        return "$base/relay?code=$roomCode&peer=$peer&role=$role"
    }

    /* ---------------- 传输就绪 ---------------- */

    private fun checkReady(s: Session, forceRelay: Boolean = false) {
        val t = s.transport
        val ready = when {
            forceRelay -> (t is RelayTransport) && t.isReady()
            else -> {
                if (s.rtc?.ready() == true && s.transport == null) {
                    s.transport = RtcTransport(s)
                }
                (t is RelayTransport && t.isReady()) || (s.rtc?.ready() == true)
            }
        }
        if (!ready) return
        if (s.transport == null) s.transport = RtcTransport(s)
        if (s.state != "online") {
            s.state = if (s.transport?.kind == "p2p") "p2p" else "relay"
            log("与 ${s.remoteName} 建立${if (s.transport?.kind == "p2p") " P2P 直连" else "服务器中继"}通道")
        }
        if (s.isHost) startHostTunnels(s) else waitInfo(s)
        onUpdate()
    }

    private fun startHostTunnels(s: Session) {
        val t = s.transport ?: return
        if (enableJava && s.tcp == null) {
            s.tcp = TcpTunnel("host", t, hostJava, ::log)
        }
        if (enableBedrock && s.udp == null) {
            s.udp = UdpTunnel("host", t, hostBedrock, ::log)
        }
        t.send(Proto.T_INFO, 0, infoJson().toByteArray(Charsets.UTF_8))
        s.state = "online"
    }

    private fun infoJson(): String = JSONObject()
        .put("name", name)
        .put("javaPort", hostJava)
        .put("bedrockPort", hostBedrock)
        .put("enable", JSONObject().put("java", enableJava).put("bedrock", enableBedrock))
        .put("motd", motd)
        .toString()

    private fun waitInfo(s: Session) {
        // 玩家的隧道在收到房主 INFO 后启动
        if (!s.guestStarted) s.state = "connecting"
    }

    private fun startGuestTunnels(s: Session) {
        if (s.guestStarted) return
        val t = s.transport ?: return
        s.guestStarted = true
        if (enableJava && s.tcp == null) {
            val tunnel = TcpTunnel("guest", t, 25565, ::log)
            s.tcp = tunnel
            thread(name = "guest-tcp", isDaemon = true) {
                try {
                    val p = try {
                        tunnel.listen(guestJava)
                    } catch (_: Throwable) {
                        tunnel.listen(0)
                    }
                    actualGuest.put("java", p)
                    log("Java 代理已就绪 127.0.0.1:$p")
                    onUpdate()
                } catch (e: Throwable) {
                    log("Java 代理端口监听失败：${e.message}")
                }
            }
        }
        if (enableBedrock && s.udp == null) {
            val tunnel = UdpTunnel("guest", t, 19132, ::log)
            s.udp = tunnel
            thread(name = "guest-udp", isDaemon = true) {
                try {
                    val p = try {
                        tunnel.listen(guestBedrock)
                    } catch (_: Throwable) {
                        tunnel.listen(0)
                    }
                    actualGuest.put("bedrock", p)
                    log("基岩代理已就绪 127.0.0.1:$p")
                    onUpdate()
                } catch (e: Throwable) {
                    log("基岩代理端口监听失败：${e.message}")
                }
            }
        }
        s.state = "online"
        onUpdate()
    }

    /* ---------------- 帧处理 ---------------- */

    private fun onFrame(s: Session, bytes: ByteArray) {
        val parsed = Proto.parse(bytes) ?: return
        val (type, id, payload) = parsed
        s.down += payload.size.toLong() + 9
        when (type) {
            Proto.T_INFO -> {
                try {
                    val info = JSONObject(String(payload, Charsets.UTF_8))
                    hostInfo = info
                    enableJava = info.optJSONObject("enable")?.optBoolean("java", true) ?: true
                    enableBedrock = info.optJSONObject("enable")?.optBoolean("bedrock", true) ?: true
                } catch (_: Throwable) {
                }
                startGuestTunnels(s)
            }

            Proto.T_PING -> s.transport?.send(Proto.T_PONG, 0, payload)

            Proto.T_PONG -> {
                val ts = Proto.readTimestamp(payload)
                if (ts > 0) {
                    s.rtt = (System.currentTimeMillis() - ts).toDouble().coerceAtLeast(1.0)
                    rttMs = s.rtt
                }
            }

            else -> {
                s.tcp?.handle(type, id, payload)
                s.udp?.handle(type, id, payload)
            }
        }
    }

    /* ---------------- 定时器 ---------------- */

    private fun startTimers() {
        if (ticker == null) {
            ticker = Thread {
                try {
                    while (!closed) {
                        Thread.sleep(1000)
                        onUpdate()
                    }
                } catch (_: Throwable) {
                } finally {
                    ticker = null
                }
            }.apply { isDaemon = true }.also { it.start() }
        }
        if (pingThread == null) {
            pingThread = Thread {
                try {
                    while (!closed) {
                        Thread.sleep(2000)
                        val list = if (mode == "guest") listOfNotNull(guestSession) else sessions.values.toList()
                        for (s in list) {
                            val t = s.transport ?: continue
                            if (!t.isReady()) continue
                            val payload = java.nio.ByteBuffer.allocate(8).putLong(System.currentTimeMillis()).array()
                            t.send(Proto.T_PING, 0, payload)
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    pingThread = null
                }
            }.apply { isDaemon = true }.also { it.start() }
        }
    }

    private fun closeSession(s: Session) {
        s.state = "closed"
        s.tcp?.close()
        s.udp?.close()
        s.tcp = null
        s.udp = null
        s.transport?.close()
        s.rtc?.let { it.markDead(); it.close() }
        s.rtc = null
        s.transport = null
    }

    /* ---------------- 状态快照 ---------------- */

    fun snapshot(): String {
        val root = JSONObject()
        root.put("mode", mode)
        root.put("status", status)
        root.put("error", error)
        root.put("code", roomCode)
        root.put("self", JSONObject().put("name", name).put("id", selfId))
        root.put("signal", signalUrl)
        hostInfo?.let { root.put("host", it) }
        root.put(
            "guest",
            JSONObject().put("java", actualGuest.optInt("java", guestJava)).put("bedrock", actualGuest.optInt("bedrock", guestBedrock))
        )
        val peers = JSONArray()
        val list = if (mode == "guest") listOfNotNull(guestSession) else sessions.values.toList()
        var up = 0L
        var down = 0L
        var rttSum = 0.0
        var rttCount = 0
        for (s in list) {
            peers.put(
                JSONObject()
                    .put("name", s.remoteName)
                    .put("state", s.state)
                    .put("mode", s.transport?.kind ?: "none")
                    .put("rtt", s.rtt)
                    .put("up", s.up)
                    .put("down", s.down)
            )
            up += s.up
            down += s.down
            if (s.rtt > 0) {
                rttSum += s.rtt
                rttCount++
            }
        }
        root.put("peers", peers)
        root.put(
            "net",
            JSONObject()
                .put("up", up)
                .put("down", down)
                .put("rtt", if (rttCount > 0) rttSum / rttCount else 0.0)
                .put("elapsed", if (startedAt > 0) (System.currentTimeMillis() - startedAt) / 1000 else 0)
        )
        synchronized(logs) {
            val arr = JSONArray()
            logs.forEach { arr.put(it) }
            root.put("logs", arr)
        }
        root.put("enable", JSONObject().put("java", enableJava).put("bedrock", enableBedrock))
        return root.toString()
    }

    private fun log(line: String) {
        val stamp = String.format(
            "%02d:%02d:%02d",
            (System.currentTimeMillis() / 3600000 % 24).toInt(),
            (System.currentTimeMillis() / 60000 % 60).toInt(),
            (System.currentTimeMillis() / 1000 % 60).toInt()
        )
        val entry = "[$stamp] $line"
        synchronized(logs) {
            logs.addLast(entry)
            while (logs.size > 60) logs.removeFirst()
        }
        onLogLine(entry)
    }
}
