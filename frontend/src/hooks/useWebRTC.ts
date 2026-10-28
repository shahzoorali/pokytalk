import { useEffect, useRef, useState, useCallback } from 'react'
import Peer from 'simple-peer'
import { WebRTCMessage } from '@/types'

// ICE servers fetched from the backend (ephemeral TURN credentials). When the
// backend has none configured, createPeer falls back to the NEXT_PUBLIC_TURN_*
// build-time values.
let serverIceServers: RTCIceServer[] | null = null
export function setServerIceServers(servers: RTCIceServer[] | null) {
  serverIceServers = servers && servers.length > 0 ? servers : null
}

function getIceServers(): RTCIceServer[] {
  if (serverIceServers) return serverIceServers

  // STUN alone gets ~70-80% of peers connected; the rest (symmetric NAT,
  // mobile carriers, restrictive firewalls) REQUIRE a working TURN relay.
  const iceServers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ]

  const turnUrls = (process.env.NEXT_PUBLIC_TURN_URLS || '')
    .split(',')
    .map(u => u.trim())
    .filter(Boolean)
  const turnUsername = process.env.NEXT_PUBLIC_TURN_USERNAME
  const turnCredential = process.env.NEXT_PUBLIC_TURN_CREDENTIAL

  if (turnUrls.length > 0 && turnUsername && turnCredential) {
    iceServers.push({ urls: turnUrls, username: turnUsername, credential: turnCredential })
  } else {
    console.warn('⚠️ No TURN server configured — calls behind symmetric NAT / mobile networks will fail.')
  }
  return iceServers
}

// How long ICE may sit in 'disconnected' before we call it failed. Brief
// blips (Wi-Fi ↔ cellular handoff, a dropped packet burst) usually recover on
// their own within a few seconds; tearing the call down immediately turned
// every hiccup into a full reconnect.
const ICE_DISCONNECT_GRACE_MS = 5000

// Audio meters only need to look smooth, not be frame-accurate. Updating React
// state at requestAnimationFrame rate re-rendered the whole call screen
// ~120 times a second (local + remote) — real CPU/battery cost on phones.
const LEVEL_UPDATE_INTERVAL_MS = 80
const LEVEL_CHANGE_EPSILON = 0.02

export function useWebRTC() {
  const [peer, setPeer] = useState<Peer.Instance | null>(null)
  const [isConnected, setIsConnected] = useState(false)
  const [localStream, setLocalStream] = useState<MediaStream | null>(null)
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null)
  const [isMuted, setIsMuted] = useState(false)
  const [localAudioLevel, setLocalAudioLevel] = useState(0)
  const [remoteAudioLevel, setRemoteAudioLevel] = useState(0)
  const [connectionState, setConnectionStateValue] = useState<'disconnected' | 'connecting' | 'connected' | 'failed'>('disconnected')

  const audioContextRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const dataArrayRef = useRef<Uint8Array | null>(null)
  const remoteAnalyserRef = useRef<AnalyserNode | null>(null)
  const remoteDataArrayRef = useRef<Uint8Array | null>(null)
  const animationFrameRef = useRef<number | null>(null)
  const lastLevelUpdateRef = useRef(0)
  const lastLocalLevelRef = useRef(0)
  const lastRemoteLevelRef = useRef(0)
  const connectionTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const disconnectGraceRef = useRef<NodeJS.Timeout | null>(null)
  const connectionStateRef = useRef<'disconnected' | 'connecting' | 'connected' | 'failed'>('disconnected')
  // Signals that arrive while there is no live peer (before creation, or
  // between a restart's teardown and rebuild). Flushed into the next peer.
  const pendingSignalsRef = useRef<WebRTCMessage[]>([])

  // The live peer. Signal handling reads this ref rather than `peer` state:
  // state only updates after a re-render, so signals arriving in between were
  // routed to a stale (null) peer and queued after the flush had already run —
  // i.e. silently lost.
  const peerRef = useRef<Peer.Instance | null>(null)
  const localStreamStateRef = useRef<MediaStream | null>(null)
  const remoteStreamStateRef = useRef<MediaStream | null>(null)

  useEffect(() => { localStreamStateRef.current = localStream }, [localStream])
  useEffect(() => { remoteStreamStateRef.current = remoteStream }, [remoteStream])

  const setConnectionState = useCallback((state: 'disconnected' | 'connecting' | 'connected' | 'failed') => {
    connectionStateRef.current = state
    setConnectionStateValue(state)
  }, [])

  const clearTimers = useCallback(() => {
    if (connectionTimeoutRef.current) {
      clearTimeout(connectionTimeoutRef.current)
      connectionTimeoutRef.current = null
    }
    if (disconnectGraceRef.current) {
      clearTimeout(disconnectGraceRef.current)
      disconnectGraceRef.current = null
    }
  }, [])

  // Cleanup on unmount ONLY
  useEffect(() => {
    return () => {
      clearTimers()
      try { peerRef.current?.destroy() } catch { /* ignore */ }
      localStreamStateRef.current?.getTracks().forEach(track => track.stop())
      remoteStreamStateRef.current?.getTracks().forEach(track => track.stop())
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(() => {})
      }
      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current)
    }
  }, [clearTimers])

  const updateAudioLevel = useCallback(() => {
    const now = performance.now()
    if (now - lastLevelUpdateRef.current >= LEVEL_UPDATE_INTERVAL_MS) {
      lastLevelUpdateRef.current = now

      if (analyserRef.current && dataArrayRef.current) {
        // @ts-ignore
        analyserRef.current.getByteFrequencyData(dataArrayRef.current)
        let sum = 0
        for (let i = 0; i < dataArrayRef.current.length; i++) sum += dataArrayRef.current[i]
        const level = Math.min(sum / dataArrayRef.current.length / 128, 1)
        if (Math.abs(level - lastLocalLevelRef.current) > LEVEL_CHANGE_EPSILON) {
          lastLocalLevelRef.current = level
          setLocalAudioLevel(level)
        }
      }

      if (remoteAnalyserRef.current) {
        const bins = remoteAnalyserRef.current.frequencyBinCount
        if (!remoteDataArrayRef.current || remoteDataArrayRef.current.length !== bins) {
          remoteDataArrayRef.current = new Uint8Array(bins)
        }
        // @ts-ignore
        remoteAnalyserRef.current.getByteFrequencyData(remoteDataArrayRef.current)
        let sum = 0
        for (let i = 0; i < remoteDataArrayRef.current.length; i++) sum += remoteDataArrayRef.current[i]
        const level = Math.min(sum / remoteDataArrayRef.current.length / 128, 1)
        if (Math.abs(level - lastRemoteLevelRef.current) > LEVEL_CHANGE_EPSILON) {
          lastRemoteLevelRef.current = level
          setRemoteAudioLevel(level)
        }
      }
    }

    animationFrameRef.current = requestAnimationFrame(updateAudioLevel)
  }, [])

  const initializeAudio = useCallback(async () => {
    try {
      console.log('🎤 Initializing audio...')

      const previous = localStreamStateRef.current
      if (previous) previous.getTracks().forEach(track => track.stop())

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          // Voice only: mono halves the encode work and Opus spends the whole
          // bitrate on one channel.
          channelCount: 1,
        },
        video: false
      })

      setLocalStream(stream)
      localStreamStateRef.current = stream

      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close().catch(() => {})
      }
      audioContextRef.current = new AudioContext()

      // Resume audio context if suspended (for mobile)
      if (audioContextRef.current.state === 'suspended') {
        audioContextRef.current.resume().catch((err) => {
          console.error('❌ Error resuming audio context:', err)
        })
      }

      const source = audioContextRef.current.createMediaStreamSource(stream)
      analyserRef.current = audioContextRef.current.createAnalyser()
      analyserRef.current.fftSize = 256
      source.connect(analyserRef.current)
      dataArrayRef.current = new Uint8Array(analyserRef.current.frequencyBinCount) as Uint8Array

      if (animationFrameRef.current) cancelAnimationFrame(animationFrameRef.current)
      updateAudioLevel()

      console.log('✅ Audio initialization completed')
      return stream
    } catch (error) {
      console.error('❌ Error accessing microphone:', error)
      throw error
    }
  }, [updateAudioLevel])

  const applySignal = (target: Peer.Instance, message: WebRTCMessage) => {
    switch (message.type) {
      case 'offer':
      case 'answer':
        target.signal(message.sdp)
        break
      case 'ice-candidate':
        // simple-peer expects { type: 'candidate', candidate: {...} }
        if (message.candidate) target.signal({ type: 'candidate' as const, candidate: message.candidate })
        break
    }
  }

  /**
   * Create the peer for one connection attempt.
   * `connectTimeoutMs`: how long this attempt may take before it is declared
   * failed. The caller staggers it (initiator shorter) so that, when both
   * sides time out, the initiator usually drives the restart.
   */
  const createPeer = useCallback((initiator: boolean, stream: MediaStream, onSignal?: (data: any) => void, connectTimeoutMs = 12000, onWebRTCConnected?: () => void) => {
    console.log(`🔗 Creating WebRTC peer (initiator: ${initiator})`)

    const existing = peerRef.current
    if (existing && !existing.destroyed) {
      try { existing.destroy() } catch { /* ignore */ }
    }
    clearTimers()

    const newPeer = new Peer({
      initiator,
      stream,
      trickle: true,
      config: {
        iceServers: getIceServers(),
        // Pre-gather one candidate set. Larger pools allocate a TURN relay per
        // pooled set per TURN URL, which exhausted the coturn allocation quota.
        iceCandidatePoolSize: 1,
        iceTransportPolicy: 'all',
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require'
      },
      objectMode: false
    })
    peerRef.current = newPeer

    // Events from a peer that has since been replaced must not touch state.
    const isCurrent = () => peerRef.current === newPeer

    setConnectionState('connecting')

    connectionTimeoutRef.current = setTimeout(() => {
      if (isCurrent() && connectionStateRef.current === 'connecting') {
        console.log('⏰ WebRTC connect attempt timed out')
        setConnectionState('failed')
      }
    }, connectTimeoutMs)

    newPeer.on('signal', (data: any) => {
      if (!isCurrent()) return
      try {
        onSignal?.(data)
      } catch (err) {
        console.error('❌ Error in onSignal callback:', err)
      }
    })

    newPeer.on('connect', () => {
      if (!isCurrent()) return
      console.log('🎉 WebRTC peer connected!')
      clearTimers()
      setIsConnected(true)
      setConnectionState('connected')
      onWebRTCConnected?.()
    })

    newPeer.on('stream', (remote) => {
      if (!isCurrent()) return
      setRemoteStream(remote)
      try {
        if (audioContextRef.current) {
          const remoteSource = audioContextRef.current.createMediaStreamSource(remote)
          remoteAnalyserRef.current = audioContextRef.current.createAnalyser()
          remoteAnalyserRef.current.fftSize = 256
          remoteSource.connect(remoteAnalyserRef.current)
        }
      } catch (e) {
        console.error('❌ Failed to set up remote analyser:', e)
      }
    })

    newPeer.on('close', () => {
      if (!isCurrent()) return
      clearTimers()
      setIsConnected(false)
      // simple-peer emits 'close' right after 'error'; keep 'failed' so the
      // caller's restart logic still sees the failure.
      if (connectionStateRef.current !== 'failed') setConnectionState('disconnected')
    })

    newPeer.on('error', (error) => {
      if (!isCurrent()) return
      console.error('❌ WebRTC error:', error)
      clearTimers()
      setConnectionState('failed')
    })

    newPeer.on('iceStateChange', (state: string) => {
      if (!isCurrent()) return
      console.log('🧊 ICE connection state:', state)
      if (state === 'failed') {
        clearTimers()
        setConnectionState('failed')
      } else if (state === 'disconnected') {
        if (!disconnectGraceRef.current) {
          disconnectGraceRef.current = setTimeout(() => {
            disconnectGraceRef.current = null
            if (isCurrent() && connectionStateRef.current !== 'failed') {
              console.log('🧊 ICE stayed disconnected — treating as failed')
              setConnectionState('failed')
            }
          }, ICE_DISCONNECT_GRACE_MS)
        }
      } else if (state === 'connected' || state === 'completed') {
        if (disconnectGraceRef.current) {
          clearTimeout(disconnectGraceRef.current)
          disconnectGraceRef.current = null
        }
        if (connectionStateRef.current !== 'connected' && newPeer.connected) {
          setConnectionState('connected')
        }
      }
    })

    setPeer(newPeer)

    // Flush signals that arrived before this peer existed.
    const queued = pendingSignalsRef.current
    pendingSignalsRef.current = []
    if (queued.length > 0) console.log(`📨 Flushing ${queued.length} queued signal(s)`)
    for (const msg of queued) {
      try {
        applySignal(newPeer, msg)
      } catch (err) {
        console.error('❌ Error flushing queued signal:', err)
      }
    }

    return newPeer
  }, [clearTimers, setConnectionState])

  const handleWebRTCMessage = useCallback((message: WebRTCMessage) => {
    const current = peerRef.current
    if (!current || current.destroyed) {
      pendingSignalsRef.current.push(message)
      return
    }
    try {
      applySignal(current, message)
    } catch (error) {
      console.error('❌ Error handling WebRTC message:', error, message.type)
    }
  }, [])

  const toggleMute = useCallback(() => {
    const audioTrack = localStreamStateRef.current?.getAudioTracks()[0]
    if (!audioTrack) return
    // track.enabled is the most compatible mute: the sender keeps sending
    // silence, so nothing has to be renegotiated.
    const nextEnabled = isMuted
    audioTrack.enabled = nextEnabled
    setIsMuted(!nextEnabled)
  }, [isMuted])

  const dropRemote = useCallback(() => {
    const rs = remoteStreamStateRef.current
    if (rs) rs.getTracks().forEach(track => track.stop())
    setRemoteStream(null)
    remoteStreamStateRef.current = null
    remoteAnalyserRef.current = null
    remoteDataArrayRef.current = null
    lastRemoteLevelRef.current = 0
    setRemoteAudioLevel(0)
  }, [])

  // Tear down ONLY the peer connection, preserving the local mic stream and
  // audio context so the call can be retried (or the next call started)
  // without re-prompting for the mic.
  const resetPeer = useCallback(() => {
    clearTimers()
    const current = peerRef.current
    peerRef.current = null
    if (current && !current.destroyed) {
      try { current.destroy() } catch { /* ignore */ }
    }
    setPeer(null)
    dropRemote()
    setIsConnected(false)
    setConnectionState('disconnected')
  }, [clearTimers, dropRemote, setConnectionState])

  // Discard signals queued for a connection attempt that no longer exists.
  const clearPendingSignals = useCallback(() => {
    pendingSignalsRef.current = []
  }, [])

  const cleanup = useCallback(() => {
    console.log('🧹 Starting WebRTC cleanup...')
    resetPeer()
    pendingSignalsRef.current = []

    const ls = localStreamStateRef.current
    if (ls) ls.getTracks().forEach(track => track.stop())
    localStreamStateRef.current = null
    setLocalStream(null)

    if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
      audioContextRef.current.close().catch(() => {})
    }
    audioContextRef.current = null
    analyserRef.current = null
    dataArrayRef.current = null

    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current)
      animationFrameRef.current = null
    }

    setIsMuted(false)
    lastLocalLevelRef.current = 0
    setLocalAudioLevel(0)
  }, [resetPeer])

  return {
    peer,
    isConnected,
    localStream,
    remoteStream,
    isMuted,
    localAudioLevel,
    remoteAudioLevel,
    connectionState,
    initializeAudio,
    createPeer,
    handleWebRTCMessage,
    toggleMute,
    cleanup,
    resetPeer,
    clearPendingSignals,
  }
}
