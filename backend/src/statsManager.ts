import { monitorEventLoopDelay } from 'perf_hooks';
import { ServerStats } from './types';
import { AdminStore } from './adminStore';

/** One IST (Asia/Kolkata) day of aggregated activity, persisted as `day#YYYY-MM-DD`. */
export interface DayStats {
  date: string;
  connects: number;
  uniqueUsers: number;
  callRequests: number;
  matches: { filtered: number; fallback: number; callback: number };
  webrtcConnected: number;
  callEnds: Record<string, number>;
  /** Durations of calls where audio actually connected. */
  durationBuckets: { lt10s: number; s10to60: number; m1to5: number; m5to15: number; gt15m: number };
  connectedDurationSumSec: number;
  connectedCallsEnded: number;
  waitCount: number;
  waitSumMs: number;
  countries: Record<string, number>;
  reports: number;
  peakOnline: number;
  peakActiveCalls: number;
  /** Per IST hour (index 0 = 00:00–00:59 IST). */
  hourlyMatches: number[];
  hourlyConnected: number[];
  hourlyRequests: number[];
  hourlyPeakOnline: number[];
}

/** One finished call, for the admin call log. */
export interface CallLogEntry {
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationSec: number;
  connected: boolean;
  reason: string;
  via?: string;
  countries: (string | null)[];
}

interface MinutePoint {
  t: number;
  matches: number;
  connected: number;
  failed: number;
  online: number;
  queue: number;
}

const MAX_UNIQUE_IDS = 200_000;
// Unique users are stored as 8-hex-char id prefixes, split over several store items,
// so each item stays well under DynamoDB's 400 KB limit.
const USER_CHUNK = 20_000;
const MINUTES_KEPT = 24 * 60;
const CALL_LOG_KEPT = 500;
// India has no DST, so IST is a fixed UTC+5:30.
const IST_OFFSET_MS = 330 * 60_000;

function istDate(ms = Date.now()): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function istHour(ms = Date.now()): number {
  return new Date(ms + IST_OFFSET_MS).getUTCHours();
}

function today(): string {
  return istDate();
}

const zeros24 = () => new Array(24).fill(0);

function emptyDay(date: string): DayStats {
  return {
    date,
    connects: 0,
    uniqueUsers: 0,
    callRequests: 0,
    matches: { filtered: 0, fallback: 0, callback: 0 },
    webrtcConnected: 0,
    callEnds: {},
    durationBuckets: { lt10s: 0, s10to60: 0, m1to5: 0, m5to15: 0, gt15m: 0 },
    connectedDurationSumSec: 0,
    connectedCallsEnded: 0,
    waitCount: 0,
    waitSumMs: 0,
    countries: {},
    reports: 0,
    peakOnline: 0,
    peakActiveCalls: 0,
    hourlyMatches: zeros24(),
    hourlyConnected: zeros24(),
    hourlyRequests: zeros24(),
    hourlyPeakOnline: zeros24(),
  };
}

export class StatsManager {
  private stats: ServerStats = { onlineUsers: 0, activeCalls: 0, totalSessions: 0 };
  private totalSessionsCreated = 0;

  private day: DayStats = emptyDay(today());
  private dayUsers = new Set<string>();
  private dirty = false;
  private queueRequestedAt = new Map<string, number>();
  private queueSize = 0;
  private minutes: MinutePoint[] = [];
  private current: MinutePoint = { t: 0, matches: 0, connected: 0, failed: 0, online: 0, queue: 0 };
  private pastDays = new Map<string, DayStats>();
  private loopDelay = monitorEventLoopDelay({ resolution: 20 });
  private lastLag = { p50: 0, p99: 0, max: 0 };
  /** Saving is held until today's saved totals are loaded, or a save could overwrite them. */
  private loaded = false;
  private userChunksSaved = 0;
  private unsavedDays: { day: DayStats; users: string[] }[] = [];
  private readonly startedAt = Date.now();
  private callLog: CallLogEntry[] = [];
  private callLogDirty = false;
  /** How each session was matched, so the call log can show it at call end. */
  private sessionVia = new Map<string, string>();

  constructor(private store?: AdminStore) {
    this.loopDelay.enable();
    this.current.t = this.minuteStart();
    if (!store) this.loaded = true;
    void this.loadToday();
    setInterval(() => this.tick(), 60_000).unref();
  }

  // ---- live counters (existing API) ----

  updateOnlineUsers(count: number): void {
    this.stats.onlineUsers = count;
    this.rollDayIfNeeded();
    if (count > this.day.peakOnline) { this.day.peakOnline = count; this.dirty = true; }
    const h = istHour();
    if (count > this.day.hourlyPeakOnline[h]) { this.day.hourlyPeakOnline[h] = count; this.dirty = true; }
  }

  updateActiveCalls(count: number): void {
    this.stats.activeCalls = count;
    if (count > this.day.peakActiveCalls) { this.day.peakActiveCalls = count; this.dirty = true; }
  }

  /** Current queue members; drops wait timers for anyone who left the queue without a match. */
  updateQueue(ids: string[]): void {
    this.queueSize = ids.length;
    if (this.queueRequestedAt.size > ids.length) {
      const inQueue = new Set(ids);
      for (const id of this.queueRequestedAt.keys()) if (!inQueue.has(id)) this.queueRequestedAt.delete(id);
    }
  }

  incrementTotalSessions(): void {
    this.totalSessionsCreated++;
    this.stats.totalSessions = this.totalSessionsCreated;
  }

  getStats(): ServerStats {
    return { ...this.stats };
  }

  resetStats(): void {
    this.stats = { onlineUsers: 0, activeCalls: 0, totalSessions: this.totalSessionsCreated };
  }

  // ---- funnel events ----

  /** Fed from SocketManager.logFunnel, so every funnel event is counted once. */
  record(evt: string, data: Record<string, any>): void {
    this.rollDayIfNeeded();
    const d = this.day;
    switch (evt) {
      case 'connect': {
        d.connects++;
        if (data.userId && this.dayUsers.size < MAX_UNIQUE_IDS) this.dayUsers.add(String(data.userId).replace(/-/g, '').slice(0, 8));
        d.uniqueUsers = this.dayUsers.size;
        const c = data.country || 'Unknown';
        d.countries[c] = (d.countries[c] || 0) + 1;
        break;
      }
      case 'call_request':
        d.callRequests++;
        d.hourlyRequests[istHour()]++;
        if (data.userId) {
          this.queueRequestedAt.set(data.userId, Date.now());
        }
        break;
      case 'match': {
        const via = data.via as keyof DayStats['matches'];
        if (via in d.matches) d.matches[via]++;
        d.hourlyMatches[istHour()]++;
        if (data.sessionId) this.sessionVia.set(String(data.sessionId), String(data.via || ''));
        this.current.matches++;
        for (const id of [data.userId, data.partnerId]) {
          const since = id && this.queueRequestedAt.get(id);
          if (since) {
            d.waitCount++;
            d.waitSumMs += Date.now() - since;
          }
          if (id) this.queueRequestedAt.delete(id);
        }
        break;
      }
      case 'webrtc_connected':
        d.webrtcConnected++;
        d.hourlyConnected[istHour()]++;
        this.current.connected++;
        break;
      case 'call_end': {
        const reason = String(data.reason || 'unknown');
        d.callEnds[reason] = (d.callEnds[reason] || 0) + 1;
        const sid = String(data.sessionId || '');
        this.callLog.push({
          sessionId: sid,
          startedAt: data.startedAt || new Date(Date.now() - (Number(data.durationSec) || 0) * 1000).toISOString(),
          endedAt: new Date().toISOString(),
          durationSec: Number(data.durationSec) || 0,
          connected: !!data.webrtcConnected,
          reason,
          via: this.sessionVia.get(sid),
          countries: Array.isArray(data.countries) ? data.countries : [],
        });
        this.sessionVia.delete(sid);
        if (this.callLog.length > CALL_LOG_KEPT) this.callLog.splice(0, this.callLog.length - CALL_LOG_KEPT);
        this.callLogDirty = true;
        if (reason === 'connection_timeout') this.current.failed++;
        if (data.webrtcConnected) {
          const s = Number(data.durationSec) || 0;
          d.connectedCallsEnded++;
          d.connectedDurationSumSec += s;
          const b = d.durationBuckets;
          if (s < 10) b.lt10s++;
          else if (s < 60) b.s10to60++;
          else if (s < 300) b.m1to5++;
          else if (s < 900) b.m5to15++;
          else b.gt15m++;
        }
        break;
      }
      case 'report':
        d.reports++;
        break;
      default:
        return;
    }
    this.dirty = true;
  }

  /** User left the queue without a match (disconnect). */
  forgetQueued(userId: string): void {
    this.queueRequestedAt.delete(userId);
  }

  // ---- admin views ----

  getLive() {
    const mem = process.memoryUsage();
    let oldest = Date.now();
    for (const ts of this.queueRequestedAt.values()) if (ts < oldest) oldest = ts;
    return {
      ...this.stats,
      queue: this.queueSize,
      longestWaitSec: this.queueRequestedAt.size ? Math.round((Date.now() - oldest) / 1000) : 0,
      uptimeSec: Math.round(process.uptime()),
      startedAt: new Date(this.startedAt).toISOString(),
      memoryMb: { rss: Math.round(mem.rss / 1e6), heapUsed: Math.round(mem.heapUsed / 1e6) },
      // Over the last full minute (the histogram is reset every minute).
      eventLoopLagMs: this.lastLag,
      store: this.store?.describe() || 'none',
    };
  }

  getMinutes(): MinutePoint[] {
    return [...this.minutes, { ...this.current, online: this.stats.onlineUsers, queue: this.queueSize }];
  }

  /** Most recent finished calls, newest first. */
  getCallLog(limit = CALL_LOG_KEPT): CallLogEntry[] {
    return this.callLog.slice(-limit).reverse();
  }

  getToday(): DayStats {
    this.rollDayIfNeeded();
    return JSON.parse(JSON.stringify(this.day));
  }

  /** The last `n` days, oldest first, today included. */
  async getHistory(n: number): Promise<DayStats[]> {
    const out: DayStats[] = [];
    const todayKey = today();
    for (let i = n - 1; i >= 0; i--) {
      const date = istDate(Date.now() - i * 86_400_000);
      if (date === todayKey) { out.push(this.getToday()); continue; }
      let day = this.pastDays.get(date);
      if (!day && this.store) {
        try {
          const saved = await this.store.get<DayStats>(`day#${date}`);
          day = saved ? { ...emptyDay(date), ...saved } : emptyDay(date);
          // Empty days are cached too, so a dashboard refresh doesn't re-query them.
          this.pastDays.set(date, day);
        } catch (err) {
          console.error(`❌ Failed to load stats for ${date}:`, err);
        }
      }
      out.push(day || emptyDay(date));
    }
    return out;
  }

  // ---- internals ----

  private minuteStart(): number {
    return Math.floor(Date.now() / 60_000) * 60_000;
  }

  private tick(): void {
    this.lastLag = {
      p50: Math.round(this.loopDelay.percentile(50) / 1e6),
      p99: Math.round(this.loopDelay.percentile(99) / 1e6),
      max: Math.round(this.loopDelay.max / 1e6),
    };
    this.loopDelay.reset();
    this.minutes.push({ ...this.current, online: this.stats.onlineUsers, queue: this.queueSize });
    if (this.minutes.length > MINUTES_KEPT) this.minutes.shift();
    this.current = { t: this.minuteStart(), matches: 0, connected: 0, failed: 0, online: 0, queue: 0 };
    // Drop queue timestamps older than an hour: those users left without a matching event.
    const cutoff = Date.now() - 3_600_000;
    for (const [id, ts] of this.queueRequestedAt) if (ts < cutoff) this.queueRequestedAt.delete(id);
    this.rollDayIfNeeded();
    void this.flush();
  }

  private rollDayIfNeeded(): void {
    const date = today();
    if (this.day.date === date) return;
    const finished = this.day;
    this.unsavedDays.push({ day: finished, users: Array.from(this.dayUsers) });
    this.pastDays.set(finished.date, finished);
    this.day = emptyDay(date);
    this.dayUsers = new Set();
    this.userChunksSaved = 0;
    this.dirty = true;
  }

  async flush(): Promise<void> {
    if (!this.store || !this.loaded) return;
    if (this.callLogDirty) {
      this.callLogDirty = false;
      try {
        await this.store.put('calllog', this.callLog);
      } catch (err) {
        console.error('❌ Failed to persist call log:', err);
        this.callLogDirty = true;
      }
    }
    // Finished days first; kept in the list until saved, so a failed save is retried.
    while (this.unsavedDays.length) {
      const { day, users } = this.unsavedDays[0];
      if (!(await this.persist(day, users, 0))) return;
      this.unsavedDays.shift();
    }
    if (!this.dirty) return;
    this.dirty = false;
    const n = await this.persist(this.day, Array.from(this.dayUsers), this.userChunksSaved);
    if (n === false) this.dirty = true;
    else this.userChunksSaved = n;
  }

  /**
   * Save a day and its unique-user chunks. Chunks before `fromChunk` are full and already saved,
   * so only the last (growing) ones are rewritten. Returns the number of full chunks, or false on failure.
   */
  private async persist(day: DayStats, users: string[], fromChunk: number): Promise<number | false> {
    if (!this.store) return 0;
    try {
      const chunks = Math.ceil(users.length / USER_CHUNK);
      for (let i = fromChunk; i < chunks; i++) {
        await this.store.put(`dayusers#${day.date}#${i}`, users.slice(i * USER_CHUNK, (i + 1) * USER_CHUNK));
      }
      await this.store.put(`day#${day.date}`, { ...day, userChunks: chunks });
      return Math.floor(users.length / USER_CHUNK);
    } catch (err) {
      console.error('❌ Failed to persist daily stats:', err);
      return false;
    }
  }

  private async loadToday(): Promise<void> {
    if (!this.store) return;
    for (let attempt = 1; !this.loaded; attempt++) {
      try {
        await this.mergeSavedToday();
        this.loaded = true;
      } catch (err) {
        console.error(`❌ Failed to load today's stats (attempt ${attempt}); saving is paused until it loads:`, err);
        await new Promise(r => setTimeout(r, Math.min(60_000, 2_000 * attempt)));
      }
    }
  }

  private async mergeSavedToday(): Promise<void> {
    if (!this.store) return;
    const savedLog = (await this.store.get<CallLogEntry[]>('calllog')) || [];
    if (savedLog.length) {
      this.callLog = [...savedLog, ...this.callLog].slice(-CALL_LOG_KEPT);
    }
    {
      const saved = await this.store.get<DayStats & { userChunks?: number }>(`day#${this.day.date}`);
      if (!saved || saved.date !== this.day.date) return;
      const savedUsers: string[] = [];
      for (let i = 0; i < (saved.userChunks || 0); i++) {
        savedUsers.push(...((await this.store.get<string[]>(`dayusers#${saved.date}#${i}`)) || []));
      }
      // Merge: events recorded since startup are added on top of the saved totals.
      const live = this.day;
      const merged = { ...emptyDay(saved.date), ...saved };
      delete (merged as any).userChunks;
      for (const id of savedUsers) if (this.dayUsers.size < MAX_UNIQUE_IDS) this.dayUsers.add(id);
      merged.connects += live.connects;
      merged.callRequests += live.callRequests;
      merged.webrtcConnected += live.webrtcConnected;
      merged.reports += live.reports;
      merged.waitCount += live.waitCount;
      merged.waitSumMs += live.waitSumMs;
      merged.connectedCallsEnded += live.connectedCallsEnded;
      merged.connectedDurationSumSec += live.connectedDurationSumSec;
      merged.peakOnline = Math.max(merged.peakOnline, live.peakOnline);
      merged.peakActiveCalls = Math.max(merged.peakActiveCalls, live.peakActiveCalls);
      for (const k of Object.keys(live.matches) as (keyof DayStats['matches'])[]) merged.matches[k] += live.matches[k];
      for (const k of Object.keys(live.durationBuckets) as (keyof DayStats['durationBuckets'])[]) merged.durationBuckets[k] += live.durationBuckets[k];
      for (const [k, v] of Object.entries(live.callEnds)) merged.callEnds[k] = (merged.callEnds[k] || 0) + v;
      for (const [k, v] of Object.entries(live.countries)) merged.countries[k] = (merged.countries[k] || 0) + v;
      merged.hourlyMatches = merged.hourlyMatches.map((v, i) => v + (live.hourlyMatches[i] || 0));
      merged.hourlyConnected = merged.hourlyConnected.map((v, i) => v + (live.hourlyConnected[i] || 0));
      merged.hourlyRequests = merged.hourlyRequests.map((v, i) => v + (live.hourlyRequests[i] || 0));
      merged.hourlyPeakOnline = merged.hourlyPeakOnline.map((v, i) => Math.max(v, live.hourlyPeakOnline[i] || 0));
      merged.uniqueUsers = this.dayUsers.size;
      this.day = merged;
      this.dirty = true;
      console.log(`📈 Restored today's stats from ${this.store.describe()}`);
    }
  }
}
