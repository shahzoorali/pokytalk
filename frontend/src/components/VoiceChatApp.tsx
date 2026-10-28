'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { useSocket } from '@/hooks/useSocket'
import { useWebRTC } from '@/hooks/useWebRTC'
import { useGame } from '@/hooks/useGame'
import { useCallHistory, getStoredCallCount } from '@/hooks/useCallHistory'
import { ConnectionScreen } from './ConnectionScreen'
import { UserFilters, WebRTCMessage } from '@/types'
import {
  trackVisitor,
  trackCallTap,
  trackMicPermission,
  trackSearchStart,
  trackMatchFound,
  trackSearchAbandon,
  trackCallConnected,
  trackCallConnectFailed,
  trackCallEnded,
  trackCallbackRequested,
  trackCallbackAccepted,
} from '@/lib/analytics'

export function VoiceChatApp() {
  const [isInitialized, setIsInitialized] = useState(false)
  const [showFilters, setShowFilters] = useState(false)
  const [filters, setFilters] = useState<UserFilters>({})
  const [isLoading, setIsLoading] = useState(false)
  const isUnmountingRef = useRef(false)
  const callInProgressRef = useRef(false)
  const peerSessionRef = useRef<string | null>(null)
  const callStartTimeRef = useRef<Date | null>(null)
  const audioInitInFlightRef = useRef(false)
  const [retryNonce, setRetryNonce] = useState(0)
  // Connection attempt for the current session. Monotonic within a session and
  // shared with the partner via webrtc:restart, so both sides agree which
  // attempt a signal belongs to and stale ones can be dropped.
  const attemptRef = useRef(0)
  // Consecutive failed attempts since audio last flowed; bounds restarts.
  const failuresRef = useRef(0)
  // Set when the call is ending but the user is moving straight on to another
  // call ("Next", or auto-requeue after a failed connect): keep the mic open
  // instead of tearing everything down.
  const keepMicRef = useRef(false)

  // --- Analytics timing state ---
  // Kept in refs, not state: these feed event params only and must never
  // trigger a re-render mid-call.
  const searchStartedAtRef = useRef<number | null>(null)
  const matchedAtRef = useRef<number | null>(null)
  // Whether WebRTC actually established for the current session. Distinguishes
  // a real conversation from a match that never got audio flowing.
  const webrtcConnectedRef = useRef(false)
  // Guards so match/connect fire once per session rather than on every render
  // of the effects that observe them.
  const trackedMatchRef = useRef<string | null>(null)
  const trackedConnectRef = useRef<string | null>(null)
  // Mirror of the live online-user count. Read by analytics calls inside
  // memoised handlers; taking `stats` as a real dependency would rebuild those
  // handlers on every stats tick and re-fire the effects that depend on them.
  const onlineUsersRef = useRef<number | undefined>(undefined)

  // Snapshot of stored call count, captured during the first render.
  //
  // This cannot be read in an effect. useCallHistory starts at [] and has a
  // "save history whenever it changes" effect that runs on mount, so by the
  // time any later effect runs, localStorage has already been overwritten with
  // the empty initial state (a subsequent render restores it). Render happens
  // before every effect, so this is the only point where the real pre-visit
  // value is still observable.
  const [priorCallsAtLoad] = useState(getStoredCallCount)

  // Call history hook
  const callHistory = useCallHistory()

  const {
    socket,
    isConnected,
    isReconnecting,
    isReplacedByOtherTab,
    isPartnerReconnecting,
    user,
    stats,
    isWaiting,
    partner,
    sessionId,
    messages,
    blockedUsers,
    connectUser,
    requestCall,
    endCall,
    sendMessage,
    requestChatHistory,
    sendWebRTCMessage,
    getCurrentSessionId,
    toggleMute,
    reportUser,
    blockUser,
    unblockUser,
    getBlockedUsers,
    setModerationCallbacks,
    // Callback request functions
    onlineUsers,
    incomingCallbackRequest,
    requestCallback,
    acceptCallback,
    declineCallback,
    cancelCallback,
    setCallbackCallbacks,
  } = useSocket()

  const {
    peer,
    isConnected: isWebRTCConnected,
    localStream,
    remoteStream,
    isMuted,
    localAudioLevel,
    remoteAudioLevel,
    connectionState,
    initializeAudio,
    createPeer,
    handleWebRTCMessage,
    toggleMute: toggleWebRTCMute,
    cleanup: cleanupWebRTC,
    resetPeer,
    clearPendingSignals,
  } = useWebRTC()

  // Game state
  const gameHook = useGame({
    socket,
    sessionId,
    userId: user?.id || null,
  })

  useEffect(() => {
    onlineUsersRef.current = stats?.onlineUsers
  }, [stats?.onlineUsers])

  // Report new-vs-returning once per page load, using the render-time snapshot
  // above (see why an effect-time read is wrong there).
  const trackedVisitorRef = useRef(false)
  useEffect(() => {
    if (trackedVisitorRef.current) return
    trackedVisitorRef.current = true
    trackVisitor(priorCallsAtLoad)
  }, [priorCallsAtLoad])

  // Initialize socket connection.
  // Skipped once this tab has been replaced by another tab with the same
  // identity (localStorage clientId is shared per-origin, not per-tab): the
  // server deliberately disconnected us and reconnecting here would just
  // evict the other tab right back, producing an endless ping-pong between
  // the two tabs. Only a fresh page load (see the "Use This Tab Instead"
  // button) should reclaim the identity after that.
  useEffect(() => {
    if (socket && !isConnected && !isReplacedByOtherTab) {
      socket.connect()
    }
  }, [socket, isConnected, isReplacedByOtherTab])

  // Reset loading state when socket reconnects after disconnect
  useEffect(() => {
    if (isConnected && !partner && !sessionId) {
      // Socket reconnected and we're not in a call - reset loading states
      // But keep isInitialized true to maintain call screen layout
      setIsLoading(false)
      setShowFilters(false)
    }
  }, [isConnected, partner, sessionId])

  // Tear down the current peer and build attempt `attempt`. When `notify`,
  // tell the partner first so both sides rebuild together — previously each
  // side retried on its own, and a fresh offer landing on the partner's old
  // (or already-destroyed) peer was simply lost.
  const restartConnection = useCallback((attempt: number, notify: boolean) => {
    const sid = getCurrentSessionId()
    if (!sid || !user?.id || !partner?.id) return
    console.log(`🔄 Restarting WebRTC (attempt ${attempt}${notify ? ', notifying partner' : ''})`)
    attemptRef.current = attempt
    if (notify) {
      sendWebRTCMessage({ type: 'restart', attempt, from: user.id, to: partner.id })
    }
    resetPeer()
    clearPendingSignals()
    peerSessionRef.current = null
    setRetryNonce(n => n + 1)
  }, [getCurrentSessionId, user?.id, partner?.id, sendWebRTCMessage, resetPeer, clearPendingSignals])

  const handleWebRTCMessageCallback = useCallback((message: WebRTCMessage) => {
    if (isUnmountingRef.current) return

    // Signals from a previous call (late ICE candidates etc.) are dropped.
    if (message.sessionId && message.sessionId !== getCurrentSessionId()) return

    const attempt = message.attempt ?? 0
    if (message.type === 'restart') {
      if (attempt > attemptRef.current) restartConnection(attempt, false)
      return
    }
    // Leftovers from an attempt both sides have already abandoned.
    if (attempt < attemptRef.current) return
    // Partner is already on a newer attempt (its restart notice was missed,
    // e.g. across a socket reconnect): catch up before applying the signal.
    if (attempt > attemptRef.current) restartConnection(attempt, false)

    if (message.type !== 'ice-candidate') {
      console.log('📨 Received WebRTC message:', message.type, 'attempt', attempt)
    }
    handleWebRTCMessage(message)
  }, [handleWebRTCMessage, getCurrentSessionId, restartConnection])

  useEffect(() => {
    if (socket && !isUnmountingRef.current) {
      socket.on('webrtc:offer', handleWebRTCMessageCallback)
      socket.on('webrtc:answer', handleWebRTCMessageCallback)
      socket.on('webrtc:ice-candidate', handleWebRTCMessageCallback)
      socket.on('webrtc:restart', handleWebRTCMessageCallback)
    }

    return () => {
      if (socket) {
        socket.off('webrtc:offer', handleWebRTCMessageCallback)
        socket.off('webrtc:answer', handleWebRTCMessageCallback)
        socket.off('webrtc:ice-candidate', handleWebRTCMessageCallback)
        socket.off('webrtc:restart', handleWebRTCMessageCallback)
      }
    }
  }, [socket, handleWebRTCMessageCallback])

  // Track call state changes and call start time
  useEffect(() => {
    if (partner && sessionId) {
      callInProgressRef.current = true
      // Track call start time for duration calculation
      if (!callStartTimeRef.current) {
        callStartTimeRef.current = new Date()
        console.log('📞 Call started at:', callStartTimeRef.current)
      }
      // Analytics: matched. Guarded by session id so it fires once per match,
      // not on every re-render while the call is up.
      if (trackedMatchRef.current !== sessionId) {
        trackedMatchRef.current = sessionId
        attemptRef.current = 0
        failuresRef.current = 0
        keepMicRef.current = false
        matchedAtRef.current = Date.now()
        webrtcConnectedRef.current = false
        trackMatchFound(searchStartedAtRef.current, partner.country)
        searchStartedAtRef.current = null
      }
    } else if (!isWaiting) {
      callInProgressRef.current = false
      // Don't reset peerSessionRef here - let the cleanup effect handle it
    }
  }, [partner?.id, sessionId, isWaiting])

  // Save call history when call ends
  useEffect(() => {
    // Listen for call:ended event from socket
    if (!socket) return

    const handleCallEnded = (endedSessionId: string, reason?: string) => {
      if (!partner || !sessionId || sessionId !== endedSessionId) return

      // Matched but audio never connected: rather than dropping the user back
      // on the dialer in silence, keep the mic and put them straight back in
      // the queue for someone else.
      if (reason === 'connection_timeout' && !webrtcConnectedRef.current) {
        keepMicRef.current = true
        searchStartedAtRef.current = Date.now()
        setTimeout(() => {
          if (!isUnmountingRef.current) requestCall(filters)
        }, 0)
      }

      if (!callStartTimeRef.current) return

      // Calculate duration
      const endTime = new Date()
      const duration = Math.floor((endTime.getTime() - callStartTimeRef.current.getTime()) / 1000) // in seconds

      // Analytics: the partner hung up (this handler only runs for ends the
      // server told us about; local hang-ups are tracked in handleEndCall).
      trackCallEnded({
        durationSeconds: duration,
        connected: webrtcConnectedRef.current,
        endedBy: 'partner',
        partnerCountry: partner.country,
      })

      // Only save if call lasted at least 1 second
      if (duration >= 1) {
        callHistory.addCallHistory({
          partnerId: partner.id,
          sessionId: endedSessionId,
          timestamp: callStartTimeRef.current,
          duration,
          country: partner.country,
        })
        console.log('💾 Saved call to history:', {
          partnerId: partner.id,
          duration,
          country: partner.country,
        })
      }

      // Reset call start time
      callStartTimeRef.current = null
    }

    socket.on('call:ended', handleCallEnded)

    return () => {
      socket.off('call:ended', handleCallEnded)
    }
  }, [socket, partner, sessionId, callHistory, requestCall, filters])

  // Remove blocked users from call history
  useEffect(() => {
    if (blockedUsers.length > 0) {
      callHistory.removeBlockedUsers(blockedUsers)
      console.log('🚫 Removed blocked users from call history:', blockedUsers)
    }
  }, [blockedUsers, callHistory])

  // Create peer once per session - simplified flow
  useEffect(() => {
    const uid = user?.id
    const pid = partner?.id

    // Skip if already created for this session (check FIRST to avoid log spam)
    if (peerSessionRef.current === sessionId && sessionId) {
      return
    }

    // Skip if missing required data
    if (!uid || !pid || !sessionId || !localStream) {
      return
    }

    if (isUnmountingRef.current) return

    // Determine initiator - prefer server-declared initiator
    const serverInitiatorId: string | undefined = (socket as any)?.__webrtcInitiatorId
    const isInitiator = serverInitiatorId ? uid === serverInitiatorId : uid < pid

    console.log('🎯 Creating WebRTC peer:', {
      isInitiator,
      uid,
      pid,
      sessionId,
      localStreamId: localStream.id
    })

    // Mark session BEFORE creating peer to prevent race conditions
    peerSessionRef.current = sessionId

    const attempt = attemptRef.current
    const newPeer = createPeer(isInitiator, localStream, (data: any) => {
      if (isUnmountingRef.current) return

      // Handle SDP (offer/answer)
      if (data.type === 'offer' || data.type === 'answer') {
        console.log(`📤 Sending ${data.type} to partner (attempt ${attempt})`)
        sendWebRTCMessage({ type: data.type, sdp: data, from: uid, to: pid, attempt })
      }
      // Handle ICE candidates (with trickle ICE enabled)
      else if (data.candidate) {
        const candidateData = {
          candidate: data.candidate.candidate,
          sdpMLineIndex: data.candidate.sdpMLineIndex,
          sdpMid: data.candidate.sdpMid
        }
        sendWebRTCMessage({ type: 'ice-candidate', candidate: candidateData, from: uid, to: pid, attempt })
      }
      // The initiator gives up first so that, when both sides time out, it is
      // usually the one that drives the restart.
    }, isInitiator ? 12000 : 16000, () => {
      // WebRTC P2P connection succeeded — notify server to cancel connection timeout
      if (socket && sessionId) {
        console.log('📡 Emitting call:webrtc-connected to server')
        socket.emit('call:webrtc-connected', { sessionId })
      }
    })

    if (newPeer) {
      console.log('✅ Peer created successfully')
    } else {
      console.error('❌ Peer creation returned null')
      peerSessionRef.current = null  // Reset on failure
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, partner?.id, sessionId, localStream, retryNonce])

  // Handle connection state changes and retry logic
  const maxRestarts = 2

  useEffect(() => {
    if (connectionState === 'connected') {
      failuresRef.current = 0
      // Analytics: P2P audio is actually flowing. Everything before this is
      // just signalling — this is the first point a conversation can happen.
      if (sessionId && trackedConnectRef.current !== sessionId) {
        trackedConnectRef.current = sessionId
        webrtcConnectedRef.current = true
        trackCallConnected(matchedAtRef.current)
      }
      return
    }
    if (connectionState !== 'failed') return
    if (!partner || !sessionId || !localStream || isUnmountingRef.current) return

    if (failuresRef.current >= maxRestarts) {
      console.log('❌ Max restart attempts reached')
      // Analytics: matched but never connected after every retry. Both users
      // are staring at "connecting" — the failure mode most likely to be
      // read as "this site is broken".
      if (trackedConnectRef.current !== sessionId) {
        trackedConnectRef.current = sessionId
        trackCallConnectFailed(matchedAtRef.current, failuresRef.current)
      }
      return
    }

    failuresRef.current++
    restartConnection(attemptRef.current + 1, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionState])

  // Handle call ending - cleanup when partner disconnects
  const hadPartnerRef = useRef(false)
  useEffect(() => {
    if (partner) {
      hadPartnerRef.current = true
    } else if (hadPartnerRef.current && !partner) {
      // Partner disconnected
      console.log('📞 Partner disconnected, cleaning up...')
      hadPartnerRef.current = false
      peerSessionRef.current = null
      if (keepMicRef.current) {
        // Moving straight on to the next call — keep the mic open.
        resetPeer()
        clearPendingSignals()
      } else {
        cleanupWebRTC()
      }
      // Reset loading state but keep isInitialized to maintain call screen layout
      setIsLoading(false)
    }
  }, [partner, cleanupWebRTC, resetPeer, clearPendingSignals])

  const handleStartCall = useCallback(async (userFilters?: UserFilters) => {
    if (isUnmountingRef.current) return

    const hasFilters = Boolean(
      userFilters && (userFilters.countries?.length || userFilters.minAge || userFilters.maxAge)
    )
    trackCallTap(onlineUsersRef.current, hasFilters)

    try {
      setIsLoading(true)
      console.log('🚀 Starting call...')
      await initializeAudio()
      trackMicPermission(true)
      setIsInitialized(true)
      setFilters(userFilters || {})
      // Start the queue clock here rather than on the tap: the mic prompt can
      // sit open for an arbitrarily long time and would otherwise be counted
      // as time spent waiting for a match.
      searchStartedAtRef.current = Date.now()
      trackSearchStart(onlineUsersRef.current, hasFilters)
      requestCall(userFilters)
    } catch (error) {
      console.error('Failed to start call:', error)
      trackMicPermission(false, (error as Error)?.name || 'unknown')
      alert('Failed to access microphone. Please check permissions.')
      setIsInitialized(false)
      setIsLoading(false)
    }
  }, [initializeAudio, requestCall])

  // Callback flows must acquire the mic on the user's click (same as starting a
  // normal call) — otherwise the peer-creation effect has no localStream and both
  // sides hang at "connecting...". These run on a real user gesture, which also
  // keeps getUserMedia reliable across browsers/iOS.
  const handleRequestCallback = useCallback(async (toUserId: string, originalCallTimestamp?: Date, originalCallCountry?: string) => {
    if (isUnmountingRef.current) return
    try {
      setIsLoading(true)
      await initializeAudio()
      setIsInitialized(true)
      trackCallbackRequested()
      requestCallback(toUserId, originalCallTimestamp, originalCallCountry)
    } catch (error) {
      console.error('Failed to init audio for callback request:', error)
      alert('Failed to access microphone. Please check permissions.')
      setIsLoading(false)
    }
  }, [initializeAudio, requestCallback])

  const handleAcceptCallback = useCallback(async (requestId: string) => {
    if (isUnmountingRef.current) return
    try {
      setIsLoading(true)
      await initializeAudio()
      setIsInitialized(true)
      trackCallbackAccepted()
      acceptCallback(requestId)
    } catch (error) {
      console.error('Failed to init audio for callback accept:', error)
      alert('Failed to access microphone. Please check permissions.')
      setIsLoading(false)
    }
  }, [initializeAudio, acceptCallback])

  const handleEndCall = useCallback(() => {
    if (isUnmountingRef.current) return

    console.log('📞 Ending call...')

    // Analytics: the same handler backs both the in-call hang-up button and the
    // cancel button on the "Calling..." screen, so which event applies depends
    // on whether a match had happened yet.
    if (partner && sessionId && callStartTimeRef.current) {
      trackCallEnded({
        durationSeconds: Math.floor((Date.now() - callStartTimeRef.current.getTime()) / 1000),
        connected: webrtcConnectedRef.current,
        endedBy: 'self',
        partnerCountry: partner.country,
      })
    } else if (searchStartedAtRef.current !== null) {
      // Gave up before ever matching — the clearest signal that there was
      // nobody online to match with.
      trackSearchAbandon(searchStartedAtRef.current, onlineUsersRef.current)
      searchStartedAtRef.current = null
    }

    // Save call history if we have partner and session
    if (partner && sessionId && callStartTimeRef.current) {
      const endTime = new Date()
      const duration = Math.floor((endTime.getTime() - callStartTimeRef.current.getTime()) / 1000)

      if (duration >= 1) {
        callHistory.addCallHistory({
          partnerId: partner.id,
          sessionId,
          timestamp: callStartTimeRef.current,
          duration,
          country: partner.country,
        })
        console.log('💾 Saved call to history:', {
          partnerId: partner.id,
          duration,
          country: partner.country,
        })
      }

      callStartTimeRef.current = null
    }

    callInProgressRef.current = false
    peerSessionRef.current = null
    endCall()
    cleanupWebRTC()
    // Reset loading states but keep isInitialized true to maintain call screen layout
    setIsLoading(false)
    setShowFilters(false)
    // Force reset by setting a timeout to ensure state clears
    setTimeout(() => {
      if (!isUnmountingRef.current) {
        setIsLoading(false)
      }
    }, 200)
  }, [endCall, cleanupWebRTC, partner, sessionId, callHistory])

  // "Next": hang up and go straight back into the queue with the same
  // filters, keeping the mic open so there is no permission prompt or
  // getUserMedia delay between calls.
  const handleNextCall = useCallback(() => {
    if (isUnmountingRef.current) return

    if (partner && sessionId && callStartTimeRef.current) {
      const duration = Math.floor((Date.now() - callStartTimeRef.current.getTime()) / 1000)
      trackCallEnded({
        durationSeconds: duration,
        connected: webrtcConnectedRef.current,
        endedBy: 'self',
        partnerCountry: partner.country,
      })
      if (duration >= 1) {
        callHistory.addCallHistory({
          partnerId: partner.id,
          sessionId,
          timestamp: callStartTimeRef.current,
          duration,
          country: partner.country,
        })
      }
      callStartTimeRef.current = null
    }

    keepMicRef.current = true
    callInProgressRef.current = false
    peerSessionRef.current = null
    resetPeer()
    clearPendingSignals()
    endCall()
    // Socket.io delivers in order, so the server processes call:end first.
    searchStartedAtRef.current = Date.now()
    trackSearchStart(onlineUsersRef.current, Boolean(filters.countries?.length || filters.minAge || filters.maxAge))
    requestCall(filters)
  }, [partner, sessionId, callHistory, resetPeer, clearPendingSignals, endCall, requestCall, filters])

  // Safety net: if we're in a session but have no mic stream (e.g. a mutual
  // callback that matched without an explicit accept gesture, or a mid-call page
  // reload that restored call state), acquire the mic so the peer can be created.
  // If the mic can't be obtained, end the call so the partner isn't left hanging.
  useEffect(() => {
    if (!partner || !sessionId || localStream || isUnmountingRef.current) return
    if (audioInitInFlightRef.current) return

    audioInitInFlightRef.current = true
    ;(async () => {
      try {
        console.log('🎤 Safety net: active session with no local stream — initializing audio')
        await initializeAudio()
        if (!isUnmountingRef.current) setIsInitialized(true)
      } catch (error) {
        console.error('❌ Safety-net audio init failed, ending call:', error)
        if (!isUnmountingRef.current) handleEndCall()
      } finally {
        audioInitInFlightRef.current = false
      }
    })()
  }, [partner?.id, sessionId, localStream, initializeAudio, handleEndCall])

  const handleToggleMute = useCallback(() => {
    if (isUnmountingRef.current) return

    toggleWebRTCMute()
    toggleMute(!isMuted)
  }, [toggleWebRTCMute, toggleMute, isMuted])

  const handleToggleChat = useCallback(() => {
    if (isUnmountingRef.current) return

    setShowFilters(!showFilters)
    if (!showFilters && sessionId) {
      requestChatHistory()
    }
  }, [showFilters, sessionId, requestChatHistory])

  // Handle page visibility changes (screen lock, background, etc.)
  useEffect(() => {
    if (!partner || !sessionId) return

    let wakeLock: any = null

    // Request wake lock to prevent screen from sleeping during call
    const requestWakeLock = async () => {
      if ('wakeLock' in navigator) {
        try {
          wakeLock = await (navigator as any).wakeLock.request('screen')
          console.log('✅ Wake lock acquired - screen will stay on')
        } catch (err: any) {
          console.log('⚠️ Wake lock not available:', err.message)
        }
      }
    }

    // Handle page visibility changes
    const handleVisibilityChange = () => {
      if (document.hidden) {
        console.log('📱 Page hidden (screen locked/backgrounded) - keeping connections alive')
        // Don't disconnect - connections will be maintained
      } else {
        console.log('📱 Page visible (screen unlocked/foregrounded)')
        // Reconnect socket if disconnected (but not if another tab took over
        // this identity — see the comment on the socket-init effect above)
        if (socket && !isConnected && !isReplacedByOtherTab) {
          console.log('🔄 Reconnecting socket after visibility change')
          socket.connect()
        }
        // Resume audio context if suspended
        if (localStream) {
          const audioTracks = localStream.getAudioTracks()
          audioTracks.forEach(track => {
            if (track.enabled === false) {
              track.enabled = true
            }
          })
        }
        // Re-request wake lock if released
        if (wakeLock === null) {
          requestWakeLock()
        }
      }
    }

    // Handle page freeze (iOS Safari)
    const handlePageFreeze = () => {
      console.log('❄️ Page frozen - preserving call state')
    }

    // Handle page resume (iOS Safari)
    const handlePageResume = () => {
      console.log('▶️ Page resumed - reconnecting if needed')
      if (socket && !isConnected && !isReplacedByOtherTab) {
        socket.connect()
      }
    }

    // Handle online/offline events
    const handleOnline = () => {
      console.log('🌐 Network online - reconnecting if needed')
      if (socket && !isConnected && !isReplacedByOtherTab) {
        socket.connect()
      }
    }

    const handleOffline = () => {
      console.log('📴 Network offline - will reconnect when online')
    }

    // Request wake lock when call starts
    requestWakeLock()

    // Listen for visibility changes
    document.addEventListener('visibilitychange', handleVisibilityChange)

    // iOS Safari specific events
    window.addEventListener('freeze', handlePageFreeze)
    window.addEventListener('resume', handlePageResume)

    // Network state events
    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)

    // Cleanup
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('freeze', handlePageFreeze)
      window.removeEventListener('resume', handlePageResume)
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)

      // Release wake lock when call ends
      if (wakeLock) {
        wakeLock.release().then(() => {
          console.log('✅ Wake lock released')
        }).catch((err: any) => {
          console.log('⚠️ Error releasing wake lock:', err.message)
        })
      }
    }
  }, [partner, sessionId, socket, isConnected, isReplacedByOtherTab, localStream])

  // Recover WebRTC connection after socket reconnects
  useEffect(() => {
    if (!isConnected || !partner || !sessionId || !localStream) return
    if (peerSessionRef.current === sessionId) return // Already connected

    // If socket reconnected and we have call state, recreate WebRTC peer
    console.log('🔄 Socket reconnected during call - recovering WebRTC connection')
    peerSessionRef.current = null // Reset to allow recreation
    // The existing peer creation effect will handle recreating the connection
  }, [isConnected, partner, sessionId, localStream])

  // Single page experience - show everything on one screen
  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-gray-800 to-gray-900 relative overflow-hidden">
      {/* Animated background elements */}
      <div className="absolute inset-0 overflow-hidden pointer-events-none">
        <div className="absolute top-1/4 left-1/4 w-96 h-96 bg-primary-500/10 rounded-full blur-3xl animate-pulse-slow"></div>
        <div className="absolute bottom-1/4 right-1/4 w-96 h-96 bg-blue-500/10 rounded-full blur-3xl animate-pulse-slow [animation-delay:1s]"></div>
      </div>

      {/* Main content - always show connection screen with inline call controls */}
      <ConnectionScreen
        onStartCall={handleStartCall}
        stats={stats}
        isConnected={isConnected}
        isReconnecting={isReconnecting}
        isInitialized={isInitialized}
        isWaiting={isWaiting}
        isLoading={isLoading}
        // Call state props
        user={user}
        partner={partner}
        sessionId={sessionId}
        isWebRTCConnected={isWebRTCConnected}
        connectionState={connectionState}
        isMuted={isMuted}
        localAudioLevel={localAudioLevel}
        remoteAudioLevel={remoteAudioLevel}
        messages={messages}
        showChat={showFilters}
        onEndCall={handleEndCall}
        onNextCall={handleNextCall}
        isPartnerReconnecting={isPartnerReconnecting}
        onToggleMute={handleToggleMute}
        onToggleChat={handleToggleChat}
        onSendMessage={sendMessage}
        remoteStream={remoteStream}
        // Game props
        gameHook={gameHook}
        // Moderation props
        onReportUser={reportUser}
        onBlockUser={blockUser}
        onUnblockUser={unblockUser}
        blockedUsers={blockedUsers}
        setModerationCallbacks={setModerationCallbacks}
        // Call history props
        callHistory={callHistory.history}
        onlineUsers={onlineUsers}
        incomingCallbackRequest={incomingCallbackRequest}
        onRequestCallback={handleRequestCallback}
        onClearHistory={callHistory.clearCallHistory}
        onAcceptCallback={handleAcceptCallback}
        onDeclineCallback={declineCallback}
        onBlockedUserRemoved={(blockedUserId) => {
          callHistory.removeBlockedUsers([blockedUserId])
        }}
      />

      {/* Connection status indicator */}
      {!isReplacedByOtherTab && (!isConnected || isReconnecting) && (
        <div className={`fixed top-4 right-4 px-4 py-2 rounded-lg shadow-lg z-50 ${isReconnecting ? 'bg-yellow-600' : 'bg-red-600'
          } text-white`}>
          <div className="flex items-center space-x-2">
            {isReconnecting && (
              <div className="animate-spin rounded-full h-4 w-4 border-2 border-white border-t-transparent"></div>
            )}
            <p className="text-sm">
              {isReconnecting ? 'Reconnecting...' : 'Connecting to server...'}
            </p>
          </div>
        </div>
      )}

      {/* Same identity opened in another tab. The socket will not reconnect
          on its own here — the other tab now owns it — so this replaces the
          generic connecting/reconnecting banner with an explanation and a
          way to reclaim this tab if the user wants to. */}
      {isReplacedByOtherTab && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-gray-900/95 backdrop-blur-sm p-4">
          <div className="max-w-sm w-full bg-gray-800 border border-gray-700 rounded-xl p-6 text-center shadow-2xl">
            <p className="text-white font-semibold mb-2">Pokytalk is open in another tab</p>
            <p className="text-sm text-gray-400 mb-5">
              Only one tab can be active at a time. This tab has been disconnected.
            </p>
            <button
              onClick={() => window.location.reload()}
              className="btn-primary w-full"
            >
              Use This Tab Instead
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
