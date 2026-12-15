import { useEffect, useRef, useState, useCallback } from 'react'
import { io, Socket } from 'socket.io-client'
import { User, UserFilters, WebRTCMessage, ChatMessage, ServerStats, ReportUserData } from '@/types'
import { setServerIceServers } from './useWebRTC'

// Dynamic backend URL detection - use same hostname as frontend
export const getBackendUrl = (): string => {
  // In browser, check if we're in local development first
  if (typeof window !== 'undefined') {
    const hostname = window.location.hostname
    const protocol = window.location.protocol === 'https:' ? 'https:' : 'http:'

    // Local development: localhost, 127.0.0.1, or local IP addresses (192.168.x.x, 10.x.x.x, etc.)
    const isLocalDev =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.startsWith('192.168.') ||
      hostname.startsWith('10.') ||
      hostname.startsWith('172.') ||
      hostname === 'SHAHZOORDESKTOP' ||
      hostname.match(/^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/) // Any IP address

    if (isLocalDev) {
      // For local development, always use same hostname with port 3001
      return `${protocol}//${hostname}:3001`
    }

    // Production domain mapping: pokytalk.com -> app.pokytalk.com
    if (hostname === 'pokytalk.com' || hostname === 'www.pokytalk.com') {
      return `${protocol}//app.pokytalk.com`
    }

    // For app.pokytalk.com, use same domain
    if (hostname === 'app.pokytalk.com') {
      return `${protocol}//app.pokytalk.com`
    }

    // If NEXT_PUBLIC_BACKEND_URL is explicitly set and we're not in local dev, use it
    if (process.env.NEXT_PUBLIC_BACKEND_URL) {
      return process.env.NEXT_PUBLIC_BACKEND_URL
    }

    // Fallback: use same hostname with port 3001
    return `${protocol}//${hostname}:3001`
  }

  // Fallback for SSR
  return 'http://localhost:3001'
}

const BACKEND_URL = getBackendUrl()

// Stable per-browser anonymous identity. Lets a returning/refreshing visitor
// keep the same server-side user id so "Call Back" and online status work.
const CLIENT_ID_KEY = 'pokytalk_client_id'
const CALL_HISTORY_KEY = 'pokytalk_call_history'

function genUuid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function getClientId(): string | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY)
    if (!id) {
      id = genUuid()
      localStorage.setItem(CLIENT_ID_KEY, id)
    }
    return id
  } catch {
    return undefined
  }
}

function getHistoryPartnerIds(): string[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(CALL_HISTORY_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw)
    return Array.isArray(arr)
      ? arr.map((e: any) => e?.partnerId).filter((x: any): x is string => typeof x === 'string').slice(0, 50)
      : []
  } catch {
    return []
  }
}

export function useSocket() {
  const [socket, setSocket] = useState<Socket | null>(null)
  const [isConnected, setIsConnected] = useState(false)
  const [isReconnecting, setIsReconnecting] = useState(false)
  // True once the server confirms another tab took over this identity. The
  // socket will not auto-reconnect after this (see the disconnect handler
  // below), so this is a terminal state for the current tab, not a blip.
  const [isReplacedByOtherTab, setIsReplacedByOtherTab] = useState(false)
  // Partner's socket dropped mid-call and the server is holding the call open
  // for them (reconnect grace period).
  const [isPartnerReconnecting, setIsPartnerReconnecting] = useState(false)
  const [user, setUser] = useState<User | null>(null)
  const [stats, setStats] = useState<ServerStats | null>(null)
  const [isWaiting, setIsWaiting] = useState(false)
  const [partner, setPartner] = useState<User | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [blockedUsers, setBlockedUsers] = useState<string[]>([])
  const [onlineUsers, setOnlineUsers] = useState<Set<string>>(new Set())
  const [incomingCallbackRequest, setIncomingCallbackRequest] = useState<{
    requestId: string
    fromUserId: string
    fromCountry?: string
    originalCallTimestamp?: Date
    originalCallCountry?: string
  } | null>(null)

  // Preserve call state during disconnection
  const preservedPartnerRef = useRef<User | null>(null)
  const preservedSessionIdRef = useRef<string | null>(null)
  // Track our own userId across reconnects so we can resume identity (not create a new user)
  const userIdRef = useRef<string | null>(null)

  // Callbacks for moderation events (set by components)
  const moderationCallbacksRef = useRef<{
    onReportSuccess?: (message: string) => void
    onReportError?: (error: string) => void
    onBlockSuccess?: (message: string) => void
    onBlockError?: (error: string) => void
    onSuspiciousBehavior?: (data: { message: string; reasons: string[] }) => void
    onModerationWarning?: (message: string) => void
    onChatError?: (message: string) => void
  }>({})

  // Callbacks for callback request events (set by components)
  const callbackCallbacksRef = useRef<{
    onCallbackRequestReceived?: (data: {
      requestId: string
      fromUserId: string
      fromCountry?: string
      originalCallTimestamp?: Date
      originalCallCountry?: string
    }) => void
    onCallbackRequestAccepted?: (data: {
      requestId: string
      partner: User
      sessionId: string
      initiatorId: string
    }) => void
    onCallbackRequestDeclined?: (data: { requestId: string; message: string }) => void
    onCallbackRequestExpired?: (data: { requestId: string }) => void
    onCallbackMutual?: (data: {
      partner: User
      sessionId: string
      initiatorId: string
    }) => void
  }>({})

  useEffect(() => {
    console.log('Attempting to connect to:', BACKEND_URL)
    const newSocket = io(BACKEND_URL, {
      transports: ['polling', 'websocket'],  // Try polling first, then upgrade to websocket
      autoConnect: true,
      withCredentials: true,
      // Enhanced reconnection settings
      reconnection: true,
      reconnectionDelay: 1000, // Start with 1 second
      reconnectionDelayMax: 10000, // Max 10 seconds between attempts
      reconnectionAttempts: Infinity, // Keep trying indefinitely
      timeout: 20000, // Connection timeout
    })

    newSocket.on('connect', async () => {
      setIsConnected(true)
      setIsReconnecting(false)
      setIsReplacedByOtherTab(false)
      console.log('✅ Connected to server')

      // Short-lived TURN credentials from the backend (null when the backend
      // has none configured; the WebRTC hook then uses its build-time values).
      newSocket.emit('ice:config', (cfg: { iceServers?: RTCIceServer[] } | null) => {
        setServerIceServers(cfg?.iceServers || null)
      })

      // If we already have an identity, this is a reconnect — ask the server to
      // resume our existing user (and live call) rather than minting a new one.
      // The server replies with user:reconnect:success or :failed.
      if (userIdRef.current) {
        console.log('🔄 Reconnecting — resuming identity', userIdRef.current)
        newSocket.emit('user:reconnect', {
          userId: userIdRef.current,
          sessionId: preservedSessionIdRef.current || undefined,
        })
      } else {
        // First connection (or returning visitor): register/reclaim our
        // persistent identity so call history + online status stay coherent.
        // Country is detected server-side from the request IP.
        const clientId = getClientId()
        newSocket.emit('user:connect', { ...(clientId ? { clientId } : {}) })
      }
    })

    newSocket.on('disconnect', (reason) => {
      setIsConnected(false)
      console.log('❌ Disconnected from server:', reason)

      // 'io server disconnect' only happens when the server explicitly called
      // socket.disconnect() — the only place that does this is rebindSocket()
      // evicting a stale socket because this identity's clientId (shared via
      // localStorage across every tab) reconnected from another tab. Per
      // socket.io-client, this reason does NOT auto-reconnect, so this tab is
      // done: show a clear message instead of an indefinite reconnect spinner.
      if (reason === 'io server disconnect') {
        setIsReplacedByOtherTab(true)
        setIsReconnecting(false)
        setIsWaiting(false)
        return
      }

      // Note: this handler closes over the initial render's state, so `partner`
      // and `sessionId` here are stale — we rely on the preserved refs (kept
      // current by the match/reconnect handlers) to know if a call is live.
      if (preservedSessionIdRef.current) {
        console.log('💾 Call in progress — showing reconnecting state, will resume on reconnect')
        setIsReconnecting(true)
      }

      // Keep partner/sessionId and userId so the reconnect handshake can resume.
      // Only clear the transient waiting state.
      setIsWaiting(false)
    })

    // Sent just before the server-initiated disconnect above; mainly useful
    // for confirming the reason from server logs / future diagnostics.
    newSocket.on('identity:replaced', () => {
      console.log('🔁 This identity was reclaimed by another tab')
    })

    newSocket.on('reconnect_attempt', (attemptNumber) => {
      setIsReconnecting(true)
      console.log(`🔄 Reconnection attempt ${attemptNumber}`)
    })

    newSocket.on('reconnect', (attemptNumber) => {
      setIsReconnecting(false)
      console.log(`✅ Reconnected after ${attemptNumber} attempts`)
    })

    newSocket.on('reconnect_error', (error) => {
      console.log('⚠️ Reconnection error:', error)
      setIsReconnecting(true)
    })

    newSocket.on('reconnect_failed', () => {
      console.error('❌ Reconnection failed - will keep trying')
      setIsReconnecting(true)
    })

    newSocket.on('user:connect', (userData: User) => {
      console.log('Received user:connect response:', userData)
      setUser(userData)
      userIdRef.current = userData.id
      // Add user to online users
      setOnlineUsers(prev => new Set(prev).add(userData.id))
      // Ask which of our call-history partners are currently online.
      const historyIds = getHistoryPartnerIds()
      if (historyIds.length > 0) {
        newSocket.emit('presence:query', historyIds)
      }
    })

    // Presence bootstrap result — seed online status for history partners.
    newSocket.on('presence:result', (ids: string[]) => {
      if (!Array.isArray(ids)) return
      console.log('👥 Presence result:', ids)
      setOnlineUsers(prev => {
        const next = new Set(prev)
        ids.forEach(id => next.add(id))
        return next
      })
    })

    // Reconnect handshake succeeded — the server restored our user (and call).
    newSocket.on('user:reconnect:success', (data: {
      user: User
      inCall: boolean
      partner?: User | null
      sessionId?: string
      initiatorId?: string
    }) => {
      console.log('✅ Reconnect success:', data)
      setUser(data.user)
      userIdRef.current = data.user.id
      setOnlineUsers(prev => new Set(prev).add(data.user.id))
      setIsReconnecting(false)
      const historyIds = getHistoryPartnerIds()
      if (historyIds.length > 0) {
        newSocket.emit('presence:query', historyIds)
      }

      if (data.inCall && data.partner && data.sessionId) {
        setPartner(data.partner)
        setSessionId(data.sessionId)
        preservedPartnerRef.current = data.partner
        preservedSessionIdRef.current = data.sessionId
        setIsWaiting(false)
        if (data.initiatorId) {
          // @ts-expect-error augment runtime value
          newSocket.__webrtcInitiatorId = data.initiatorId
        }
        // Refresh chat history for the resumed session.
        newSocket.emit('chat:history', data.sessionId)
      } else {
        // No live call on the server — clear any stale call state.
        setPartner(null)
        setSessionId(null)
        preservedPartnerRef.current = null
        preservedSessionIdRef.current = null
      }
    })

    // Reconnect handshake failed (grace period expired / unknown user) — start fresh.
    newSocket.on('user:reconnect:failed', async (data: { reason?: string }) => {
      console.log('⚠️ Reconnect failed:', data?.reason, '— registering as a new user')
      setPartner(null)
      setSessionId(null)
      setMessages([])
      preservedPartnerRef.current = null
      preservedSessionIdRef.current = null
      userIdRef.current = null
      setIsWaiting(false)
      setIsReconnecting(false)
      const clientId = getClientId()
      newSocket.emit('user:connect', { ...(clientId ? { clientId } : {}) })
    })

    // Partner temporarily dropped (grace period) — informational.
    newSocket.on('call:partner-reconnecting', (data: { sessionId: string }) => {
      console.log('📴 Partner is reconnecting for session', data.sessionId)
      if (data.sessionId === preservedSessionIdRef.current) setIsPartnerReconnecting(true)
    })

    newSocket.on('call:partner-reconnected', (data: { sessionId: string }) => {
      console.log('📶 Partner reconnected for session', data.sessionId)
      setIsPartnerReconnecting(false)
    })

    // Track online/offline status for call history
    newSocket.on('user:online', (userId: string) => {
      console.log('👤 User online:', userId)
      setOnlineUsers(prev => new Set(prev).add(userId))
    })

    newSocket.on('user:offline', (userId: string) => {
      console.log('👤 User offline:', userId)
      setOnlineUsers(prev => {
        const updated = new Set(prev)
        updated.delete(userId)
        return updated
      })
    })

    newSocket.on('call:waiting', () => {
      setIsWaiting(true)
    })

    newSocket.on('call:matched', (partnerData: User, sessionId: string, initiatorId?: string) => {
      console.log('📞 call:matched received:', {
        partnerId: partnerData.id,
        partnerCountry: partnerData.country || 'undefined',
        sessionId,
        initiatorId,
        fullPartnerData: partnerData
      })
      setPartner(partnerData)
      setSessionId(sessionId)
      setIsPartnerReconnecting(false)
      // Update preserved state
      preservedPartnerRef.current = partnerData
      preservedSessionIdRef.current = sessionId
      setIsWaiting(false)
      if (initiatorId) {
        // Store initiatorId on socket instance for quick access by components
        // @ts-expect-error augment runtime value
        newSocket.__webrtcInitiatorId = initiatorId
      }
      console.log('✅ Matched with partner:', partnerData.id, 'Country:', partnerData.country || 'Not set')
    })

    newSocket.on('call:ended', (sessionId: string, reason?: string) => {
      setIsPartnerReconnecting(false)
      setPartner(null)
      setSessionId(null)
      setMessages([])
      // Clear preserved state
      preservedPartnerRef.current = null
      preservedSessionIdRef.current = null
      setIsWaiting(false) // Reset waiting state when call ends
      console.log('Call ended', reason ? `(reason: ${reason})` : '')
    })

    newSocket.on('chat:message', (message: ChatMessage) => {
      setMessages(prev => [...prev, message])
    })

    newSocket.on('chat:history', (history: ChatMessage[]) => {
      setMessages(history)
    })

    newSocket.on('stats:update', (statsData: ServerStats) => {
      setStats(statsData)
    })

    newSocket.on('error', (message: string) => {
      console.error('Socket error:', message)
    })

    newSocket.on('connect_error', (error) => {
      console.error('Socket connection error:', error)
    })

    // Moderation event listeners
    newSocket.on('user:report:success', (data: { message: string; reportId: string }) => {
      console.log('✅ Report submitted successfully:', data)
      moderationCallbacksRef.current.onReportSuccess?.(data.message)
    })

    newSocket.on('user:report:error', (error: string) => {
      console.error('❌ Report error:', error)
      moderationCallbacksRef.current.onReportError?.(error)
    })

    newSocket.on('user:block:success', (data: { message: string; blockedUserId: string }) => {
      console.log('✅ User blocked successfully:', data)
      setBlockedUsers(prev => {
        if (!prev.includes(data.blockedUserId)) {
          return [...prev, data.blockedUserId]
        }
        return prev
      })
      moderationCallbacksRef.current.onBlockSuccess?.(data.message)
    })

    newSocket.on('user:block:error', (error: string) => {
      console.error('❌ Block error:', error)
      moderationCallbacksRef.current.onBlockError?.(error)
    })

    newSocket.on('user:unblock:success', (data: { unblockedUserId: string }) => {
      console.log('✅ User unblocked successfully:', data)
      setBlockedUsers(prev => prev.filter(id => id !== data.unblockedUserId))
    })

    newSocket.on('user:blocked:list', (blockedUserIds: string[]) => {
      console.log('📋 Blocked users list:', blockedUserIds)
      setBlockedUsers(blockedUserIds)
    })

    newSocket.on('moderation:suspicious', (data: { message: string; reasons: string[] }) => {
      console.warn('⚠️ Suspicious behavior detected:', data)
      moderationCallbacksRef.current.onSuspiciousBehavior?.(data)
    })

    newSocket.on('moderation:warning', (data: { message: string; reportCount?: number }) => {
      console.warn('⚠️ Moderation warning:', data)
      moderationCallbacksRef.current.onModerationWarning?.(data.message)
    })

    // Banned by a moderator: stop the auto-reconnect loop and tell the user why.
    newSocket.on('moderation:banned', (data: { reason: string; expiresAt: string | null }) => {
      newSocket.io.opts.reconnection = false
      const until = data.expiresAt ? ` until ${new Date(data.expiresAt).toLocaleString()}` : ''
      window.alert(`You have been banned from Pokytalk${until}.\nReason: ${data.reason}`)
    })

    // Admin announcement (e.g. upcoming maintenance), shown as a dismissable banner.
    newSocket.on('admin:broadcast', (data: { message: string }) => {
      if (typeof document === 'undefined' || !data?.message) return
      document.getElementById('pokytalk-broadcast')?.remove()
      const el = document.createElement('div')
      el.id = 'pokytalk-broadcast'
      el.setAttribute('role', 'status')
      el.style.cssText =
        'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:9999;max-width:90vw;' +
        'background:#111827;color:#fff;padding:10px 40px 10px 16px;border-radius:10px;' +
        'box-shadow:0 6px 24px rgba(0,0,0,.3);font:14px/1.4 system-ui,sans-serif'
      el.textContent = data.message
      const close = document.createElement('button')
      close.textContent = '×'
      close.setAttribute('aria-label', 'Dismiss')
      close.style.cssText =
        'position:absolute;right:10px;top:6px;background:none;border:0;color:#fff;font-size:20px;cursor:pointer'
      close.onclick = () => el.remove()
      el.appendChild(close)
      document.body.appendChild(el)
    })

    newSocket.on('chat:error', (message: string) => {
      console.error('❌ Chat error:', message)
      moderationCallbacksRef.current.onChatError?.(message)
    })

    // Callback request event listeners
    newSocket.on('callback:request:received', (data: {
      requestId: string
      fromUserId: string
      fromCountry?: string
      originalCallTimestamp?: string
      originalCallCountry?: string
    }) => {
      console.log('📞 Callback request received:', data)
      const requestData = {
        ...data,
        originalCallTimestamp: data.originalCallTimestamp ? new Date(data.originalCallTimestamp) : undefined
      }
      setIncomingCallbackRequest(requestData)
      callbackCallbacksRef.current.onCallbackRequestReceived?.(requestData)
    })

    newSocket.on('callback:request:accepted', (data: {
      requestId: string
      partner: User
      sessionId: string
      initiatorId: string
    }) => {
      console.log('✅ Callback request accepted:', data)
      setIncomingCallbackRequest(null)
      setPartner(data.partner)
      setSessionId(data.sessionId)
      preservedPartnerRef.current = data.partner
      preservedSessionIdRef.current = data.sessionId
      setIsWaiting(false)
      // Store initiatorId on socket instance
      // @ts-expect-error augment runtime value
      newSocket.__webrtcInitiatorId = data.initiatorId
      callbackCallbacksRef.current.onCallbackRequestAccepted?.(data)
    })

    newSocket.on('callback:request:declined', (data: { requestId: string; message: string }) => {
      console.log('❌ Callback request declined:', data)
      setIncomingCallbackRequest(null)
      callbackCallbacksRef.current.onCallbackRequestDeclined?.(data)
    })

    newSocket.on('callback:request:expired', (data: { requestId: string }) => {
      console.log('⏰ Callback request expired:', data)
      setIncomingCallbackRequest(null)
      callbackCallbacksRef.current.onCallbackRequestExpired?.(data)
    })

    newSocket.on('callback:mutual', (data: {
      partner: User
      sessionId: string
      initiatorId: string
    }) => {
      console.log('🤝 Mutual callback detected:', data)
      setPartner(data.partner)
      setSessionId(data.sessionId)
      preservedPartnerRef.current = data.partner
      preservedSessionIdRef.current = data.sessionId
      setIsWaiting(false)
      // Store initiatorId on socket instance
      // @ts-expect-error augment runtime value
      newSocket.__webrtcInitiatorId = data.initiatorId
      callbackCallbacksRef.current.onCallbackMutual?.(data)
    })

    newSocket.on('callback:request:queued', (data: { requestId: string; message: string }) => {
      console.log('⏳ Callback request queued:', data)
    })

    newSocket.on('callback:request:available', (data: { requestId: string; message: string }) => {
      console.log('✅ Callback target is now available:', data)
    })

    newSocket.on('callback:request:sent', (data: { requestId: string; message: string }) => {
      console.log('📤 Callback request sent:', data)
    })

    newSocket.on('callback:request:cancelled', (data: { requestId: string }) => {
      console.log('🚫 Callback request cancelled:', data)
      if (incomingCallbackRequest?.requestId === data.requestId) {
        setIncomingCallbackRequest(null)
      }
    })

    newSocket.on('callback:request:error', (data: { message: string }) => {
      console.error('❌ Callback request error:', data)
    })

    newSocket.on('callback:accept:error', (data: { message: string }) => {
      console.error('❌ Callback accept error:', data)
      // Dismiss the modal so the user isn't stuck tapping a dead request.
      setIncomingCallbackRequest(null)
    })

    newSocket.on('callback:decline:error', (data: { message: string }) => {
      console.error('❌ Callback decline error:', data)
    })

    newSocket.on('callback:cancel:error', (data: { message: string }) => {
      console.error('❌ Callback cancel error:', data)
    })

    setSocket(newSocket)

    return () => {
      newSocket.close()
    }
  }, [])

  const connectUser = (age?: number, country?: string) => {
    if (socket) {
      socket.emit('user:connect', { age, country })
    }
  }

  const requestCall = (filters?: UserFilters) => {
    if (socket) {
      socket.emit('call:request', filters || {})
    }
  }

  const endCall = () => {
    if (socket) {
      socket.emit('call:end')
    }
  }

  const sendMessage = (content: string) => {
    if (socket && sessionId) {
      socket.emit('chat:message', { sessionId, content })
    }
  }

  const requestChatHistory = () => {
    if (socket && sessionId) {
      socket.emit('chat:history', sessionId)
    }
  }

  const sendWebRTCMessage = (message: WebRTCMessage) => {
    if (socket) {
      socket.emit(`webrtc:${message.type}`, message)
    }
  }

  // Session id as of the latest socket event — updated synchronously in the
  // event handlers, so it is correct even for signals delivered in the same
  // tick as call:matched (before React has re-rendered with the new state).
  const getCurrentSessionId = useCallback(() => preservedSessionIdRef.current, [])

  const toggleMute = (isMuted: boolean) => {
    if (socket) {
      socket.emit('audio:mute', isMuted)
    }
  }

  const reportUser = useCallback((data: ReportUserData) => {
    if (socket) {
      socket.emit('user:report', data)
    }
  }, [socket])

  const blockUser = useCallback((blockedUserId: string) => {
    if (socket) {
      socket.emit('user:block', blockedUserId)
    }
  }, [socket])

  const unblockUser = useCallback((unblockedUserId: string) => {
    if (socket) {
      socket.emit('user:unblock', unblockedUserId)
    }
  }, [socket])

  const getBlockedUsers = useCallback(() => {
    if (socket) {
      socket.emit('user:blocked:list')
    }
  }, [socket])

  const setModerationCallbacks = useCallback((callbacks: typeof moderationCallbacksRef.current) => {
    moderationCallbacksRef.current = callbacks
  }, [])

  const setCallbackCallbacks = useCallback((callbacks: typeof callbackCallbacksRef.current) => {
    callbackCallbacksRef.current = callbacks
  }, [])

  // Callback request functions
  const requestCallback = useCallback((toUserId: string, originalCallTimestamp?: Date, originalCallCountry?: string) => {
    if (socket) {
      socket.emit('callback:request', {
        toUserId,
        originalCallTimestamp,
        originalCallCountry
      })
    }
  }, [socket])

  const acceptCallback = useCallback((requestId: string) => {
    if (socket) {
      socket.emit('callback:accept', requestId)
    }
  }, [socket])

  const declineCallback = useCallback((requestId: string) => {
    if (socket) {
      socket.emit('callback:decline', requestId)
    }
    // Close the modal immediately on decline (the server reply doesn't target us).
    setIncomingCallbackRequest(null)
  }, [socket])

  const cancelCallback = useCallback((requestId: string) => {
    if (socket) {
      socket.emit('callback:cancel', requestId)
    }
  }, [socket])

  // Load blocked users list on mount
  useEffect(() => {
    if (socket && isConnected) {
      getBlockedUsers()
    }
  }, [socket, isConnected, getBlockedUsers])

  return {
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
    onlineUsers,
    incomingCallbackRequest,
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
    setCallbackCallbacks,
    requestCallback,
    acceptCallback,
    declineCallback,
    cancelCallback,
  }
}
