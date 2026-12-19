import express, { Request, Response, NextFunction } from 'express';
import { createHash, timingSafeEqual } from 'crypto';
import { StatsManager } from './statsManager';
import { ModerationManager } from './moderationManager';
import { SocketManager } from './socketManager';

/**
 * Admin API, mounted at /admin/api. Every route needs
 *   Authorization: Bearer <ADMIN_TOKEN>
 * When ADMIN_TOKEN is unset (or shorter than 24 characters) the whole API is off and answers 404.
 */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

function clientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const first = Array.isArray(fwd) ? fwd[0] : fwd;
  return (first ? first.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
}

function sha(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

export function createAdminRouter(deps: {
  stats: StatsManager;
  moderation: ModerationManager;
  sockets: SocketManager;
}): express.Router {
  const router = express.Router();
  const token = process.env.ADMIN_TOKEN || '';
  const enabled = token.length >= 24;
  const failures = new Map<string, { count: number; first: number }>();

  if (!enabled) {
    console.log('🔒 Admin API disabled (set ADMIN_TOKEN, 24+ characters, to enable)');
  } else {
    console.log('🛠️ Admin API enabled at /admin/api');
  }

  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (!enabled) return res.status(404).json({ error: 'Not found' });

    const ip = clientIp(req);
    const f = failures.get(ip);
    if (f && Date.now() - f.first > FAILURE_WINDOW_MS) failures.delete(ip);
    const current = failures.get(ip);
    if (current && current.count >= MAX_FAILURES) {
      return res.status(429).json({ error: 'Too many failed attempts. Try again later.' });
    }

    const header = req.headers.authorization || '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    // Compare hashes so the comparison is constant-time regardless of length.
    if (!given || !timingSafeEqual(sha(given), sha(token))) {
      const entry = current || { count: 0, first: Date.now() };
      entry.count++;
      failures.set(ip, entry);
      console.log(`🚫 Admin auth failure from ${ip} (${entry.count})`);
      return res.status(401).json({ error: 'Unauthorized' });
    }
    failures.delete(ip);
    next();
  });

  const wrap = (fn: (req: Request, res: Response) => Promise<unknown> | unknown) =>
    (req: Request, res: Response) => {
      Promise.resolve(fn(req, res)).catch(err => {
        console.error('❌ Admin API error:', err);
        res.status(500).json({ error: 'Internal error' });
      });
    };

  router.get('/overview', wrap(async (req, res) => {
    const days = Math.min(90, Math.max(1, parseInt(String(req.query.days || '30'), 10) || 30));
    res.json({
      live: deps.stats.getLive(),
      minutes: deps.stats.getMinutes(),
      today: deps.stats.getToday(),
      history: await deps.stats.getHistory(days),
      calls: deps.sockets.getAdminCalls(),
      callLog: deps.stats.getCallLog(200),
    });
  }));

  router.get('/users', wrap((_req, res) => {
    res.json({ users: deps.sockets.getAdminUsers() });
  }));

  router.get('/reports', wrap((_req, res) => {
    const reports = deps.moderation.getAllReports()
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, 500)
      .map(r => ({ ...r, totalReportsAgainst: deps.moderation.getReportCount(r.reportedUserId) }));
    res.json({ reports });
  }));

  router.post('/reports/:id/review', wrap((req, res) => {
    const action = req.body?.action;
    if (!['warning', 'suspension', 'ban', 'none'].includes(action)) {
      return res.status(400).json({ error: 'Invalid action' });
    }
    deps.moderation.markReportReviewed(req.params.id, action);
    res.json({ ok: true });
  }));

  router.get('/bans', wrap((_req, res) => {
    res.json({ bans: deps.moderation.listBans() });
  }));

  router.post('/bans', wrap((req, res) => {
    const { clientId, ip, reason, durationHours, includeIp } = req.body || {};
    const id = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : undefined;
    let banIp = typeof ip === 'string' && ip.trim() ? ip.trim() : undefined;
    // Banning an online user by id can also pick up their current IP.
    if (!banIp && includeIp && id) banIp = deps.sockets.getUserIp(id);
    if (!id && !banIp) return res.status(400).json({ error: 'clientId or ip is required' });
    const hours = Number(durationHours);
    const ban = deps.moderation.addBan({
      clientId: id,
      ip: banIp,
      reason: typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'Violation of community guidelines',
      durationHours: Number.isFinite(hours) && hours > 0 ? hours : undefined,
    });
    const kicked = deps.sockets.enforceBan(ban);
    res.json({ ban, kicked });
  }));

  router.delete('/bans/:id', wrap((req, res) => {
    res.json({ ok: deps.moderation.removeBan(req.params.id) });
  }));

  router.post('/kick/:userId', wrap((req, res) => {
    const ok = deps.sockets.kickUser(req.params.userId, 'Disconnected by a moderator');
    res.json({ ok });
  }));

  router.post('/broadcast', wrap((req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 300) : '';
    if (!message) return res.status(400).json({ error: 'message is required' });
    deps.sockets.broadcast(message);
    res.json({ ok: true });
  }));

  return router;
}
