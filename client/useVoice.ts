import { useCallback, useEffect, useRef, useState } from 'react'
import { Device, type types } from 'mediasoup-client'

/** Voice is disabled on localhost/dev by default (mic + a remote SFU make local
 *  testing pointless, and you usually don't want dev tabs grabbing the mic).
 *  Drop this guard if you run an SFU locally. */
export const VOICE_AVAILABLE =
  typeof location !== 'undefined' &&
  !['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(location.hostname)

/** iOS/Android: hide the in-app volume slider and rely on the hardware buttons.
 *  iOS ignores `audio.volume` entirely, and on mobile the system volume is the
 *  natural control. (Includes iPadOS, which reports a Mac UA + touch points.) */
export const IS_MOBILE =
  typeof navigator !== 'undefined' &&
  (/iphone|ipad|ipod|android/i.test(navigator.userAgent) ||
    (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1))

interface VoiceDeps {
  /** True when voice is enabled for this room (your app decides). When this flips
   *  from true→false while joined, the hook leaves automatically. */
  enabled: boolean
  /** Ask YOUR server for an SFU admission token. Return the SFU's control-WS URL
   *  (wss://voice.example.com/ws) and the minted token. */
  requestVoiceToken: () => Promise<{ url: string; token: string }>
  /** Relay this user's mute state to the room (e.g. to drive a mic-off badge).
   *  No-op if you don't surface mute state to peers. */
  onMuteChange: (muted: boolean) => void
}

export interface VoiceHandle {
  available: boolean
  joined: boolean
  joining: boolean
  muted: boolean
  /** Output volume 0..1 (applied to all incoming voice). */
  volume: number
  error: string | null
  join: () => void
  leave: () => void
  toggleMute: () => void
  setVolume: (v: number) => void
}

/** Drives the client side of voice: connects a control WS to the SFU, publishes
 *  the mic, consumes peers, and exposes mute + output-volume controls. Media is
 *  WebRTC (mediasoup-client); this hook only signals over the SFU WS. */
export function useVoice({ enabled, requestVoiceToken, onMuteChange }: VoiceDeps): VoiceHandle {
  const [joined, setJoined] = useState(false)
  const [joining, setJoining] = useState(false)
  const [muted, setMuted] = useState(false)
  const [volume, setVolumeState] = useState(IS_MOBILE ? 1 : 0.5)
  const [error, setError] = useState<string | null>(null)

  const ws = useRef<WebSocket | null>(null)
  const device = useRef<Device | null>(null)
  const sendTransport = useRef<types.Transport | null>(null)
  const recvTransport = useRef<types.Transport | null>(null)
  const micProducer = useRef<{ pause: () => void; resume: () => void; track: MediaStreamTrack | null } | null>(null)
  const micStream = useRef<MediaStream | null>(null)
  // playerId -> <audio> element playing that peer (for volume + cleanup).
  const audioEls = useRef(new Map<string, HTMLAudioElement>())
  const rpcWaiters = useRef(new Map<number, (r: unknown) => void>())
  const rid = useRef(1)
  const volumeRef = useRef(IS_MOBILE ? 1 : 0.5)
  // VAD noise gate: analyse the mic level and only transmit while speaking.
  const vadCtx = useRef<AudioContext | null>(null)
  const vadTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const vadMonitor = useRef<MediaStreamTrack | null>(null) // clone analysed by the gate
  const mutedRef = useRef(false) // manual mute, read inside the VAD loop

  const rpc = useCallback(<T = unknown>(action: string, payload?: unknown): Promise<T> => {
    return new Promise((resolve) => {
      const id = rid.current++
      rpcWaiters.current.set(id, (r) => resolve(r as T))
      ws.current?.send(JSON.stringify({ id, action, payload }))
    })
  }, [])

  // Noise gate: open the mic only when the input level crosses a speech
  // threshold, with a short hold so word-endings aren't clipped. Gates locally
  // via track.enabled (no SFU signalling). SAFETY: if the analyser context isn't
  // running, don't gate at all — audio flows (unless manually muted).
  const startVad = useCallback((stream: MediaStream) => {
    try {
      const AC =
        window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!AC) return
      const ctx = new AC()
      vadCtx.current = ctx
      void ctx.resume() // join is a user gesture → allowed
      const track = stream.getAudioTracks()[0]
      if (!track) return
      // Analyse a CLONE of the mic (its own enabled state, always on). Analysing
      // the SAME track we gate deadlocks: closing the gate silences the track, so
      // the detector never sees speech to reopen → audio gone entirely.
      const monitor = track.clone()
      vadMonitor.current = monitor
      const source = ctx.createMediaStreamSource(new MediaStream([monitor]))
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 512
      source.connect(analyser)
      const buf = new Float32Array(analyser.fftSize)
      const OPEN = 0.05 // RMS to open the gate (tuned for speech vs room noise)
      const HOLD_MS = 250 // keep open this long after the last over-threshold sample
      let openUntil = 0
      vadTimer.current = setInterval(() => {
        if (!track) return
        if (ctx.state !== 'running') {
          void ctx.resume()
          track.enabled = !mutedRef.current // analyser idle → don't gate
          return
        }
        analyser.getFloatTimeDomainData(buf)
        let sum = 0
        for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!
        const rms = Math.sqrt(sum / buf.length)
        const now = performance.now()
        if (rms > OPEN) openUntil = now + HOLD_MS
        track.enabled = !mutedRef.current && now < openUntil
      }, 50)
    } catch {
      /* VAD unavailable → leave the track always on */
    }
  }, [])

  const teardown = useCallback(() => {
    if (vadTimer.current) {
      clearInterval(vadTimer.current)
      vadTimer.current = null
    }
    try {
      vadCtx.current?.close()
    } catch {
      /* ignore */
    }
    vadCtx.current = null
    try {
      vadMonitor.current?.stop()
    } catch {
      /* ignore */
    }
    vadMonitor.current = null
    try {
      micStream.current?.getTracks().forEach((t) => t.stop())
    } catch {
      /* ignore */
    }
    for (const el of audioEls.current.values()) {
      el.srcObject = null
      el.remove()
    }
    audioEls.current.clear()
    try {
      sendTransport.current?.close()
      recvTransport.current?.close()
    } catch {
      /* ignore */
    }
    ws.current?.close()
    ws.current = null
    device.current = null
    sendTransport.current = null
    recvTransport.current = null
    micProducer.current = null
    micStream.current = null
    rpcWaiters.current.clear()
  }, [])

  const consume = useCallback(
    async (producerId: string, playerId: string) => {
      const recv = recvTransport.current
      const dev = device.current
      if (!recv || !dev) return
      const params = await rpc<{ id: string; producerId: string; kind: 'audio'; rtpParameters: unknown; error?: string }>(
        'consume',
        { transportId: recv.id, producerId, rtpCapabilities: dev.rtpCapabilities },
      )
      if (params.error) return
      const consumer = await recv.consume({
        id: params.id,
        producerId: params.producerId,
        kind: params.kind,
        rtpParameters: params.rtpParameters as never,
      })
      const el = document.createElement('audio')
      el.srcObject = new MediaStream([consumer.track])
      el.autoplay = true
      ;(el as HTMLAudioElement & { playsInline: boolean }).playsInline = true
      el.volume = volumeRef.current
      document.body.appendChild(el)
      audioEls.current.set(playerId, el)
      el.play().catch(() => setError('tap the page to enable audio'))
    },
    [rpc],
  )

  const join = useCallback(async () => {
    if (joining || joined || !VOICE_AVAILABLE) return
    setJoining(true)
    setError(null)
    try {
      // Grab the mic FIRST, while still in the user gesture (the toggle / Join
      // tap). iOS Safari refuses getUserMedia once an await (the token round-trip)
      // has broken the gesture context.
      // Built-in DSP for a cleaner voice. `voiceIsolation` is Apple's ML
      // voice-focus (Safari/iOS) — not in the TS lib types yet, ignored elsewhere.
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      }
      ;(audioConstraints as Record<string, unknown>).voiceIsolation = true
      const stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints })
      micStream.current = stream
      const { url, token } = await requestVoiceToken()
      const socket = new WebSocket(url)
      ws.current = socket
      await new Promise<void>((res, rej) => {
        socket.onopen = () => res()
        socket.onerror = () => rej(new Error('cannot reach voice server'))
      })
      socket.onmessage = (ev) => {
        const m = JSON.parse(String(ev.data))
        if (m.id && rpcWaiters.current.has(m.id)) {
          rpcWaiters.current.get(m.id)!(m.result)
          rpcWaiters.current.delete(m.id)
          return
        }
        if (m.action === 'newProducer') void consume(m.payload.producerId, m.payload.playerId)
        else if (m.action === 'peerLeft') {
          const el = audioEls.current.get(m.payload.playerId)
          if (el) {
            el.srcObject = null
            el.remove()
            audioEls.current.delete(m.payload.playerId)
          }
        }
      }
      socket.onclose = () => {
        if (joined) setError('voice disconnected')
      }

      const auth = await rpc<{ ok?: boolean; routerRtpCapabilities?: unknown; error?: string }>('auth', { token })
      if (!auth.ok || !auth.routerRtpCapabilities) throw new Error(auth.error || 'voice auth failed')

      const dev = new Device()
      await dev.load({ routerRtpCapabilities: auth.routerRtpCapabilities as never })
      device.current = dev

      const sp = await rpc<Record<string, unknown>>('createTransport')
      const st = dev.createSendTransport(sp as never)
      sendTransport.current = st
      st.on('connect', ({ dtlsParameters }, cb, eb) =>
        rpc('connectTransport', { transportId: st.id, dtlsParameters }).then(() => cb()).catch(eb),
      )
      st.on('produce', ({ kind, rtpParameters }, cb, eb) =>
        rpc<{ id: string }>('produce', { transportId: st.id, kind, rtpParameters }).then((r) => cb({ id: r.id })).catch(eb),
      )

      const rp = await rpc<Record<string, unknown>>('createTransport')
      const rt = dev.createRecvTransport(rp as never)
      recvTransport.current = rt
      rt.on('connect', ({ dtlsParameters }, cb, eb) =>
        rpc('connectTransport', { transportId: rt.id, dtlsParameters }).then(() => cb()).catch(eb),
      )

      // opusDtx: send nothing during silence; opusFec: resilience to packet loss.
      const producer = await st.produce({
        track: stream.getAudioTracks()[0],
        codecOptions: { opusDtx: true, opusFec: true },
      })
      micProducer.current = producer as never
      startVad(stream) // gate the mic to speech only

      const existing = await rpc<{ producers: { producerId: string; playerId: string }[] }>('listProducers')
      for (const p of existing.producers ?? []) await consume(p.producerId, p.playerId)

      setJoined(true)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'voice failed')
      teardown()
    } finally {
      setJoining(false)
    }
  }, [joined, joining, requestVoiceToken, rpc, consume, teardown, startVad])

  const leave = useCallback(() => {
    teardown()
    setJoined(false)
    setMuted(false)
    if (muted) onMuteChange(false)
  }, [teardown, muted, onMuteChange])

  const toggleMute = useCallback(() => {
    const producer = micProducer.current
    const track = micStream.current?.getAudioTracks()[0]
    if (!producer || !track) return
    const next = !muted
    mutedRef.current = next // the VAD loop reads this
    if (next) {
      producer.pause()
      track.enabled = false
    } else {
      producer.resume() // unmuted: the VAD gate now manages track.enabled per speech
    }
    setMuted(next)
    onMuteChange(next)
  }, [muted, onMuteChange])

  const setVolume = useCallback((v: number) => {
    const clamped = Math.max(0, Math.min(1, v))
    volumeRef.current = clamped
    setVolumeState(clamped)
    for (const el of audioEls.current.values()) el.volume = clamped
  }, [])

  // Drop out only when voice is turned OFF after being on — NOT during the brief
  // window before room state catches up to a fresh join (else a user who just
  // auto-joined would be torn down immediately).
  const prevEnabled = useRef(enabled)
  useEffect(() => {
    if (prevEnabled.current && !enabled && joined) leave()
    prevEnabled.current = enabled
  }, [enabled, joined, leave])

  // iOS suspends page audio when backgrounded; on return to the app, resume the
  // analyser context and re-play the remote <audio> elements.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return
      void vadCtx.current?.resume()
      for (const el of audioEls.current.values()) el.play().catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [])

  // Tear down on unmount.
  useEffect(() => () => teardown(), [teardown])

  return {
    available: VOICE_AVAILABLE,
    joined,
    joining,
    muted,
    volume,
    error,
    join,
    leave,
    toggleMute,
    setVolume,
  }
}
