import { v4 as uuidv4 } from 'uuid';
import { UserReport, BlockedUser, ReportReason, Ban } from './types';
import { AdminStore } from './adminStore';

// Keeps the stored item well under DynamoDB's 400 KB limit (descriptions are capped at 500 chars).
const MAX_STORED_REPORTS = 300;

export class ModerationManager {
  private reports: Map<string, UserReport> = new Map();
  private blocks: Map<string, Set<string>> = new Map(); // blockerId -> Set of blocked user IDs
  private userReportCounts: Map<string, number> = new Map(); // userId -> report count
  private readonly AUTO_BAN_THRESHOLD = 5; // Auto-ban after 5 reports
  private readonly SUSPICIOUS_KEYWORDS = [
    'send money', 'wire transfer', 'bitcoin', 'crypto', 'gift card',
    'bank account', 'credit card', 'social security', 'ssn',
    'meet me', 'come over', 'my address', 'where do you live',
    'send nudes', 'show me', 'video call', 'private chat'
  ];
  private bans: Map<string, Ban> = new Map();
  private saveTimer: NodeJS.Timeout | null = null;
  /** Saving is held until stored data is loaded, or a save would overwrite it (e.g. wipe all bans). */
  private loaded = false;
  private savePending = false;

  constructor(private store?: AdminStore) {
    void this.load();
  }

  private async load(): Promise<void> {
    if (!this.store) return;
    for (let attempt = 1; !this.loaded; attempt++) {
      try {
        await this.loadOnce();
        this.loaded = true;
        if (this.savePending) this.scheduleSave();
      } catch (err) {
        console.error(`❌ Failed to load moderation data (attempt ${attempt}); saving is paused until it loads:`, err);
        await new Promise(r => setTimeout(r, Math.min(60_000, 2_000 * attempt)));
      }
    }
  }

  private async loadOnce(): Promise<void> {
    if (!this.store) return;
    {
      const bans = await this.store.get<Ban[]>('bans');
      for (const b of bans || []) this.bans.set(b.id, b);
      const reports = await this.store.get<UserReport[]>('reports');
      for (const r of reports || []) {
        if (this.reports.has(r.id)) continue;
        r.timestamp = new Date(r.timestamp);
        this.reports.set(r.id, r);
        this.userReportCounts.set(r.reportedUserId, (this.userReportCounts.get(r.reportedUserId) || 0) + 1);
      }
      console.log(`🛡️ Loaded ${this.bans.size} bans and ${reports?.length || 0} reports`);
    }
  }

  /** Debounced write of bans and reports to the admin store. */
  private scheduleSave(): void {
    if (!this.store) return;
    this.savePending = true;
    if (!this.loaded || this.saveTimer) return;
    this.saveTimer = setTimeout(() => void this.flush(), 2000);
  }

  /** Write bans and reports now (also called on shutdown). */
  async flush(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (!this.store || !this.loaded || !this.savePending) return;
    this.savePending = false;
    {
      try {
        const reports = Array.from(this.reports.values())
          .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
          .slice(0, MAX_STORED_REPORTS);
        await this.store!.put('bans', Array.from(this.bans.values()));
        await this.store!.put('reports', reports);
      } catch (err) {
        console.error('❌ Failed to save moderation data:', err);
        this.savePending = true;
        this.saveTimer = setTimeout(() => void this.flush(), 30_000);
      }
    }
  }

  // ==================== BANS ====================

  addBan(input: { clientId?: string; ip?: string; reason: string; durationHours?: number }): Ban {
    const ban: Ban = {
      id: uuidv4(),
      clientId: input.clientId || undefined,
      ip: input.ip || undefined,
      reason: input.reason,
      createdAt: new Date().toISOString(),
      expiresAt: input.durationHours ? new Date(Date.now() + input.durationHours * 3_600_000).toISOString() : undefined,
    };
    this.bans.set(ban.id, ban);
    this.scheduleSave();
    console.log(`⛔ Ban added`, ban);
    return ban;
  }

  removeBan(id: string): boolean {
    const removed = this.bans.delete(id);
    if (removed) this.scheduleSave();
    return removed;
  }

  listBans(): Ban[] {
    this.pruneExpiredBans();
    return Array.from(this.bans.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** The active ban matching this identity or IP, if any. */
  findBan(clientId?: string, ip?: string): Ban | undefined {
    const now = Date.now();
    for (const ban of this.bans.values()) {
      if (ban.expiresAt && Date.parse(ban.expiresAt) <= now) continue;
      if ((clientId && ban.clientId === clientId) || (ip && ban.ip === ip)) return ban;
    }
    return undefined;
  }

  private pruneExpiredBans(): void {
    const now = Date.now();
    let changed = false;
    for (const [id, ban] of this.bans) {
      if (ban.expiresAt && Date.parse(ban.expiresAt) <= now) { this.bans.delete(id); changed = true; }
    }
    if (changed) this.scheduleSave();
  }

  /**
   * Report a user
   */
  reportUser(
    reporterId: string,
    reportedUserId: string,
    reason: ReportReason,
    description?: string,
    sessionId?: string,
    extra: { reportedIp?: string; reportedCountry?: string } = {}
  ): UserReport {
    const report: UserReport = {
      id: uuidv4(),
      reporterId,
      reportedUserId,
      reason,
      description,
      sessionId,
      timestamp: new Date(),
      reviewed: false,
      reportedIp: extra.reportedIp,
      reportedCountry: extra.reportedCountry,
    };
    this.scheduleSave();

    this.reports.set(report.id, report);

    // Increment report count for reported user
    const currentCount = this.userReportCounts.get(reportedUserId) || 0;
    this.userReportCounts.set(reportedUserId, currentCount + 1);

    // Log for moderation review
    console.log(`🚨 User Report: ${reportedUserId} reported by ${reporterId}`, {
      reason,
      description,
      totalReports: currentCount + 1,
    });

    // Auto-ban if threshold reached
    if (currentCount + 1 >= this.AUTO_BAN_THRESHOLD) {
      console.log(`⚠️ User ${reportedUserId} has reached ${this.AUTO_BAN_THRESHOLD} reports - auto-ban recommended`);
      report.actionTaken = 'ban';
    }

    return report;
  }

  /**
   * Block a user
   */
  blockUser(blockerId: string, blockedUserId: string): void {
    if (!this.blocks.has(blockerId)) {
      this.blocks.set(blockerId, new Set());
    }
    this.blocks.get(blockerId)!.add(blockedUserId);

    console.log(`🚫 User ${blockerId} blocked ${blockedUserId}`);
  }

  /**
   * Unblock a user
   */
  unblockUser(blockerId: string, blockedUserId: string): void {
    const blockedSet = this.blocks.get(blockerId);
    if (blockedSet) {
      blockedSet.delete(blockedUserId);
      if (blockedSet.size === 0) {
        this.blocks.delete(blockerId);
      }
      console.log(`✅ User ${blockerId} unblocked ${blockedUserId}`);
    }
  }

  /**
   * Check if a user is blocked by another user
   */
  isBlocked(blockerId: string, blockedUserId: string): boolean {
    const blockedSet = this.blocks.get(blockerId);
    return blockedSet ? blockedSet.has(blockedUserId) : false;
  }

  /**
   * Get all users blocked by a specific user
   */
  getBlockedUsers(userId: string): string[] {
    const blockedSet = this.blocks.get(userId);
    return blockedSet ? Array.from(blockedSet) : [];
  }

  /**
   * Detect suspicious behavior in chat messages
   */
  detectSuspiciousBehavior(message: string): {
    isSuspicious: boolean;
    reasons: string[];
  } {
    const lowerMessage = message.toLowerCase();
    const reasons: string[] = [];

    // Check for suspicious keywords
    for (const keyword of this.SUSPICIOUS_KEYWORDS) {
      if (lowerMessage.includes(keyword)) {
        reasons.push(`Contains suspicious keyword: "${keyword}"`);
      }
    }

    // Check for excessive personal information requests
    const personalInfoPatterns = [
      /\b(phone|number|cell|mobile)\b/gi,
      /\b(email|address|location|where)\b/gi,
      /\b(social|security|ssn|bank|account)\b/gi,
    ];

    let personalInfoCount = 0;
    for (const pattern of personalInfoPatterns) {
      const matches = message.match(pattern);
      if (matches) {
        personalInfoCount += matches.length;
      }
    }

    if (personalInfoCount >= 3) {
      reasons.push('Multiple requests for personal information');
    }

    // Check for spam patterns (repeated characters/words)
    const spamPattern = /(.)\1{4,}/; // Same character repeated 5+ times
    if (spamPattern.test(message)) {
      reasons.push('Spam pattern detected');
    }

    return {
      isSuspicious: reasons.length > 0,
      reasons,
    };
  }

  /**
   * Get report count for a user
   */
  getReportCount(userId: string): number {
    return this.userReportCounts.get(userId) || 0;
  }

  /**
   * Get all reports for a user
   */
  getUserReports(userId: string): UserReport[] {
    return Array.from(this.reports.values()).filter(
      report => report.reportedUserId === userId
    );
  }

  /**
   * Get all reports (for moderation dashboard)
   */
  getAllReports(): UserReport[] {
    return Array.from(this.reports.values());
  }

  /**
   * Mark a report as reviewed
   */
  markReportReviewed(reportId: string, actionTaken?: 'warning' | 'suspension' | 'ban' | 'none'): void {
    const report = this.reports.get(reportId);
    if (report) {
      report.reviewed = true;
      if (actionTaken) {
        report.actionTaken = actionTaken;
      }
      this.scheduleSave();
    }
  }

  /**
   * Clean up old reports (older than 90 days)
   */
  cleanupOldReports(): number {
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    let cleaned = 0;
    for (const [reportId, report] of this.reports.entries()) {
      if (report.timestamp < ninetyDaysAgo && report.reviewed) {
        this.reports.delete(reportId);
        cleaned++;
      }
    }

    return cleaned;
  }
}

