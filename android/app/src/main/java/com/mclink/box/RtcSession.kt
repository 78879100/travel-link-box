package com.mclink.box

import android.content.Context
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * 一条点对点 WebRTC 链路，内部三条数据通道：
 *   ctrl : 可靠有序，房间信息 / 心跳
 *   tcp  : 可靠有序，Java 版 TCP 字节流
 *   udp  : 不可靠无序（不重传），基岩版 UDP 包
 *
 * udp 通道故意关闭重传：RakNet 自己有重传，传输层再重传只会把延迟放大。
 */
class RtcSession(
    private val label: String,
    private val isHost: Boolean,
    private val onFrame: (ch: String, data: ByteArray) -> Unit,
    private val onCandidate: (candidate: String, mid: String) -> Unit,
    private val onChannelOpen: (ch: String) -> Unit,
    private val onConnectionState: (String) -> Unit,
    private val onClosed: () -> Unit
) {
    private var pc: PeerConnection? = null
    private val channels = HashMap<String, DataChannel>()
    private val pendingCandidates = ArrayList<IceCandidate>()
    @Volatile private var remoteSet = false
    @Volatile private var dead = false

    /** 房主：建三条通道并生成 offer */
    fun createOffer(): String? = transact { pc ->
        openChannel(pc, Proto.CH_CTRL, ordered = true)
        openChannel(pc, Proto.CH_TCP, ordered = true)
        openChannel(pc, Proto.CH_UDP, ordered = false)
        val sdp = requestOffer(pc)
        sdp
    }

    /** 玩家：收 offer → 生成 answer */
    fun acceptOffer(remoteSdp: String): String? = transact { pc ->
        setRemote(pc, SessionDescription(SessionDescription.Type.OFFER, remoteSdp))
        requestAnswer(pc)
    }

    /** 房主：收 answer */
    fun acceptAnswer(remoteSdp: String) {
        val pc = pc ?: return
        setRemote(pc, SessionDescription(SessionDescription.Type.ANSWER, remoteSdp))
    }

    fun addCandidate(candidate: String, mid: String) {
        // 部分实现对 mid 为空不容错，给一个兜底值
        val useMid = if (mid.isBlank()) "0" else mid
        val c = IceCandidate(useMid, 0, candidate)
        if (!remoteSet) {
            synchronized(pendingCandidates) { pendingCandidates.add(c) }
            return
        }
        try {
            pc?.addIceCandidate(c)
        } catch (_: Throwable) {
        }
    }

    private fun transact(block: (PeerConnection) -> String?): String? {
        val conn = ensureConnection() ?: return null
        return block(conn)
    }

    private fun ensureConnection(): PeerConnection? {
        if (dead) return null
        pc?.let { return it }
        val cfg = PeerConnection.RTCConfiguration(RtcFactory.iceServers())
        cfg.sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
        cfg.bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
        cfg.iceTransportsType = PeerConnection.IceTransportsType.ALL
        cfg.continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        val created = RtcFactory.get()?.createPeerConnection(cfg, observer) ?: return null
        pc = created
        return created
    }

    private val observer = object : PeerConnection.Observer {
        override fun onSignalingChange(newState: PeerConnection.SignalingState?) {}
        override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState?) {
            val name = newState?.name ?: return
            onConnectionState(name.lowercase())
            if (newState == PeerConnection.IceConnectionState.FAILED ||
                newState == PeerConnection.IceConnectionState.DISCONNECTED ||
                newState == PeerConnection.IceConnectionState.CLOSED
            ) {
                if (!dead) onConnectionState("failed")
            }
        }

        override fun onIceConnectionReceivingChange(receiving: Boolean) {}
        override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState?) {}
        override fun onIceCandidate(candidate: IceCandidate?) {
            if (dead || candidate == null || candidate.sdpMid.isNullOrEmpty() && candidate.sdp.isEmpty()) return
            onCandidate(candidate.sdp, candidate.sdpMid ?: "")
        }

        override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
        override fun onAddStream(stream: MediaStream?) {}
        override fun onRemoveStream(stream: MediaStream?) {}
        override fun onDataChannel(dc: DataChannel?) {
            if (dc != null) attach(dc)
        }

        override fun onRenegotiationNeeded() {}
        override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
    }

    private fun openChannel(pc: PeerConnection, name: String, ordered: Boolean) {
        val init = DataChannel.Init().apply {
            this.ordered = ordered
            if (!ordered) {
                maxRetransmits = 0
                maxRetransmitTimeMs = -1
            }
        }
        val dc = pc.createDataChannel(name, init)
        attach(dc)
    }

    private fun attach(dc: DataChannel) {
        val name = dc.label()
        channels[name] = dc
        dc.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onStateChange() {
                if (dc.state() == DataChannel.State.OPEN) onChannelOpen(name)
            }

            override fun onMessage(buffer: DataChannel.Buffer?) {
                if (dead || buffer == null) return
                val bytes = ByteArray(buffer.data.remaining())
                buffer.data.get(bytes)
                onFrame(name, bytes)
            }
        })
        if (dc.state() == DataChannel.State.OPEN) onChannelOpen(name)
    }

    fun isOpen(ch: String): Boolean = channels[ch]?.state() == DataChannel.State.OPEN

    fun ready(): Boolean = isOpen(Proto.CH_CTRL) && isOpen(Proto.CH_TCP) && isOpen(Proto.CH_UDP)

    fun send(ch: String, data: ByteArray): Boolean {
        if (dead) return false
        val dc = channels[ch] ?: return false
        if (dc.state() != DataChannel.State.OPEN) return false
        return try {
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(data), true))
        } catch (_: Throwable) {
            false
        }
    }

    fun sendFrame(type: Int, id: Int, payload: ByteArray?): Boolean =
        send(Proto.channelOf(type), Proto.encode(type, id, payload))

    fun buffered(ch: String): Long = try {
        channels[ch]?.bufferedAmount() ?: 0L
    } catch (_: Throwable) {
        0L
    }

    fun close() {
        if (dead) return
        dead = true
        channels.values.forEach {
            try {
                it.close()
            } catch (_: Throwable) {
            }
            try {
                it.dispose()
            } catch (_: Throwable) {
            }
        }
        channels.clear()
        try {
            pc?.close()
            pc?.dispose()
        } catch (_: Throwable) {
        }
        pc = null
        onClosed()
    }

    fun markDead() { dead = true }

    /* ---------------- SDP 同步封装 ---------------- */

    private fun requestOffer(pc: PeerConnection): String? {
        val latch = CountDownLatch(1)
        var out: String? = null
        var err: String? = null
        val obs = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                if (sdp != null) {
                    val inner = object : SdpObserver {
                        override fun onCreateSuccess(p: SessionDescription?) {}
                        override fun onSetSuccess() {
                            out = pc.localDescription?.description
                            latch.countDown()
                        }

                        override fun onCreateFailure(e: String?) { err = e; latch.countDown() }
                        override fun onSetFailure(e: String?) { err = e; latch.countDown() }
                    }
                    pc.setLocalDescription(inner, sdp)
                } else {
                    err = "empty sdp"; latch.countDown()
                }
            }

            override fun onSetSuccess() {}
            override fun onCreateFailure(e: String?) { err = e; latch.countDown() }
            override fun onSetFailure(e: String?) { err = e; latch.countDown() }
        }
        pc.createOffer(obs, mediaConstraints())
        latch.await(4, TimeUnit.SECONDS)
        return out ?: err?.let { null }
    }

    private fun requestAnswer(pc: PeerConnection): String? {
        val latch = CountDownLatch(1)
        var out: String? = null
        val obs = object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription?) {
                if (sdp != null) {
                    val inner = object : SdpObserver {
                        override fun onCreateSuccess(p: SessionDescription?) {}
                        override fun onSetSuccess() {
                            out = pc.localDescription?.description
                            latch.countDown()
                        }

                        override fun onCreateFailure(e: String?) { latch.countDown() }
                        override fun onSetFailure(e: String?) { latch.countDown() }
                    }
                    pc.setLocalDescription(inner, sdp)
                } else {
                    latch.countDown()
                }
            }

            override fun onSetSuccess() {}
            override fun onCreateFailure(e: String?) { latch.countDown() }
            override fun onSetFailure(e: String?) { latch.countDown() }
        }
        pc.createAnswer(obs, mediaConstraints())
        latch.await(4, TimeUnit.SECONDS)
        return out
    }

    private fun setRemote(pc: PeerConnection, desc: SessionDescription) {
        try {
            pc.setRemoteDescription(object : SdpObserver {
                override fun onCreateSuccess(p: SessionDescription?) {}
                override fun onSetSuccess() {
                    remoteSet = true
                    val list = synchronized(pendingCandidates) {
                        val l = ArrayList(pendingCandidates); pendingCandidates.clear(); l
                    }
                    list.forEach {
                        try {
                            pc.addIceCandidate(it)
                        } catch (_: Throwable) {
                        }
                    }
                }

                override fun onCreateFailure(e: String?) {}
                override fun onSetFailure(e: String?) {}
            }, desc)
        } catch (_: Throwable) {
        }
    }

    private fun mediaConstraints(): org.webrtc.MediaConstraints = org.webrtc.MediaConstraints()
}

/** 全局 PeerConnectionFactory（整个进程只能初始化一次） */
object RtcFactory {
    @Volatile
    private var factory: PeerConnectionFactory? = null

    @Volatile
    private var initialized = false

    fun init(context: Context) {
        if (initialized) return
        synchronized(this) {
            if (initialized) return
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                    .setEnableInternalTracer(false)
                    .createInitializationOptions()
            )
            initialized = true
        }
    }

    fun get(): PeerConnectionFactory? {
        if (!initialized) return null
        factory?.let { return it }
        synchronized(this) {
            factory?.let { return it }
            val f = PeerConnectionFactory.builder()
                .setOptions(PeerConnectionFactory.Options())
                .createPeerConnectionFactory()
            factory = f
            return f
        }
    }

    fun iceServers(): List<PeerConnection.IceServer> = listOf(
        "stun:stun.l.google.com:19302",
        "stun:stun1.l.google.com:19302",
        "stun:stun.miwifi.com:3478",
        "stun:stun.nextcloud.com:443"
    ).map {
        PeerConnection.IceServer.builder(it).createIceServer()
    }
}
