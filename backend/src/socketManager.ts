import { Server, Socket } from 'socket.io';
import { UserManager } from './userManager';
import { CallManager } from './callManager';
import { StatsManager } from './statsManager';
import { GameManager } from './gameManager';
import { ModerationManager } from './moderationManager';
import { CallbackManager } from './callbackManager';
import { createHmac } from 'crypto';
import { User, UserFilters, WebRTCMessage, ChatMessage, HangmanSetWordData, HangmanGuessData, ReportUserData, CallbackRequestData, ReportReason } from './types';

const REPORT_REASONS: ReportReason[] = ['harassment', 'inappropriate_content', 'spam', 'scam', 'personal_info_request', 'other'];

const DEBUG = process.env.DEBUG === 'true';
const MAX_CHAT_LENGTH = 2000;
// How long a matched pair has to get audio flowing before the server gives up.
// Long enough for the client to run ~3 coordinated restart attempts.
const WEBRTC_CONNECT_TIMEOUT_MS = 45000;
// Lifetime of ephemeral TURN credentials handed out by ice:config.
const TURN_CREDENTIAL_TTL_SEC = 6 * 60 * 60;

export class SocketManager {
  // Track pending WebRTC connection timeouts: sessionId -> timeout handle
  private webrtcTimeouts: Map<string, NodeJS.Timeout> = new Map();

  // Track grace-period cleanup timers for users who dropped mid-call: userId -> timeout handle.
  // A brief network blip (mobile handoff, tab backgrounding) should not instantly kill the call.
  private disconnectTimeouts: Map<string, NodeJS.Timeout> = new Map();
  private readonly RECONNECT_GRACE_MS = 30000; // 30s window to reconnect before the call is torn down

  // Last known client IP per user id, for admin bans and report context. Never sent to other users.
  private userIps: Map<string, string> = new Map();

  constructor(
    private io: Server,
    private userManager: UserManager,
    private callManager: CallManager,
    private statsManager: StatsManager,
    private gameManager: GameManager,
    private moderationManager: ModerationManager,
    private callbackManager: CallbackManager
  ) {
    this.setupSocketHandlers();
    this.startStatsUpdateInterval();
    this.startCleanupInterval();
    this.startMatchingInterval();
  }

  private setupSocketHandlers(): void {
    this.io.on('connection', (socket: Socket) => {
      console.log(`🔌 New connection: ${socket.id} from ${socket.handshake.address}`);

      // Handle user connection
      socket.on('user:connect', async (data: { age?: number; country?: string; clientId?: string }) => {
        console.log(`📝 User connect request from ${socket.id}:`, data);

        try {
          const clientIP = this.getClientIp(socket);
          const clientIdForBan = this.isValidUuid(data.clientId) ? data.clientId : undefined;
          if (this.rejectIfBanned(socket, clientIdForBan, clientIP)) return;

          // Identity reclaim: if the client presents a known persistent id, rebind
          // to the existing record instead of minting a new one. This keeps call
          // history "online" status accurate and restores any in-progress call.
          const clientId = this.isValidUuid(data.clientId) ? data.clientId : undefined;
          if (clientId && this.userManager.getUser(clientId)) {
            console.log(`♻️ Reclaiming existing identity ${clientId} on socket ${socket.id}`);
            this.rebindSocket(socket, clientId);
            if (clientIP) this.userIps.set(clientId, clientIP);
            const user = this.userManager.getUser(clientId)!;
            socket.emit('user:connect', user);

            const session = this.callManager.getSessionByUser(clientId);
            if (session && session.isActive) {
              const partnerId = this.callManager.getPartnerId(session.id, clientId);
              const partner = partnerId ? this.userManager.getUser(partnerId) : undefined;
              const initiatorId = session.user1Id < session.user2Id ? session.user1Id : session.user2Id;
              socket.emit('user:reconnect:success', {
                user,
                inCall: true,
                partner: partner || null,
                sessionId: session.id,
                initiatorId
              });
              if (partner) {
                this.io.to(partner.socketId).emit('call:partner-reconnected', { sessionId: session.id });
              }
            }
            this.updateStats();
            return;
          }

          // Auto-detect country from IP if not provided
          let detectedCountry = data.country;
          if (!detectedCountry) {
            if (clientIP) {
              console.log(`🌍 Detecting country for IP: ${clientIP}`);
              detectedCountry = await this.userManager.getCountryByIP(clientIP) || undefined;
              if (detectedCountry) {
                console.log(`✅ Detected country: ${detectedCountry} for IP: ${clientIP}`);
              } else {
                console.log(`⚠️ Could not detect country for IP: ${clientIP} - this may be a local/private IP`);
              }
            }
          }

          const user = this.userManager.createUser(socket.id, data.age, detectedCountry, clientId);
          socket.data.userId = user.id;
          if (clientIP) this.userIps.set(user.id, clientIP);

          socket.emit('user:connect', user);
          this.updateStats();
          this.logFunnel('connect', { userId: user.id, country: user.country || null });

          // Emit user:online event for call history tracking
          this.io.emit('user:online', user.id);

          console.log(`✅ User connected successfully: ${user.id} (Age: ${user.age}, Country: ${user.country || 'Not detected'})`);
        } catch (error) {
          console.error(`❌ Error creating user for ${socket.id}:`, error);
        }
      });

      // Handle reconnection — restore an existing user (and their live call) after
      // a socket drop, instead of forcing a brand-new identity.
      socket.on('user:reconnect', (data: { userId?: string; sessionId?: string }) => {
        const userId = data?.userId;
        console.log(`🔄 Reconnect request from ${socket.id}:`, data);

        if (!userId) {
          socket.emit('user:reconnect:failed', { reason: 'no-user-id' });
          return;
        }

        if (this.rejectIfBanned(socket, userId, this.getClientIp(socket))) return;

        const user = this.userManager.getUser(userId);
        if (!user) {
          // Grace period expired, or this user was never known here — client must connect fresh.
          console.log(`⚠️ Reconnect failed: user ${userId} no longer exists`);
          socket.emit('user:reconnect:failed', { reason: 'expired' });
          return;
        }

        // Re-associate the new socket with the existing user record (cancels the
        // grace-period cleanup and evicts any stale socket for this identity).
        this.rebindSocket(socket, userId);

        // If the user was in an active call, hand the state back so the client can resume.
        const session = this.callManager.getSessionByUser(userId);
        if (session && session.isActive) {
          const partnerId = this.callManager.getPartnerId(session.id, userId);
          const partner = partnerId ? this.userManager.getUser(partnerId) : undefined;
          const initiatorId = session.user1Id < session.user2Id ? session.user1Id : session.user2Id;

          console.log(`✅ Reconnected ${userId} into active session ${session.id}`);
          socket.emit('user:reconnect:success', {
            user: this.userManager.getUser(userId),
            inCall: true,
            partner: partner || null,
            sessionId: session.id,
            initiatorId
          });

          // Let the partner know the peer is back (so it can renegotiate WebRTC if needed).
          if (partner) {
            this.io.to(partner.socketId).emit('call:partner-reconnected', { sessionId: session.id });
          }
        } else {
          console.log(`✅ Reconnected ${userId} (no active call)`);
          socket.emit('user:reconnect:success', {
            user: this.userManager.getUser(userId),
            inCall: false
          });
        }

        this.updateStats();
      });

      // Presence bootstrap: client asks which of its call-history partners are
      // online right now, so the "Call Back" online dots are accurate after a
      // fresh page load (online events only fire for changes going forward).
      socket.on('presence:query', (partnerIds: unknown) => {
        if (!Array.isArray(partnerIds)) {
          socket.emit('presence:result', []);
          return;
        }
        const online = partnerIds
          .filter((id): id is string => typeof id === 'string')
          .slice(0, 50)
          .filter(id => {
            const u = this.userManager.getUser(id);
            return !!(u && u.isConnected);
          });
        socket.emit('presence:result', online);
      });

      // Handle call request
      socket.on('call:request', (filters: UserFilters) => {
        const userId = socket.data.userId;
        console.log(`📞 Call request from ${userId} (${socket.id}) with filters:`, filters);

        if (!userId) {
          console.error(`❌ No userId found for socket ${socket.id}`);
          return;
        }

        const user = this.userManager.getUser(userId);
        if (!user) {
          console.error(`❌ User not found: ${userId}`);
          return;
        }

        if (!this.allowEvent(socket, 'call:request', 20, 60000)) return;

        // Add user to waiting queue with filters
        this.userManager.addToQueue(userId, filters);
        this.userManager.updateUser(userId, { isInCall: false, partnerId: undefined });
        console.log(`⏳ User ${userId} added to waiting queue`);
        this.logFunnel('call_request', {
          userId,
          hasFilters: !!(filters && (filters.minAge || filters.maxAge || (filters.countries && filters.countries.length))),
        });

        // Try to find a partner (with filters first)
        this.attemptMatch(userId, socket, filters);

        // Also try to match other waiting users with this new user
        this.tryMatchWaitingUsers(userId);
      });

      // Handle call end
      socket.on('call:end', () => {
        const userId = socket.data.userId;
        console.log(`📞 Call end request from ${userId} (${socket.id})`);

        if (!userId) {
          console.error(`❌ No userId found for socket ${socket.id}`);
          return;
        }

        const user = this.userManager.getUser(userId);
        if (!user) {
          console.error(`❌ User not found: ${userId}`);
          return;
        }

        // Always try to find and end an active session for this user,
        // regardless of partnerId state (fixes race where partnerId is stale)
        const result = this.callManager.forceEndSessionByUser(userId);
        if (result) {
          const { session, partnerId } = result;
          console.log(`📋 Ending session: ${session.id}`);
          this.logCallEnd(session, 'hangup');

          // Cancel the WebRTC connection timeout if pending
          this.clearWebRTCTimeout(session.id);

          // Clean up any active games for this session
          this.gameManager.cleanupSession(session.id);

          // Notify the user who initiated the hang up
          socket.emit('call:ended', session.id, 'normal');

          // Notify partner
          const partner = this.userManager.getUser(partnerId);
          if (partner) {
            console.log(`📢 Notifying partner ${partner.id} about call end`);
            this.io.to(partner.socketId).emit('call:ended', session.id, 'partner_disconnect');
            this.userManager.updateUser(partner.id, { isInCall: false, partnerId: undefined });

            // Check for pending callback requests for the partner
            this.checkPendingCallbackRequests(partner.id);
          } else {
            console.error(`❌ Partner not found: ${partnerId}`);
          }

          // Check for pending callback requests for the user who ended the call
          this.checkPendingCallbackRequests(userId);
        } else {
          console.log(`⚠️ No active session for user ${userId}, removing from queue`);
          this.userManager.removeFromQueue(userId);
          // Still notify the user to clear their state
          socket.emit('call:ended', '', 'normal');
        }

        // Update user state
        this.userManager.updateUser(userId, { isInCall: false, partnerId: undefined });
        this.userManager.unlockForMatching(userId);
        this.updateStats();

        console.log(`✅ Call ended successfully: ${userId}`);
      });

      // Handle WebRTC signaling.
      // Signals are only relayed to the sender's partner in their *current*
      // active session, and `from`/`sessionId` are stamped server-side. Without
      // this, any client could inject SDP into someone else's call, and late
      // ICE candidates from a previous call leaked into the next one.
      const relaySignal = (event: string) => (msg: { to?: string; [key: string]: unknown }) => {
        const userId = socket.data.userId;
        if (!userId || !msg || typeof msg !== 'object') return;

        const session = this.callManager.getSessionByUser(userId);
        if (!session) return;
        const partnerId = this.callManager.getPartnerId(session.id, userId);
        if (!partnerId || (msg.to && msg.to !== partnerId)) return;

        const partner = this.userManager.getUser(partnerId);
        if (!partner) return;

        if (DEBUG) console.log(`📡 ${event} ${userId} → ${partnerId} (session ${session.id})`);
        this.io.to(partner.socketId).emit(event, { ...msg, from: userId, to: partnerId, sessionId: session.id });
      };

      socket.on('webrtc:offer', relaySignal('webrtc:offer'));
      socket.on('webrtc:answer', relaySignal('webrtc:answer'));
      socket.on('webrtc:ice-candidate', relaySignal('webrtc:ice-candidate'));
      // Either side asks both peers to tear down and rebuild the connection
      // (ICE failed / timed out). Relayed like any other signal so it stays
      // ordered with respect to the offer that follows it.
      socket.on('webrtc:restart', relaySignal('webrtc:restart'));

      // ICE server config for this client. With TURN_SECRET set (coturn
      // `use-auth-secret` / `static-auth-secret`), hands out short-lived
      // per-user credentials instead of the static ones baked into the
      // frontend bundle. Returns null when unconfigured so the client keeps
      // its env fallback.
      socket.on('ice:config', (ack?: (cfg: { iceServers: unknown[]; ttl: number } | null) => void) => {
        if (typeof ack !== 'function') return;
        ack(this.buildIceConfig(socket.data.userId || socket.id));
      });

      // Handle WebRTC connection confirmation from client
      socket.on('call:webrtc-connected', (data: { sessionId: string }) => {
        const userId = socket.data.userId;
        console.log(`✅ WebRTC P2P connection confirmed by ${userId} for session ${data.sessionId}`);

        // Clear the connection timeout — the call is successfully connected
        this.clearWebRTCTimeout(data.sessionId);

        // Record first P2P confirmation for this session (funnel: match -> real conversation).
        const session = this.callManager.getSession(data.sessionId);
        if (session && !session.webrtcConnected) {
          this.callManager.markWebRTCConnected(data.sessionId);
          this.logFunnel('webrtc_connected', { sessionId: data.sessionId, userId });
        }
      });

      // Handle chat messages
      socket.on('chat:message', (data: { sessionId: string; content: string }) => {
        const userId = socket.data.userId;
        if (!userId) return;
        if (!data || typeof data.content !== 'string' || typeof data.sessionId !== 'string') return;

        const content = data.content.trim().slice(0, MAX_CHAT_LENGTH);
        if (!content) return;

        // The sender must be a participant of that (active) session.
        const partnerId = this.callManager.getPartnerId(data.sessionId, userId);
        const session = this.callManager.getSession(data.sessionId);
        if (!partnerId || !session || !session.isActive) {
          socket.emit('chat:error', 'You are not in this conversation');
          return;
        }

        if (!this.allowEvent(socket, 'chat', 10, 10000)) {
          socket.emit('chat:error', 'You are sending messages too fast');
          return;
        }

        const partner = this.userManager.getUser(partnerId);

        // Check for suspicious behavior
        const detection = this.moderationManager.detectSuspiciousBehavior(content);
        if (detection.isSuspicious && partner) {
          this.io.to(partner.socketId).emit('moderation:suspicious', {
            message: 'Suspicious behavior detected in the conversation',
            reasons: detection.reasons
          });
        }

        // Check if user is blocked by partner
        if (partner && this.moderationManager.isBlocked(partner.id, userId)) {
          socket.emit('chat:error', 'You have been blocked by this user');
          return;
        }

        const message = this.callManager.addMessage(data.sessionId, userId, content);
        if (!message) return;
        if (partner) this.io.to(partner.socketId).emit('chat:message', message);
        socket.emit('chat:message', message);
      });

      // Handle chat history request — participants only.
      socket.on('chat:history', (sessionId: string) => {
        const userId = socket.data.userId;
        if (!userId || typeof sessionId !== 'string') return;
        if (!this.callManager.getPartnerId(sessionId, userId)) {
          socket.emit('chat:history', []);
          return;
        }
        socket.emit('chat:history', this.callManager.getSessionMessages(sessionId));
      });

      // ==================== MODERATION EVENTS ====================

      // Handle user report
      socket.on('user:report', (data: ReportUserData) => {
        const userId = socket.data.userId;
        console.log(`🚨 User report from ${userId} against ${data.reportedUserId}:`, data.reason);

        if (!userId) {
          console.error(`❌ No userId found for report from socket ${socket.id}`);
          socket.emit('user:report:error', 'Not authenticated');
          return;
        }

        if (userId === data.reportedUserId) {
          socket.emit('user:report:error', 'Cannot report yourself');
          return;
        }

        if (!this.allowEvent(socket, 'user:report', 10, 60000)) return;

        const reportedUser = this.userManager.getUser(data.reportedUserId);
        if (!reportedUser) {
          socket.emit('user:report:error', 'User not found');
          return;
        }

        // Create report
        const report = this.moderationManager.reportUser(
          userId,
          data.reportedUserId,
          REPORT_REASONS.includes(data.reason) ? data.reason : 'other',
          typeof data.description === 'string' ? data.description.slice(0, 500) : undefined,
          typeof data.sessionId === 'string' ? data.sessionId : undefined,
          { reportedIp: this.userIps.get(data.reportedUserId), reportedCountry: reportedUser.country }
        );
        this.logFunnel('report', { reporterId: userId, reportedUserId: data.reportedUserId, reason: report.reason });

        // Auto-block the reported user for the reporter
        this.moderationManager.blockUser(userId, data.reportedUserId);

        // If in a call, end it
        const user = this.userManager.getUser(userId);
        if (user && user.partnerId === data.reportedUserId) {
          socket.emit('call:end');
        }

        socket.emit('user:report:success', {
          message: 'User reported successfully. They have been blocked.',
          reportId: report.id
        });

        // Check if user should be auto-banned
        const reportCount = this.moderationManager.getReportCount(data.reportedUserId);
        if (reportCount >= 5) {
          console.log(`⚠️ User ${data.reportedUserId} has ${reportCount} reports - considering ban`);
          // In production, you might want to automatically disconnect/ban the user
          const reportedSocket = this.io.sockets.sockets.get(reportedUser.socketId);
          if (reportedSocket) {
            reportedSocket.emit('moderation:warning', {
              message: 'Your account has received multiple reports. Please review our community guidelines.',
              reportCount
            });
          }
        }
      });

      // Handle user block
      socket.on('user:block', (blockedUserId: string) => {
        const userId = socket.data.userId;
        console.log(`🚫 Block request from ${userId} for ${blockedUserId}`);

        if (!userId) {
          socket.emit('user:block:error', 'Not authenticated');
          return;
        }

        if (userId === blockedUserId) {
          socket.emit('user:block:error', 'Cannot block yourself');
          return;
        }

        const blockedUser = this.userManager.getUser(blockedUserId);
        if (!blockedUser) {
          socket.emit('user:block:error', 'User not found');
          return;
        }

        // Block the user
        this.moderationManager.blockUser(userId, blockedUserId);

        // Cancel all pending callback requests involving this user
        const allRequests = this.callbackManager.getAllUserRequests(userId);
        allRequests.forEach(req => {
          if ((req.fromUserId === userId && req.toUserId === blockedUserId) ||
            (req.fromUserId === blockedUserId && req.toUserId === userId)) {
            this.callbackManager.cancelRequest(req.id);
            // Notify the other user if they're online
            const otherUserId = req.fromUserId === userId ? req.toUserId : req.fromUserId;
            const otherUser = this.userManager.getUser(otherUserId);
            if (otherUser) {
              this.io.to(otherUser.socketId).emit('callback:request:cancelled', {
                requestId: req.id
              });
            }
          }
        });

        // If in a call, end it
        const user = this.userManager.getUser(userId);
        if (user && user.partnerId === blockedUserId) {
          socket.emit('call:end');
        }

        socket.emit('user:block:success', {
          message: 'User blocked successfully',
          blockedUserId
        });
      });

      // Handle user unblock
      socket.on('user:unblock', (unblockedUserId: string) => {
        const userId = socket.data.userId;

        if (!userId) {
          socket.emit('user:unblock:error', 'Not authenticated');
          return;
        }

        this.moderationManager.unblockUser(userId, unblockedUserId);
        socket.emit('user:unblock:success', { unblockedUserId });
      });

      // Get blocked users list
      socket.on('user:blocked:list', () => {
        const userId = socket.data.userId;

        if (!userId) {
          socket.emit('user:blocked:list:error', 'Not authenticated');
          return;
        }

        const blockedUsers = this.moderationManager.getBlockedUsers(userId);
        socket.emit('user:blocked:list', blockedUsers);
      });

      // Handle callback request
      socket.on('callback:request', (data: CallbackRequestData) => {
        const userId = socket.data.userId;
        console.log(`📞 callback:request from ${userId} to ${data?.toUserId}`);

        if (!userId) {
          socket.emit('callback:request:error', { message: 'Not authenticated' });
          return;
        }

        const { toUserId, originalCallTimestamp, originalCallCountry } = data;

        // Validate toUserId
        if (!toUserId || typeof toUserId !== 'string' || toUserId.trim() === '') {
          socket.emit('callback:request:error', { message: 'Invalid user ID' });
          return;
        }

        // Validate and sanitize originalCallTimestamp
        let validatedTimestamp: Date | undefined;
        if (originalCallTimestamp) {
          const date = new Date(originalCallTimestamp);
          const now = new Date();
          // Only accept past dates, within reasonable range (last year)
          if (!isNaN(date.getTime()) && date < now && date > new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000)) {
            validatedTimestamp = date;
          }
        }

        // Validate target user exists
        const targetUser = this.userManager.getUser(toUserId);
        if (!targetUser) {
          socket.emit('callback:request:error', { message: 'User not found or offline' });
          return;
        }

        // Check if requester is blocked by target
        if (this.moderationManager.isBlocked(userId, toUserId)) {
          // Silent fail for blocked users
          socket.emit('callback:request:error', { message: 'Cannot request callback' });
          return;
        }

        // Check if target has blocked requester
        if (this.moderationManager.isBlocked(toUserId, userId)) {
          // Silent fail
          socket.emit('callback:request:error', { message: 'Cannot request callback' });
          return;
        }

        // Check for mutual callback FIRST (before creating new request)
        // Check if reverse request already exists
        const reverseRequests = this.callbackManager.getPendingRequestsSent(toUserId);
        const existingReverseRequest = reverseRequests.find(req => req.toUserId === userId);

        if (existingReverseRequest) {
          // Mutual callback detected - auto-match immediately
          console.log(`🤝 Mutual callback detected between ${userId} and ${toUserId}`);

          // Create call session immediately
          const session = this.callManager.createSession(userId, toUserId);
          if (!session) {
            socket.emit('callback:request:error', { message: 'Failed to create call session' });
            return;
          }

          // Update user states
          this.userManager.updateUser(userId, { isInCall: true, partnerId: toUserId });
          this.userManager.updateUser(toUserId, { isInCall: true, partnerId: userId });

          // Remove both users from queue
          this.userManager.removeFromQueue(userId);
          this.userManager.removeFromQueue(toUserId);

          // Get user objects for matching
          const user1 = this.userManager.getUser(userId);
          const user2 = this.userManager.getUser(toUserId);

          if (user1 && user2) {
            // Determine initiator (use userId comparison for consistency)
            const initiatorId = userId < toUserId ? userId : toUserId;

            // Notify both users
            this.io.to(user1.socketId).emit('callback:mutual', {
              partner: user2,
              sessionId: session.id,
              initiatorId
            });
            this.io.to(user2.socketId).emit('callback:mutual', {
              partner: user1,
              sessionId: session.id,
              initiatorId
            });

            // Also emit call:matched for compatibility
            this.io.to(user1.socketId).emit('call:matched', user2, session.id, initiatorId);
            this.io.to(user2.socketId).emit('call:matched', user1, session.id, initiatorId);

            // Record match in stats
            this.logFunnel('match', { sessionId: session.id, userId, partnerId: toUserId, via: 'callback' });
            this.statsManager.incrementTotalSessions();
            this.startWebRTCTimeout(session.id);
          }

          // Cancel the existing reverse request
          this.callbackManager.cancelRequest(existingReverseRequest.id);

          return;
        }

        // Check for mutual callback using the manager method (for backward compatibility)
        const mutualRequest = this.callbackManager.checkMutualCallback(userId, toUserId);
        if (mutualRequest) {
          // Auto-match - both users want to call each other
          console.log(`🤝 Mutual callback detected between ${userId} and ${toUserId}`);

          // Create call session immediately
          const session = this.callManager.createSession(userId, toUserId);
          if (!session) {
            socket.emit('callback:request:error', { message: 'Failed to create call session' });
            return;
          }

          // Update user states
          this.userManager.updateUser(userId, { isInCall: true, partnerId: toUserId });
          this.userManager.updateUser(toUserId, { isInCall: true, partnerId: userId });

          // Remove both users from queue
          this.userManager.removeFromQueue(userId);
          this.userManager.removeFromQueue(toUserId);

          // Get user objects for matching
          const user1 = this.userManager.getUser(userId);
          const user2 = this.userManager.getUser(toUserId);

          if (user1 && user2) {
            // Determine initiator (use userId comparison for consistency)
            const initiatorId = userId < toUserId ? userId : toUserId;

            // Notify both users
            this.io.to(user1.socketId).emit('callback:mutual', {
              partner: user2,
              sessionId: session.id,
              initiatorId
            });
            this.io.to(user2.socketId).emit('callback:mutual', {
              partner: user1,
              sessionId: session.id,
              initiatorId
            });

            // Also emit call:matched for compatibility
            this.io.to(user1.socketId).emit('call:matched', user2, session.id, initiatorId);
            this.io.to(user2.socketId).emit('call:matched', user1, session.id, initiatorId);

            // Record match in stats
            this.logFunnel('match', { sessionId: session.id, userId, partnerId: toUserId, via: 'callback' });
            this.statsManager.incrementTotalSessions();
            this.startWebRTCTimeout(session.id);
          }

          // Clean up mutual requests
          const user1Requests = this.callbackManager.getPendingRequestsSent(userId);
          const user2Requests = this.callbackManager.getPendingRequestsSent(toUserId);
          user1Requests.forEach(req => {
            if (req.toUserId === toUserId) {
              this.callbackManager.cancelRequest(req.id);
            }
          });
          user2Requests.forEach(req => {
            if (req.toUserId === userId) {
              this.callbackManager.cancelRequest(req.id);
            }
          });

          return;
        }

        // Check if target user is in a call
        if (targetUser.isInCall) {
          // Queue the callback request - we'll notify when they become available
          const request = this.callbackManager.createRequest(userId, toUserId, validatedTimestamp, originalCallCountry);
          socket.emit('callback:request:queued', {
            requestId: request.id,
            message: 'User is currently in a call. You will be notified when they become available.'
          });
          return;
        }

        // Create callback request
        const request = this.callbackManager.createRequest(userId, toUserId, validatedTimestamp, originalCallCountry);

        // Notify requester
        socket.emit('callback:request:sent', {
          requestId: request.id,
          message: 'Callback request sent'
        });

        // Notify target user
        const requester = this.userManager.getUser(userId);
        if (requester) {
          this.io.to(targetUser.socketId).emit('callback:request:received', {
            requestId: request.id,
            fromUserId: userId,
            fromCountry: requester.country,
            originalCallTimestamp: request.originalCallTimestamp,
            originalCallCountry: request.originalCallCountry
          });
        }
      });

      // Handle callback accept
      socket.on('callback:accept', (requestId: string) => {
        const userId = socket.data.userId;
        console.log(`📞 callback:accept from ${userId} (socket ${socket.id}) for request ${requestId}`);

        if (!userId) {
          console.log(`❌ callback:accept rejected: not authenticated (socket ${socket.id})`);
          socket.emit('callback:accept:error', { message: 'Not authenticated' });
          return;
        }

        const request = this.callbackManager.getRequest(requestId);
        if (!request) {
          console.log(`❌ callback:accept rejected: request ${requestId} not found/expired`);
          socket.emit('callback:accept:error', { message: 'Request not found or expired' });
          return;
        }

        console.log(`🔎 callback:accept request state: from=${request.fromUserId} to=${request.toUserId} status=${request.status}`);

        // Verify this user is the target of the request
        if (request.toUserId !== userId) {
          console.log(`❌ callback:accept rejected: ${userId} is not target (${request.toUserId})`);
          socket.emit('callback:accept:error', { message: 'Unauthorized' });
          return;
        }

        // Verify request is still pending
        if (request.status !== 'pending') {
          console.log(`❌ callback:accept rejected: status is ${request.status}, not pending`);
          socket.emit('callback:accept:error', { message: 'Request already processed' });
          return;
        }

        // Re-check block status (users might have blocked each other since request was sent)
        if (this.moderationManager.isBlocked(userId, request.fromUserId) ||
          this.moderationManager.isBlocked(request.fromUserId, userId)) {
          console.log(`❌ callback:accept rejected: block between ${userId} and ${request.fromUserId}`);
          socket.emit('callback:accept:error', { message: 'Cannot accept callback' });
          return;
        }

        // Check if requester is still online
        const requester = this.userManager.getUser(request.fromUserId);
        if (!requester || !requester.isConnected) {
          console.log(`❌ callback:accept rejected: requester ${request.fromUserId} offline (exists=${!!requester}, connected=${requester?.isConnected})`);
          socket.emit('callback:accept:error', { message: 'Requester is no longer online' });
          return;
        }

        // Check if either user is in a call
        if (requester.isInCall || userId === requester.partnerId) {
          console.log(`❌ callback:accept rejected: requester ${request.fromUserId} in call (isInCall=${requester.isInCall}, partnerId=${requester.partnerId})`);
          socket.emit('callback:accept:error', { message: 'Requester is currently in a call' });
          return;
        }

        const accepter = this.userManager.getUser(userId);
        if (accepter && accepter.isInCall) {
          console.log(`❌ callback:accept rejected: accepter ${userId} in call (partnerId=${accepter.partnerId})`);
          socket.emit('callback:accept:error', { message: 'You are currently in a call' });
          return;
        }

        console.log(`✅ callback:accept passed all checks — creating session for ${request.fromUserId} ↔ ${userId}`);

        // Accept the request
        const acceptedRequest = this.callbackManager.acceptRequest(requestId);
        if (!acceptedRequest) {
          socket.emit('callback:accept:error', { message: 'Failed to accept request' });
          return;
        }

        // Create call session
        const session = this.callManager.createSession(request.fromUserId, userId);
        if (!session) {
          socket.emit('callback:accept:error', { message: 'Failed to create call session' });
          return;
        }

        // Update user states
        this.userManager.updateUser(request.fromUserId, { isInCall: true, partnerId: userId });
        this.userManager.updateUser(userId, { isInCall: true, partnerId: request.fromUserId });

        // Remove both users from queue
        this.userManager.removeFromQueue(request.fromUserId);
        this.userManager.removeFromQueue(userId);

        // Determine initiator
        const initiatorId = request.fromUserId < userId ? request.fromUserId : userId;

        // Notify both users
        if (requester && accepter) {
          this.io.to(requester.socketId).emit('callback:request:accepted', {
            requestId: requestId,
            partner: accepter,
            sessionId: session.id,
            initiatorId
          });
          this.io.to(accepter.socketId).emit('callback:request:accepted', {
            requestId: requestId,
            partner: requester,
            sessionId: session.id,
            initiatorId
          });

          // Also emit call:matched for compatibility
          this.io.to(requester.socketId).emit('call:matched', accepter, session.id, initiatorId);
          this.io.to(accepter.socketId).emit('call:matched', requester, session.id, initiatorId);

          // Record match in stats
          this.logFunnel('match', { sessionId: session.id, userId: request.fromUserId, partnerId: userId, via: 'callback' });
          this.statsManager.incrementTotalSessions();
          this.startWebRTCTimeout(session.id);
        }
      });

      // Handle callback decline
      socket.on('callback:decline', (requestId: string) => {
        const userId = socket.data.userId;

        if (!userId) {
          socket.emit('callback:decline:error', { message: 'Not authenticated' });
          return;
        }

        const request = this.callbackManager.getRequest(requestId);
        if (!request) {
          socket.emit('callback:decline:error', { message: 'Request not found' });
          return;
        }

        // Verify this user is the target of the request
        if (request.toUserId !== userId) {
          socket.emit('callback:decline:error', { message: 'Unauthorized' });
          return;
        }

        // Decline the request
        const declinedRequest = this.callbackManager.declineRequest(requestId);
        if (!declinedRequest) {
          socket.emit('callback:decline:error', { message: 'Failed to decline request' });
          return;
        }

        // Notify requester
        const requester = this.userManager.getUser(request.fromUserId);
        if (requester) {
          this.io.to(requester.socketId).emit('callback:request:declined', {
            requestId: requestId,
            message: 'Callback request was declined'
          });
        }

        socket.emit('callback:decline:success', { requestId });
      });

      // Handle callback cancel
      socket.on('callback:cancel', (requestId: string) => {
        const userId = socket.data.userId;

        if (!userId) {
          socket.emit('callback:cancel:error', { message: 'Not authenticated' });
          return;
        }

        const request = this.callbackManager.getRequest(requestId);
        if (!request) {
          socket.emit('callback:cancel:error', { message: 'Request not found' });
          return;
        }

        // Verify this user is the requester
        if (request.fromUserId !== userId) {
          socket.emit('callback:cancel:error', { message: 'Unauthorized' });
          return;
        }

        // Cancel the request
        const cancelledRequest = this.callbackManager.cancelRequest(requestId);
        if (!cancelledRequest) {
          socket.emit('callback:cancel:error', { message: 'Failed to cancel request' });
          return;
        }

        // Notify target user if they're online
        const targetUser = this.userManager.getUser(request.toUserId);
        if (targetUser) {
          this.io.to(targetUser.socketId).emit('callback:request:cancelled', {
            requestId: requestId
          });
        }

        socket.emit('callback:cancel:success', { requestId });
      });


      // Handle mute toggle
      socket.on('audio:mute', (isMuted: boolean) => {
        const userId = socket.data.userId;
        console.log(`🔇 Mute toggle from ${userId}: ${isMuted}`);

        if (userId) {
          this.userManager.updateUser(userId, { isMuted });
        }
      });

      // ==================== GAME EVENTS ====================

      // Handle game invite
      socket.on('game:invite', (data: { sessionId: string; gameType: 'hangman' }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Game invite from ${userId} for session ${data.sessionId}`);

        if (!userId) {
          console.error(`❌ No userId found for game invite from socket ${socket.id}`);
          return;
        }

        const user = this.userManager.getUser(userId);
        if (!user || !user.partnerId) {
          console.error(`❌ User ${userId} has no partner for game invite`);
          socket.emit('game:error', 'No partner to invite');
          return;
        }

        // Check if there's already an active game or invite
        const existingGame = this.gameManager.getGameBySession(data.sessionId);
        if (existingGame) {
          console.log(`⚠️ Game already exists for session ${data.sessionId}`);
          socket.emit('game:error', 'A game is already in progress');
          return;
        }

        const existingInvite = this.gameManager.getInviteBySession(data.sessionId);
        if (existingInvite) {
          console.log(`⚠️ Invite already pending for session ${data.sessionId}`);
          socket.emit('game:error', 'An invite is already pending');
          return;
        }

        // Create invite
        const inviteId = this.gameManager.createInvite(userId, user.partnerId, data.sessionId);
        console.log(`📨 Created game invite ${inviteId}`);

        // Notify partner
        const partner = this.userManager.getUser(user.partnerId);
        if (partner) {
          this.io.to(partner.socketId).emit('game:invited', {
            inviteId,
            fromUserId: userId,
            sessionId: data.sessionId,
            gameType: data.gameType
          });
          socket.emit('game:invite-sent', { inviteId });
        }
      });

      // Handle game accept
      socket.on('game:accept', (data: { inviteId: string }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Game accept from ${userId} for invite ${data.inviteId}`);

        if (!userId) {
          console.error(`❌ No userId found for game accept from socket ${socket.id}`);
          return;
        }

        const invite = this.gameManager.getInvite(data.inviteId);
        if (!invite) {
          console.error(`❌ Invite ${data.inviteId} not found`);
          socket.emit('game:error', 'Invite not found or expired');
          return;
        }

        if (invite.toUserId !== userId) {
          console.error(`❌ User ${userId} is not the invite recipient`);
          socket.emit('game:error', 'Invalid invite');
          return;
        }

        // Remove the invite
        this.gameManager.removeInvite(data.inviteId);

        // Randomly assign roles
        const isInviterSetter = Math.random() < 0.5;
        const setterId = isInviterSetter ? invite.fromUserId : invite.toUserId;
        const guesserId = isInviterSetter ? invite.toUserId : invite.fromUserId;

        // Create the game
        const game = this.gameManager.createGame(invite.sessionId, setterId, guesserId);
        console.log(`🎮 Created game ${game.id} - Setter: ${setterId}, Guesser: ${guesserId}`);

        // Notify both players
        const inviter = this.userManager.getUser(invite.fromUserId);
        const accepter = this.userManager.getUser(invite.toUserId);

        if (inviter) {
          const inviterRole = setterId === inviter.id ? 'setter' : 'guesser';
          this.io.to(inviter.socketId).emit('game:started', {
            game: this.gameManager.getPublicGameState(game, inviter.id),
            role: inviterRole
          });
        }

        if (accepter) {
          const accepterRole = setterId === accepter.id ? 'setter' : 'guesser';
          this.io.to(accepter.socketId).emit('game:started', {
            game: this.gameManager.getPublicGameState(game, accepter.id),
            role: accepterRole
          });
        }
      });

      // Handle game decline
      socket.on('game:decline', (data: { inviteId: string }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Game decline from ${userId} for invite ${data.inviteId}`);

        const invite = this.gameManager.getInvite(data.inviteId);
        if (!invite) return;

        this.gameManager.removeInvite(data.inviteId);

        // Notify the inviter
        const inviter = this.userManager.getUser(invite.fromUserId);
        if (inviter) {
          this.io.to(inviter.socketId).emit('game:declined', { inviteId: data.inviteId });
        }
      });

      // Handle set word (from setter)
      socket.on('game:set-word', (data: HangmanSetWordData) => {
        const userId = socket.data.userId;
        console.log(`🎮 Set word from ${userId} for game ${data.gameId}`);

        if (!userId) {
          console.error(`❌ No userId found for set-word from socket ${socket.id}`);
          return;
        }

        const game = this.gameManager.getGame(data.gameId);
        if (!game) {
          socket.emit('game:error', 'Game not found');
          return;
        }

        if (game.setterId !== userId) {
          socket.emit('game:error', 'Only the word setter can set the word');
          return;
        }

        const updatedGame = this.gameManager.setWord(data.gameId, data.word, data.category);
        if (!updatedGame) {
          socket.emit('game:error', 'Invalid word. Use 3-15 letters only.');
          return;
        }

        console.log(`✅ Word set for game ${data.gameId}: ${updatedGame.word.length} letters`);

        // Notify both players
        const setter = this.userManager.getUser(game.setterId);
        const guesser = this.userManager.getUser(game.guesserId);

        if (setter) {
          this.io.to(setter.socketId).emit('game:word-set', {
            game: this.gameManager.getPublicGameState(updatedGame, setter.id)
          });
        }

        if (guesser) {
          this.io.to(guesser.socketId).emit('game:word-set', {
            game: this.gameManager.getPublicGameState(updatedGame, guesser.id)
          });
        }
      });

      // Handle guess (letter or full word)
      socket.on('game:guess', (data: HangmanGuessData) => {
        const userId = socket.data.userId;
        console.log(`🎮 Guess from ${userId} for game ${data.gameId}: "${data.guess}" (full word: ${data.isFullWordGuess})`);

        if (!userId) {
          console.error(`❌ No userId found for guess from socket ${socket.id}`);
          return;
        }

        const game = this.gameManager.getGame(data.gameId);
        if (!game) {
          socket.emit('game:error', 'Game not found');
          return;
        }

        if (game.guesserId !== userId) {
          socket.emit('game:error', 'Only the guesser can make guesses');
          return;
        }

        if (game.state !== 'guessing') {
          socket.emit('game:error', 'Game is not in guessing phase');
          return;
        }

        // Process the guess
        const result = data.isFullWordGuess
          ? this.gameManager.guessWord(data.gameId, data.guess)
          : this.gameManager.guessLetter(data.gameId, data.guess);

        if (!result) {
          socket.emit('game:error', 'Invalid guess');
          return;
        }

        console.log(`🎯 Guess result: ${result.isCorrect ? 'CORRECT' : 'WRONG'}, Attempts left: ${result.attemptsLeft}`);

        // Notify both players
        const setter = this.userManager.getUser(game.setterId);
        const guesser = this.userManager.getUser(game.guesserId);

        if (setter) {
          this.io.to(setter.socketId).emit('game:guess-result', result);
        }

        if (guesser) {
          this.io.to(guesser.socketId).emit('game:guess-result', result);
        }

        // If game ended, send game-ended event
        if (result.isGameOver) {
          const endedGame = this.gameManager.getGame(data.gameId);
          if (endedGame) {
            if (setter) {
              this.io.to(setter.socketId).emit('game:ended', {
                game: this.gameManager.getPublicGameState(endedGame, setter.id),
                winner: result.winner,
                word: result.revealedWord
              });
            }
            if (guesser) {
              this.io.to(guesser.socketId).emit('game:ended', {
                game: this.gameManager.getPublicGameState(endedGame, guesser.id),
                winner: result.winner,
                word: result.revealedWord
              });
            }
          }
        }
      });

      // Handle game end (early quit)
      socket.on('game:end', (data: { gameId: string }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Game end request from ${userId} for game ${data.gameId}`);

        const game = this.gameManager.getGame(data.gameId);
        if (!game) return;

        const endedGame = this.gameManager.endGame(data.gameId);
        if (!endedGame) return;

        // Notify both players
        const setter = this.userManager.getUser(game.setterId);
        const guesser = this.userManager.getUser(game.guesserId);

        if (setter) {
          this.io.to(setter.socketId).emit('game:ended', {
            game: this.gameManager.getPublicGameState(endedGame, setter.id),
            winner: undefined,
            word: endedGame.word,
            reason: 'quit'
          });
        }

        if (guesser) {
          this.io.to(guesser.socketId).emit('game:ended', {
            game: this.gameManager.getPublicGameState(endedGame, guesser.id),
            winner: undefined,
            word: endedGame.word,
            reason: 'quit'
          });
        }
      });

      // Handle rematch request
      socket.on('game:rematch', (data: { sessionId: string }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Rematch request from ${userId} for session ${data.sessionId}`);

        if (!userId) return;

        const user = this.userManager.getUser(userId);
        if (!user || !user.partnerId) {
          socket.emit('game:error', 'No partner for rematch');
          return;
        }

        // Get the previous game to swap roles
        const prevGame = this.gameManager.getGameBySession(data.sessionId);

        // Create invite with swapped roles hint
        const inviteId = this.gameManager.createInvite(userId, user.partnerId, data.sessionId);

        const partner = this.userManager.getUser(user.partnerId);
        if (partner) {
          this.io.to(partner.socketId).emit('game:rematch-invited', {
            inviteId,
            fromUserId: userId,
            sessionId: data.sessionId,
            prevSetterId: prevGame?.setterId
          });
          socket.emit('game:invite-sent', { inviteId, isRematch: true });
        }
      });

      // Handle rematch accept
      socket.on('game:rematch-accept', (data: { inviteId: string; prevSetterId?: string }) => {
        const userId = socket.data.userId;
        console.log(`🎮 Rematch accept from ${userId}`);

        if (!userId) return;

        const invite = this.gameManager.getInvite(data.inviteId);
        if (!invite || invite.toUserId !== userId) {
          socket.emit('game:error', 'Invalid rematch invite');
          return;
        }

        this.gameManager.removeInvite(data.inviteId);

        // Swap roles from previous game
        const setterId = data.prevSetterId === invite.fromUserId ? invite.toUserId : invite.fromUserId;
        const guesserId = data.prevSetterId === invite.fromUserId ? invite.fromUserId : invite.toUserId;

        const game = this.gameManager.createGame(invite.sessionId, setterId, guesserId);
        console.log(`🎮 Rematch game ${game.id} - Setter: ${setterId}, Guesser: ${guesserId}`);

        const inviter = this.userManager.getUser(invite.fromUserId);
        const accepter = this.userManager.getUser(invite.toUserId);

        if (inviter) {
          this.io.to(inviter.socketId).emit('game:started', {
            game: this.gameManager.getPublicGameState(game, inviter.id),
            role: setterId === inviter.id ? 'setter' : 'guesser'
          });
        }

        if (accepter) {
          this.io.to(accepter.socketId).emit('game:started', {
            game: this.gameManager.getPublicGameState(game, accepter.id),
            role: setterId === accepter.id ? 'setter' : 'guesser'
          });
        }
      });

      // ==================== END GAME EVENTS ====================

      // Handle disconnect
      socket.on('disconnect', (reason) => {
        const userId = socket.data.userId;
        console.log(`🔌 Disconnect: ${socket.id} (${userId}) - Reason: ${reason}`);

        if (!userId) {
          console.log(`⚠️ Socket ${socket.id} disconnected without userId`);
          return;
        }

        const user = this.userManager.getUser(userId);
        if (!user) {
          console.error(`❌ User not found during disconnect: ${userId}`);
          return;
        }

        // Ignore stale disconnects: if this user already reconnected on a newer
        // socket, socketId won't match — the old socket's disconnect is noise.
        if (user.socketId !== socket.id) {
          console.log(`↩️ Ignoring stale disconnect for ${userId} (already on a newer socket)`);
          return;
        }

        const activeSession = this.callManager.getSessionByUser(userId);
        if (activeSession) {
          // Mid-call drop: give the user a grace window to reconnect before ending the call.
          console.log(`⏳ ${userId} dropped during call ${activeSession.id} — ${this.RECONNECT_GRACE_MS}ms grace period`);
          this.userManager.updateUser(userId, { isConnected: false });

          // Optional UI hint for the partner that the peer is temporarily away.
          const partnerId = this.callManager.getPartnerId(activeSession.id, userId);
          const partner = partnerId ? this.userManager.getUser(partnerId) : undefined;
          if (partner) {
            this.io.to(partner.socketId).emit('call:partner-reconnecting', { sessionId: activeSession.id });
          }

          const timer = setTimeout(() => {
            this.disconnectTimeouts.delete(userId);
            const current = this.userManager.getUser(userId);
            // Only finalize if they never came back.
            if (current && !current.isConnected) {
              console.log(`⌛ Grace period expired for ${userId} — finalizing disconnect`);
              this.finalizeDisconnect(userId);
            }
          }, this.RECONNECT_GRACE_MS);

          this.disconnectTimeouts.set(userId, timer);
          this.updateStats();
        } else {
          // Not in a call — clean up immediately.
          this.finalizeDisconnect(userId);
        }
      });

      // Handle errors
      socket.on('error', (error) => {
        const userId = socket.data.userId;
        console.error(`❌ Socket error for ${userId} (${socket.id}):`, error);
      });
    });
  }

  /**
   * Fixed-window per-socket rate limit. Returns false once `limit` events of
   * `key` have been seen within `windowMs`.
   */
  /**
   * The real client IP. x-forwarded-for comes first: behind App Runner's load balancer,
   * socket.handshake.address is the proxy's internal VPC IP.
   */
  private getClientIp(socket: Socket): string | undefined {
    const forwardedFor = socket.request.headers['x-forwarded-for'];
    if (forwardedFor) {
      const first = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
      return first.split(',')[0].trim();
    }
    return socket.handshake.address || socket.request.socket.remoteAddress || undefined;
  }

  /** Tell a banned client why and drop the socket. Returns true if it was banned. */
  private rejectIfBanned(socket: Socket, clientId: string | undefined, ip: string | undefined): boolean {
    const ban = this.moderationManager.findBan(clientId, ip);
    if (!ban) return false;
    console.log(`⛔ Rejected banned client ${clientId || '-'} / ${ip || '-'} (ban ${ban.id})`);
    socket.emit('moderation:banned', { reason: ban.reason, expiresAt: ban.expiresAt || null });
    setTimeout(() => socket.disconnect(true), 100);
    return true;
  }

  // ==================== ADMIN ====================

  /** Live view of everyone online, for the admin dashboard. */
  getAdminUsers() {
    return this.userManager.getConnectedUsers().map(u => ({
      id: u.id,
      country: u.country || null,
      isInCall: u.isInCall,
      joinedAt: u.joinedAt,
      ip: this.userIps.get(u.id) || null,
      reports: this.moderationManager.getReportCount(u.id),
    }));
  }

  /** Active calls with duration and connection state. */
  getAdminCalls() {
    return this.callManager.getActiveSessions().map(s => ({
      id: s.id,
      user1: { id: s.user1Id, country: this.userManager.getUser(s.user1Id)?.country || null },
      user2: { id: s.user2Id, country: this.userManager.getUser(s.user2Id)?.country || null },
      startTime: s.startTime,
      durationSec: Math.round((Date.now() - new Date(s.startTime).getTime()) / 1000),
      webrtcConnected: !!s.webrtcConnected,
    }));
  }

  getUserIp(userId: string): string | undefined {
    return this.userIps.get(userId);
  }

  /** Disconnect a user now (used after a ban). Their partner sees a normal partner-left end. */
  kickUser(userId: string, reason: string, expiresAt?: string): boolean {
    const user = this.userManager.getUser(userId);
    if (!user) return false;
    const socket = this.io.sockets.sockets.get(user.socketId);
    if (socket) {
      socket.emit('moderation:banned', { reason, expiresAt: expiresAt || null });
      socket.data.userId = undefined;
      setTimeout(() => socket.disconnect(true), 100);
    }
    this.finalizeDisconnect(userId);
    this.updateStats();
    return true;
  }

  /** Disconnect every online user matching a ban. */
  enforceBan(ban: { clientId?: string; ip?: string; reason: string; expiresAt?: string }): number {
    let kicked = 0;
    for (const u of this.userManager.getConnectedUsers()) {
      if ((ban.clientId && u.id === ban.clientId) || (ban.ip && this.userIps.get(u.id) === ban.ip)) {
        if (this.kickUser(u.id, ban.reason, ban.expiresAt)) kicked++;
      }
    }
    return kicked;
  }

  /** Message shown to everyone currently online. */
  broadcast(message: string): void {
    this.io.emit('admin:broadcast', { message });
  }

  private allowEvent(socket: Socket, key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const buckets: Record<string, { start: number; count: number }> = socket.data.rate || (socket.data.rate = {});
    const b = buckets[key];
    if (!b || now - b.start > windowMs) {
      buckets[key] = { start: now, count: 1 };
      return true;
    }
    b.count++;
    return b.count <= limit;
  }

  /**
   * ICE servers with ephemeral TURN credentials (TURN REST API scheme used by
   * coturn's use-auth-secret): username = "<expiry>:<id>",
   * credential = base64(HMAC-SHA1(secret, username)).
   * Needs TURN_SECRET and TURN_URLS (comma-separated); otherwise null.
   */
  private buildIceConfig(id: string): { iceServers: unknown[]; ttl: number } | null {
    const secret = process.env.TURN_SECRET;
    const urls = (process.env.TURN_URLS || '').split(',').map(u => u.trim()).filter(Boolean);
    if (!secret || urls.length === 0) return null;

    const expiry = Math.floor(Date.now() / 1000) + TURN_CREDENTIAL_TTL_SEC;
    const username = `${expiry}:${id}`;
    const credential = createHmac('sha1', secret).update(username).digest('base64');

    return {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls, username, credential },
      ],
      ttl: TURN_CREDENTIAL_TTL_SEC,
    };
  }

  private isValidUuid(s: unknown): s is string {
    return typeof s === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
  }

  /**
   * Re-associate an existing user record with a (new) socket. Shared by the
   * socket-level reconnect (user:reconnect) and identity reclaim (user:connect
   * with a persisted clientId). Cancels any pending grace-period cleanup and
   * evicts a stale socket still holding the same identity (e.g. a second tab).
   */
  private rebindSocket(socket: Socket, userId: string): void {
    const user = this.userManager.getUser(userId);
    if (!user) return;

    const pending = this.disconnectTimeouts.get(userId);
    if (pending) {
      clearTimeout(pending);
      this.disconnectTimeouts.delete(userId);
      console.log(`✅ Cancelled grace-period cleanup for ${userId}`);
    }

    // If a different live socket still owns this identity, evict it (new wins).
    // Only one tab/socket can hold a given identity at a time — the same
    // clientId is shared across every tab of the same browser via
    // localStorage, so opening Pokytalk in a second tab reaches here.
    if (user.socketId && user.socketId !== socket.id) {
      const old = this.io.sockets.sockets.get(user.socketId);
      if (old) {
        old.data.userId = undefined; // stop its disconnect handler from tearing us down
        // Tell the losing tab why, before the disconnect event fires with the
        // generic 'io server disconnect' reason. Without this, that tab shows
        // an indefinite "Connecting to server..." spinner with no explanation.
        old.emit('identity:replaced');
        old.disconnect(true);
      }
    }

    this.userManager.updateUser(userId, { socketId: socket.id, isConnected: true });
    socket.data.userId = userId;
    this.io.emit('user:online', userId);
  }

  /**
   * Fully tear down a user: end their active call (notifying the partner),
   * remove them from the queue, mark them offline, and delete the record.
   * Used both for immediate (idle) disconnects and expired grace periods.
   */
  private finalizeDisconnect(userId: string): void {
    const user = this.userManager.getUser(userId);
    if (!user) return;

    console.log(`👤 Finalizing disconnect for user: ${userId}`);
    this.statsManager.forgetQueued(userId);
    this.userIps.delete(userId);

    const result = this.callManager.forceEndSessionByUser(userId);
    if (result) {
      const { session, partnerId } = result;
      console.log(`📞 Ending session ${session.id} for disconnected user ${userId}`);
      this.logCallEnd(session, 'disconnect');

      this.clearWebRTCTimeout(session.id);
      this.gameManager.cleanupSession(session.id);

      const partner = this.userManager.getUser(partnerId);
      if (partner) {
        console.log(`📢 Notifying partner ${partner.id} about disconnect`);
        this.io.to(partner.socketId).emit('call:ended', session.id, 'partner_disconnect');
        this.userManager.updateUser(partner.id, { isInCall: false, partnerId: undefined });
      } else {
        console.error(`❌ Partner not found during disconnect: ${partnerId}`);
      }
    } else {
      console.log(`⏳ Removing ${userId} from waiting queue (no active call)`);
      this.userManager.removeFromQueue(userId);
    }

    // Clear any lingering grace timer.
    const pending = this.disconnectTimeouts.get(userId);
    if (pending) {
      clearTimeout(pending);
      this.disconnectTimeouts.delete(userId);
    }

    this.io.emit('user:offline', userId);
    this.userManager.unlockForMatching(userId);
    this.userManager.removeUser(userId);
    this.updateStats();

    console.log(`✅ User cleanup completed: ${userId}`);
  }

  /**
   * Check for pending callback requests when a user becomes available
   */
  private checkPendingCallbackRequests(userId: string): void {
    const user = this.userManager.getUser(userId);
    if (!user || user.isInCall) {
      return; // User not found or still in call
    }

    // Get pending requests received by this user
    const pendingRequests = this.callbackManager.getPendingRequestsReceived(userId);

    if (pendingRequests.length === 0) {
      return; // No pending requests
    }

    // Notify the user about the first pending request (they can accept/decline)
    const request = pendingRequests[0];
    const requester = this.userManager.getUser(request.fromUserId);

    if (requester && requester.isConnected && !requester.isInCall) {
      // User is now available - notify them about the callback request
      this.io.to(user.socketId).emit('callback:request:received', {
        requestId: request.id,
        fromUserId: request.fromUserId,
        fromCountry: requester.country,
        originalCallTimestamp: request.originalCallTimestamp,
        originalCallCountry: request.originalCallCountry
      });

      // Notify requester that their callback target is now available
      this.io.to(requester.socketId).emit('callback:request:available', {
        requestId: request.id,
        message: 'User is now available for callback'
      });
    }
  }

  /**
   * Clear a pending WebRTC connection timeout
   */
  private clearWebRTCTimeout(sessionId: string): void {
    const existing = this.webrtcTimeouts.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.webrtcTimeouts.delete(sessionId);
    }
  }

  /**
   * Start a WebRTC connection timeout. If neither user confirms P2P in time, force-end the call.
   */
  private startWebRTCTimeout(sessionId: string): void {
    this.clearWebRTCTimeout(sessionId);

    const timeout = setTimeout(() => {
      this.webrtcTimeouts.delete(sessionId);

      const session = this.callManager.getSession(sessionId);
      if (!session || !session.isActive) return;

      console.log(`⏰ WebRTC connection timeout for session ${sessionId} — forcing call end`);
      this.logCallEnd(session, 'connection_timeout');

      // Force end the session
      this.callManager.endSession(sessionId);
      this.gameManager.cleanupSession(sessionId);

      // Notify both users
      const user1 = this.userManager.getUser(session.user1Id);
      const user2 = this.userManager.getUser(session.user2Id);

      if (user1) {
        this.io.to(user1.socketId).emit('call:ended', sessionId, 'connection_timeout');
        this.userManager.updateUser(user1.id, { isInCall: false, partnerId: undefined });
        this.userManager.unlockForMatching(user1.id);
      }
      if (user2) {
        this.io.to(user2.socketId).emit('call:ended', sessionId, 'connection_timeout');
        this.userManager.updateUser(user2.id, { isInCall: false, partnerId: undefined });
        this.userManager.unlockForMatching(user2.id);
      }

      this.updateStats();
    }, WEBRTC_CONNECT_TIMEOUT_MS);

    this.webrtcTimeouts.set(sessionId, timeout);
  }

  /**
   * Attempt to match a user with a partner, using filters first, then falling back to any caller
   */
  private attemptMatch(userId: string, socket: Socket, filters?: UserFilters): void {
    const user = this.userManager.getUser(userId);
    if (!user || user.isInCall) return;

    // Acquire matching lock to prevent double-matching
    if (!this.userManager.lockForMatching(userId)) {
      return; // Already being matched by another call
    }

    // Check if we should use fallback (after max attempts)
    const useFallback = this.userManager.shouldUseFallback(userId);

    if (useFallback) {
      console.log(`🔄 User ${userId} exceeded filter attempts, using fallback (matching with any caller)`);
    }

    // Try to find a partner (with or without filters based on fallback)
    const partner = this.userManager.getRandomPartner(userId, filters, useFallback);

    if (partner) {
      // Lock the partner too to prevent them from being matched elsewhere
      if (!this.userManager.lockForMatching(partner.id)) {
        // Partner is already being matched — release our lock and wait
        this.userManager.unlockForMatching(userId);
        return;
      }

      console.log(`🎯 Found partner for ${userId}: ${partner.id}${useFallback ? ' (fallback match)' : ''}`);

      // Record the match to prevent same users from matching again
      this.userManager.recordMatch(userId, partner.id);

      // Remove both users from queue
      this.userManager.removeFromQueue(userId);
      this.userManager.removeFromQueue(partner.id);

      // Create call session
      const session = this.callManager.createSession(userId, partner.id);
      console.log(`📋 Created session: ${session.id} for ${userId} ↔ ${partner.id}`);

      // Update user states
      this.userManager.updateUser(userId, { isInCall: true, partnerId: partner.id });
      this.userManager.updateUser(partner.id, { isInCall: true, partnerId: userId });

      // Deterministically choose an initiator so only one side creates the offer
      const initiatorId = user.id < partner.id ? user.id : partner.id;

      // Log partner info for debugging
      console.log(`📤 Sending call:matched to ${user.id}: partner=${partner.id}, country=${partner.country || 'undefined'}`);
      console.log(`📤 Sending call:matched to ${partner.id}: partner=${user.id}, country=${user.country || 'undefined'}`);

      // Notify both users with initiator information
      socket.emit('call:matched', partner, session.id, initiatorId);
      this.io.to(partner.socketId).emit('call:matched', user, session.id, initiatorId);

      // Start WebRTC connection timeout — if P2P doesn't connect within 30s, end the call
      this.startWebRTCTimeout(session.id);

      this.logFunnel('match', { sessionId: session.id, userId, partnerId: partner.id, via: useFallback ? 'fallback' : 'filtered' });
      this.statsManager.incrementTotalSessions();
      this.updateStats();

      // Release locks — users are now in a call, the isInCall flag guards them
      this.userManager.unlockForMatching(userId);
      this.userManager.unlockForMatching(partner.id);

      console.log(`✅ Call matched successfully: ${user.id} ↔ ${partner.id} (Session: ${session.id})`);
    } else {
      // No partner found, increment attempt count and wait
      this.userManager.unlockForMatching(userId);
      this.userManager.incrementAttemptCount(userId);
      const info = this.userManager.getWaitingUserInfo(userId);
      const attemptCount = info ? info.attemptCount : 0;
      console.log(`⏳ No partner found for ${userId} (attempt ${attemptCount}), user will wait`);
      socket.emit('call:waiting');
    }
  }

  /**
   * Try to match waiting users when a new user joins or periodically.
   * Uses matching locks to prevent double-matching in this cycle.
   */
  private tryMatchWaitingUsers(newUserId?: string): void {
    const waitingUsers = this.userManager.getWaitingUsers(); // Get all waiting users

    for (const userId of waitingUsers) {
      const user = this.userManager.getUser(userId);
      if (!user || user.isInCall) continue;

      // Skip if already locked by a concurrent match
      if (this.userManager.isLockedForMatching(userId)) continue;

      const info = this.userManager.getWaitingUserInfo(userId);
      if (!info) continue;

      const socket = this.io.sockets.sockets.get(user.socketId);
      if (!socket) continue;

      // Try to match this waiting user (attemptMatch handles locking internally)
      this.attemptMatch(userId, socket, info.filters);
    }
  }

  /**
   * Emit a single-line structured funnel event to stdout.
   * App Runner ships stdout to CloudWatch; query with Logs Insights, e.g.:
   *   fields @timestamp, evt, sessionId, durationSec, webrtcConnected, reason
   *   | filter @message like /"funnel"/
   *   | stats count(*) by evt
   */
  private logFunnel(evt: string, data: Record<string, unknown> = {}): void {
    console.log(JSON.stringify({ log: 'funnel', evt, ts: new Date().toISOString(), ...data }));
    this.statsManager.record(evt, data);
  }

  /**
   * Log the end of a call once, with duration and whether P2P ever connected.
   */
  private logCallEnd(session: { id: string; startTime: Date; webrtcConnected?: boolean; user1Id?: string; user2Id?: string }, reason: string): void {
    const durationSec = Math.max(0, Math.round((Date.now() - new Date(session.startTime).getTime()) / 1000));
    const countryOf = (id?: string) => (id && this.userManager.getUser(id)?.country) || null;
    this.logFunnel('call_end', {
      sessionId: session.id,
      reason,
      durationSec,
      webrtcConnected: !!session.webrtcConnected,
      startedAt: new Date(session.startTime).toISOString(),
      countries: [countryOf(session.user1Id), countryOf(session.user2Id)],
    });
  }

  private updateStats(): void {
    const connectedUsers = this.userManager.getConnectedUsers();
    const activeSessions = this.callManager.getActiveSessions();

    this.statsManager.updateOnlineUsers(connectedUsers.length);
    this.statsManager.updateActiveCalls(activeSessions.length);
    this.statsManager.updateQueue(this.userManager.getQueueIds());

    const stats = this.statsManager.getStats();
    this.io.emit('stats:update', stats);

    // Log stats occasionally
    if (Math.random() < 0.1) { // 10% chance to log
      console.log(`📊 Stats update: ${stats.onlineUsers} online, ${stats.activeCalls} active calls, ${stats.totalSessions} total sessions`);
    }
  }

  private startStatsUpdateInterval(): void {
    setInterval(() => {
      this.updateStats();
    }, 5000); // Update stats every 5 seconds
  }

  private startCleanupInterval(): void {
    setInterval(() => {
      const cleanedSessions = this.callManager.cleanupInactiveSessions();
      const cleanedGames = this.gameManager.cleanupOldGames();
      const cleanedReports = this.moderationManager.cleanupOldReports();
      if (cleanedSessions > 0) {
        console.log(`🧹 Cleaned up ${cleanedSessions} inactive sessions`);
      }
      if (cleanedGames > 0) {
        console.log(`🧹 Cleaned up ${cleanedGames} old games`);
      }
      if (cleanedReports > 0) {
        console.log(`🧹 Cleaned up ${cleanedReports} old reports`);
      }
    }, 60000); // Cleanup every minute
  }

  private startMatchingInterval(): void {
    // Periodically try to match waiting users (every 3 seconds)
    setInterval(() => {
      this.tryMatchWaitingUsers();
    }, 3000);
  }
}
