'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { getBackendUrl } from '@/hooks/useSocket'

// ---------- types (mirror backend/src/statsManager.ts and adminRouter.ts) ----------

interface DayStats {
  date: string
  connects: number
  uniqueUsers: number
  callRequests: number
  matches: { filtered: number; fallback: number; callback: number }
  webrtcConnected: number
  callEnds: Record<string, number>
  durationBuckets: { lt10s: number; s10to60: number; m1to5: number; m5to15: number; gt15m: number }
  connectedDurationSumSec: number
  connectedCallsEnded: number
  waitCount: number
  waitSumMs: number
  countries: Record<string, number>
  reports: number
  peakOnline: number
  peakActiveCalls: number
  hourlyMatches: number[]
  hourlyConnected?: number[]
  hourlyRequests?: number[]
  hourlyPeakOnline?: number[]
}

interface MinutePoint { t: number; matches: number; connected: number; failed: number; online: number; queue: number }

interface Overview {
  live: {
    onlineUsers: number
    activeCalls: number
    totalSessions: number
    queue: number
    longestWaitSec: number
    uptimeSec: number
    startedAt: string
    memoryMb: { rss: number; heapUsed: number }
    eventLoopLagMs: { p50: number; p99: number; max: number }
    store: string
  }
  minutes: MinutePoint[]
  today: DayStats
  history: DayStats[]
  callLog: {
    sessionId: string
    startedAt: string
    endedAt: string
    durationSec: number
    connected: boolean
    reason: string
    via?: string
    countries: (string | null)[]
  }[]
  calls: {
    id: string
    user1: { id: string; country: string | null }
    user2: { id: string; country: string | null }
    durationSec: number
    webrtcConnected: boolean
  }[]
}

interface AdminUser { id: string; country: string | null; isInCall: boolean; joinedAt: string; ip: string | null; reports: number }

interface Report {
  id: string
  reporterId: string
  reportedUserId: string
  reason: string
  description?: string
  timestamp: string
  reviewed: boolean
  actionTaken?: string
  reportedIp?: string
  reportedCountry?: string
  totalReportsAgainst: number
}

interface Ban { id: string; clientId?: string; ip?: string; reason: string; createdAt: string; expiresAt?: string }

type Tab = 'overview' | 'timeline' | 'live' | 'moderation'

const TOKEN_KEY = 'pokytalk_admin_token'

// ---------- helpers ----------

const matchesOf = (d: DayStats) => d.matches.filtered + d.matches.fallback + d.matches.callback
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '—')
const fmtSec = (s: number) => {
  if (!isFinite(s) || s <= 0) return '0s'
  if (s < 60) return `${Math.round(s)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
  const h = Math.floor(s / 3600)
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`
}
const short = (id: string) => id.slice(0, 8)

// All admin times are shown in India Standard Time, whatever the viewer's own time zone.
const IST = 'Asia/Kolkata'
const istTime = (d: string | number | Date) =>
  new Date(d).toLocaleTimeString('en-IN', { timeZone: IST, hour: '2-digit', minute: '2-digit', hour12: true })
const istDateTime = (d: string | number | Date) =>
  new Date(d).toLocaleString('en-IN', { timeZone: IST, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })
const hourLabel = (h: number) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`
const hours24 = Array.from({ length: 24 }, (_, i) => i)
const timeAgo = (iso: string) => fmtSec((Date.now() - new Date(iso).getTime()) / 1000) + ' ago'

// ---------- small UI pieces ----------

function Card({ title, children, className = '' }: { title?: string; children: React.ReactNode; className?: string }) {
  return (
    <section className={`bg-gray-800/70 border border-gray-700 rounded-xl p-4 ${className}`}>
      {title && <h2 className="text-sm font-semibold text-gray-300 mb-3">{title}</h2>}
      {children}
    </section>
  )
}

function Stat({ label, value, hint, tone }: { label: string; value: React.ReactNode; hint?: string; tone?: 'good' | 'warn' | 'bad' }) {
  const color = tone === 'bad' ? 'text-red-400' : tone === 'warn' ? 'text-amber-300' : tone === 'good' ? 'text-emerald-400' : 'text-white'
  return (
    <div className="bg-gray-800/70 border border-gray-700 rounded-xl p-4">
      <div className="text-xs uppercase tracking-wide text-gray-400">{label}</div>
      <div className={`text-2xl font-semibold mt-1 tabular-nums ${color}`}>{value}</div>
      {hint && <div className="text-xs text-gray-500 mt-1">{hint}</div>}
    </div>
  )
}

/** Simple bar chart. Values on hover via <title>. */
function Bars({ values, labels, height = 120, color = '#60a5fa' }: { values: number[]; labels: string[]; height?: number; color?: string }) {
  const max = Math.max(1, ...values)
  const w = 100 / Math.max(1, values.length)
  return (
    <div>
      <svg viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }}>
        {values.map((v, i) => {
          const h = (v / max) * (height - 4)
          return (
            <rect key={i} x={i * w + w * 0.15} y={height - h} width={w * 0.7} height={h} fill={color} rx={0.4}>
              <title>{`${labels[i]}: ${v}`}</title>
            </rect>
          )
        })}
      </svg>
      <div className="flex justify-between text-[10px] text-gray-500 mt-1">
        <span>{labels[0]}</span>
        <span>max {max}</span>
        <span>{labels[labels.length - 1]}</span>
      </div>
    </div>
  )
}

function HBars({ rows }: { rows: [string, number][] }) {
  const total = rows.reduce((a, [, v]) => a + v, 0)
  const max = Math.max(1, ...rows.map(([, v]) => v))
  if (!rows.length) return <p className="text-sm text-gray-500">No data yet.</p>
  return (
    <div className="space-y-1.5">
      {rows.map(([k, v]) => (
        <div key={k} className="text-sm">
          <div className="flex justify-between text-gray-300">
            <span className="truncate">{k}</span>
            <span className="tabular-nums text-gray-400">{v} · {pct(v, total)}</span>
          </div>
          <div className="h-1.5 bg-gray-700 rounded">
            <div className="h-1.5 bg-sky-400 rounded" style={{ width: `${(v / max) * 100}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

// ---------- page ----------

export default function AdminPage() {
  const backend = useMemo(() => getBackendUrl(), [])
  const [token, setToken] = useState<string | null>(null)
  const [tokenInput, setTokenInput] = useState('')
  const [tab, setTab] = useState<Tab>('overview')
  const [range, setRange] = useState(30)
  const [timelineDate, setTimelineDate] = useState<string | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [users, setUsers] = useState<AdminUser[]>([])
  const [reports, setReports] = useState<Report[]>([])
  const [bans, setBans] = useState<Ban[]>([])
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null)

  useEffect(() => {
    setToken(sessionStorage.getItem(TOKEN_KEY))
  }, [])

  const api = useCallback(
    async <T,>(path: string, init?: RequestInit): Promise<T> => {
      const res = await fetch(`${backend}/admin/api${path}`, {
        ...init,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init?.headers || {}) },
      })
      if (res.status === 401) {
        sessionStorage.removeItem(TOKEN_KEY)
        setToken(null)
        throw new Error('Wrong admin token.')
      }
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`)
      return body as T
    },
    [backend, token],
  )

  const refresh = useCallback(async () => {
    if (!token) return
    try {
      const [o, u, r, b] = await Promise.all([
        api<Overview>(`/overview?days=${range}`),
        api<{ users: AdminUser[] }>('/users'),
        api<{ reports: Report[] }>('/reports'),
        api<{ bans: Ban[] }>('/bans'),
      ])
      setOverview(o)
      setUsers(u.users)
      setReports(r.reports)
      setBans(b.bans)
      setError(null)
      setUpdatedAt(new Date())
    } catch (e) {
      setError((e as Error).message)
    }
  }, [api, token, range])

  useEffect(() => {
    if (!token) return
    refresh()
    const id = setInterval(refresh, 10_000)
    return () => clearInterval(id)
  }, [token, refresh])

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    }
  }

  /** Returns true if a ban was created. */
  const banUser = async (clientId: string, reason = 'Violation of community guidelines'): Promise<boolean> => {
    const hours = window.prompt(`Ban ${short(clientId)}… for how many hours? Leave empty for permanent.`, '24')
    if (hours === null) return false
    const includeIp = window.confirm('Also ban their current IP address? (Shared networks may block other people.)')
    try {
      await api('/bans', { method: 'POST', body: JSON.stringify({ clientId, reason, durationHours: hours ? Number(hours) : undefined, includeIp }) })
      await refresh()
      return true
    } catch (e) {
      setError((e as Error).message)
      return false
    }
  }

  // ---------- login ----------

  if (!token) {
    return (
      <main className="min-h-screen bg-gray-900 text-white flex items-center justify-center p-6">
        <form
          className="w-full max-w-sm bg-gray-800 border border-gray-700 rounded-xl p-6 space-y-4"
          onSubmit={e => {
            e.preventDefault()
            if (!tokenInput.trim()) return
            sessionStorage.setItem(TOKEN_KEY, tokenInput.trim())
            setToken(tokenInput.trim())
            setTokenInput('')
          }}
        >
          <h1 className="text-xl font-semibold">Pokytalk admin</h1>
          <label className="block text-sm text-gray-300">
            Admin token
            <input
              type="password"
              autoComplete="current-password"
              value={tokenInput}
              onChange={e => setTokenInput(e.target.value)}
              className="mt-1 w-full rounded-lg bg-gray-900 border border-gray-600 px-3 py-2 text-white"
            />
          </label>
          {error && <p className="text-sm text-red-400">{error}</p>}
          <button className="w-full rounded-lg bg-sky-600 hover:bg-sky-500 py-2 font-medium">Sign in</button>
          <p className="text-xs text-gray-500">Kept for this browser tab only. Backend: {backend}</p>
        </form>
      </main>
    )
  }

  // ---------- derived ----------

  const t = overview?.today
  const hist = overview?.history || []
  const totals = hist.reduce(
    (a, d) => {
      a.matches += matchesOf(d)
      a.connected += d.webrtcConnected
      a.users += d.uniqueUsers
      a.reports += d.reports
      a.longCalls += d.durationBuckets.m1to5 + d.durationBuckets.m5to15 + d.durationBuckets.gt15m
      return a
    },
    { matches: 0, connected: 0, users: 0, reports: 0, longCalls: 0 },
  )
  const todayMatches = t ? matchesOf(t) : 0
  const connectRate = t && todayMatches ? t.webrtcConnected / todayMatches : 1
  const avgWait = t && t.waitCount ? t.waitSumMs / t.waitCount / 1000 : 0
  const avgCall = t && t.connectedCallsEnded ? t.connectedDurationSumSec / t.connectedCallsEnded : 0
  const openReports = reports.filter(r => !r.reviewed)

  const countryRows = (() => {
    const agg: Record<string, number> = {}
    for (const d of hist) for (const [k, v] of Object.entries(d.countries)) agg[k] = (agg[k] || 0) + v
    return Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, 12)
  })()

  const endRows = (() => {
    const agg: Record<string, number> = {}
    for (const d of hist) for (const [k, v] of Object.entries(d.callEnds)) agg[k] = (agg[k] || 0) + v
    return Object.entries(agg).sort((a, b) => b[1] - a[1])
  })()

  const durRows: [string, number][] = (() => {
    const b = { lt10s: 0, s10to60: 0, m1to5: 0, m5to15: 0, gt15m: 0 }
    for (const d of hist) for (const k of Object.keys(b) as (keyof typeof b)[]) b[k] += d.durationBuckets[k]
    return [['Under 10s', b.lt10s], ['10–60s', b.s10to60], ['1–5 min', b.m1to5], ['5–15 min', b.m5to15], ['15+ min', b.gt15m]]
  })()

  const hourly = (() => {
    const h = new Array(24).fill(0)
    for (const d of hist) d.hourlyMatches.forEach((v, i) => (h[i] += v))
    return h
  })()

  const dayLabels = hist.map(d => d.date.slice(5))
  const mins = overview?.minutes.slice(-120) || []
  const minLabels = mins.map(m => istTime(m.t))
  const allMins = overview?.minutes || []
  // Last 24h, averaged into 10-minute points so the chart stays readable.
  const tenMin = (() => {
    const out: { t: number; online: number }[] = []
    for (let i = 0; i < allMins.length; i += 10) {
      const chunk = allMins.slice(i, i + 10)
      out.push({ t: chunk[0].t, online: Math.max(...chunk.map(m => m.online)) })
    }
    return out
  })()
  const tDay = hist.find(d => d.date === timelineDate) || hist[hist.length - 1]
  const arr = (a?: number[]) => a || new Array(24).fill(0)

  // ---------- layout ----------

  return (
    <main className="min-h-screen bg-gray-900 text-white">
      <header className="sticky top-0 z-10 bg-gray-900/95 backdrop-blur border-b border-gray-800">
        <div className="max-w-7xl mx-auto px-4 py-3 flex flex-wrap items-center gap-3">
          <h1 className="font-semibold mr-4">Pokytalk admin</h1>
          {(['overview', 'timeline', 'live', 'moderation'] as Tab[]).map(k => (
            <button
              key={k}
              onClick={() => setTab(k)}
              className={`px-3 py-1.5 rounded-lg text-sm capitalize ${tab === k ? 'bg-sky-600' : 'bg-gray-800 hover:bg-gray-700'}`}
            >
              {k}
              {k === 'moderation' && openReports.length > 0 && (
                <span className="ml-1.5 rounded-full bg-red-500 px-1.5 text-xs">{openReports.length}</span>
              )}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-3 text-xs text-gray-400">
            {error && <span className="text-red-400">{error}</span>}
            {updatedAt && <span>Updated {istTime(updatedAt)} IST · auto every 10s</span>}
            <button onClick={refresh} className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700">Refresh</button>
            <button
              onClick={() => {
                sessionStorage.removeItem(TOKEN_KEY)
                setToken(null)
              }}
              className="px-2 py-1 rounded bg-gray-800 hover:bg-gray-700"
            >
              Sign out
            </button>
          </div>
        </div>
      </header>

      {!overview ? (
        <p className="p-8 text-gray-400">Loading…</p>
      ) : (
        <div className="max-w-7xl mx-auto p-4 space-y-4">
          {/* Live strip, on every tab */}
          <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-3">
            <Stat label="Online now" value={overview.live.onlineUsers} hint={`peak today ${t?.peakOnline ?? 0}`} />
            <Stat label="Active calls" value={overview.live.activeCalls} hint={`peak today ${t?.peakActiveCalls ?? 0}`} />
            <Stat
              label="In queue"
              value={overview.live.queue}
              hint={`longest wait ${fmtSec(overview.live.longestWaitSec)}`}
              tone={overview.live.longestWaitSec > 60 ? 'warn' : undefined}
            />
            <Stat label="Avg wait today" value={fmtSec(avgWait)} tone={avgWait > 30 ? 'warn' : undefined} />
            <Stat
              label="Audio connect rate"
              value={pct(t?.webrtcConnected || 0, todayMatches)}
              hint={`${t?.webrtcConnected ?? 0} of ${todayMatches} matches`}
              tone={todayMatches < 5 ? undefined : connectRate < 0.7 ? 'bad' : connectRate < 0.85 ? 'warn' : 'good'}
            />
            <Stat label="Avg call (connected)" value={fmtSec(avgCall)} />
            <Stat
              label="Server"
              value={`${overview.live.memoryMb.rss} MB`}
              hint={`up ${fmtSec(overview.live.uptimeSec)} · lag p99 ${overview.live.eventLoopLagMs.p99}ms`}
              tone={overview.live.eventLoopLagMs.p99 > 200 ? 'bad' : undefined}
            />
          </div>

          {tab === 'overview' && (
            <>
              <div className="flex items-center gap-2 text-sm">
                <span className="text-gray-400">Range</span>
                {[7, 30, 90].map(n => (
                  <button
                    key={n}
                    onClick={() => setRange(n)}
                    className={`px-2 py-1 rounded ${range === n ? 'bg-sky-600' : 'bg-gray-800 hover:bg-gray-700'}`}
                  >
                    {n}d
                  </button>
                ))}
                <span className="ml-auto text-xs text-gray-500">Storage: {overview.live.store}</span>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                <Stat label={`Users (sum of daily) ${range}d`} value={totals.users.toLocaleString()} />
                <Stat label={`Matches ${range}d`} value={totals.matches.toLocaleString()} />
                <Stat label="Audio connected" value={pct(totals.connected, totals.matches)} />
                <Stat label="Calls over 1 min" value={pct(totals.longCalls, totals.connected)} hint="of connected calls" />
                <Stat label={`Reports ${range}d`} value={totals.reports} />
              </div>

              <div className="grid md:grid-cols-2 gap-4">
                <Card title="Daily unique users">
                  <Bars values={hist.map(d => d.uniqueUsers)} labels={dayLabels} />
                </Card>
                <Card title="Daily matches">
                  <Bars values={hist.map(matchesOf)} labels={dayLabels} color="#a78bfa" />
                </Card>
                <Card title="Audio connect rate per day (%)">
                  <Bars
                    values={hist.map(d => (matchesOf(d) ? Math.round((d.webrtcConnected / matchesOf(d)) * 100) : 0))}
                    labels={dayLabels}
                    color="#34d399"
                  />
                </Card>
                <Card title={`Matches by hour (IST), last ${range} days`}>
                  <Bars values={hourly} labels={hourly.map((_, i) => hourLabel(i))} color="#fbbf24" />
                </Card>
              </div>

              <div className="grid md:grid-cols-3 gap-4">
                <Card title="Funnel today">
                  <HBars
                    rows={[
                      ['Connected to site', t?.connects || 0],
                      ['Requested a call', t?.callRequests || 0],
                      ['Matched (per user)', todayMatches * 2],
                      ['Audio connected (per user)', (t?.webrtcConnected || 0) * 2],
                    ]}
                  />
                </Card>
                <Card title="Call length (connected calls)">
                  <HBars rows={durRows} />
                </Card>
                <Card title="How calls ended">
                  <HBars rows={endRows} />
                </Card>
              </div>

              <Card title="Top countries (connections)">
                <div className="grid md:grid-cols-2 gap-x-8">
                  <HBars rows={countryRows.slice(0, 6)} />
                  <HBars rows={countryRows.slice(6)} />
                </div>
              </Card>
            </>
          )}

          {tab === 'timeline' && tDay && (
            <>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-gray-400">Day (IST)</span>
                <select
                  value={tDay.date}
                  onChange={e => setTimelineDate(e.target.value)}
                  className="rounded bg-gray-800 border border-gray-600 px-2 py-1"
                >
                  {hist.slice().reverse().map(d => (
                    <option key={d.date} value={d.date}>
                      {new Date(d.date + 'T00:00:00Z').toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' })}
                      {d.date === hist[hist.length - 1].date ? ' (today)' : ''}
                    </option>
                  ))}
                </select>
                <span className="text-xs text-gray-500">Hour-by-hour data is recorded in IST from this release on; older days only have matches by hour.</span>
              </div>

              <div className="grid md:grid-cols-2 gap-4">
                <Card title="Peak users online, by hour (IST)">
                  <Bars values={arr(tDay.hourlyPeakOnline)} labels={hours24.map(hourLabel)} />
                </Card>
                <Card title="People who tried to call, by hour (IST)">
                  <Bars values={arr(tDay.hourlyRequests)} labels={hours24.map(hourLabel)} color="#fbbf24" />
                </Card>
                <Card title="Calls matched, by hour (IST)">
                  <Bars values={arr(tDay.hourlyMatches)} labels={hours24.map(hourLabel)} color="#a78bfa" />
                </Card>
                <Card title="Calls with audio connected, by hour (IST)">
                  <Bars values={arr(tDay.hourlyConnected)} labels={hours24.map(hourLabel)} color="#34d399" />
                </Card>
              </div>

              <Card title="Hour by hour (IST)">
                <div className="max-h-[420px] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-gray-400 sticky top-0 bg-gray-800">
                      <tr>
                        <th className="py-1">Hour</th>
                        <th>Peak online</th>
                        <th>Tried to call</th>
                        <th>Matched</th>
                        <th>Audio connected</th>
                      </tr>
                    </thead>
                    <tbody>
                      {hours24
                        .filter(h => arr(tDay.hourlyPeakOnline)[h] || arr(tDay.hourlyRequests)[h] || tDay.hourlyMatches[h])
                        .map(h => (
                          <tr key={h} className="border-t border-gray-700 tabular-nums">
                            <td className="py-1.5">{hourLabel(h)} – {hourLabel((h + 1) % 24)}</td>
                            <td>{arr(tDay.hourlyPeakOnline)[h]}</td>
                            <td>{arr(tDay.hourlyRequests)[h]}</td>
                            <td>{tDay.hourlyMatches[h]}</td>
                            <td>{arr(tDay.hourlyConnected)[h]}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                  {!hours24.some(h => arr(tDay.hourlyPeakOnline)[h] || arr(tDay.hourlyRequests)[h] || tDay.hourlyMatches[h]) && (
                    <p className="py-2 text-sm text-gray-500">No activity recorded for this day.</p>
                  )}
                </div>
              </Card>

              <Card title={`Recent calls (${overview.callLog.length}, newest first, IST)`}>
                <div className="max-h-[560px] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-gray-400 sticky top-0 bg-gray-800">
                      <tr>
                        <th className="py-1">Started</th>
                        <th>Ended</th>
                        <th>Length</th>
                        <th>Countries</th>
                        <th>Audio</th>
                        <th>How it ended</th>
                        <th>Matched via</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.callLog.map(c => (
                        <tr key={c.sessionId + c.endedAt} className="border-t border-gray-700">
                          <td className="py-1.5 whitespace-nowrap">{istDateTime(c.startedAt)}</td>
                          <td className="whitespace-nowrap">{istTime(c.endedAt)}</td>
                          <td className="tabular-nums">{fmtSec(c.durationSec)}</td>
                          <td>{c.countries.map(x => x || '?').join(' ↔ ') || '—'}</td>
                          <td>{c.connected ? <span className="text-emerald-400">yes</span> : <span className="text-red-400">no</span>}</td>
                          <td>{c.reason.replace(/_/g, ' ')}</td>
                          <td>{c.via || '—'}</td>
                        </tr>
                      ))}
                      {!overview.callLog.length && (
                        <tr><td colSpan={7} className="py-2 text-gray-500">No finished calls recorded yet.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
          )}

          {tab === 'live' && (
            <>
              <div className="grid md:grid-cols-2 gap-4">
                <Card title="Online users, last 24 hours (peak per 10 min, IST)">
                  <Bars values={tenMin.map(m => m.online)} labels={tenMin.map(m => istTime(m.t))} />
                </Card>
                <Card title="Online users, last 2 hours (IST)">
                  <Bars values={mins.map(m => m.online)} labels={minLabels} />
                </Card>
                <Card title="Matches per minute">
                  <Bars values={mins.map(m => m.matches)} labels={minLabels} color="#a78bfa" />
                </Card>
                <Card title="Queue size per minute">
                  <Bars values={mins.map(m => m.queue)} labels={minLabels} color="#fbbf24" />
                </Card>
                <Card title="Connection timeouts per minute">
                  <Bars values={mins.map(m => m.failed)} labels={minLabels} color="#f87171" />
                </Card>
              </div>

              <Card title={`Active calls (${overview.calls.length})`}>
                <table className="w-full text-sm">
                  <thead className="text-left text-gray-400">
                    <tr>
                      <th className="py-1">Users</th>
                      <th>Countries</th>
                      <th>Duration</th>
                      <th>Audio</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.calls.map(c => (
                      <tr key={c.id} className="border-t border-gray-700">
                        <td className="py-1.5 font-mono text-xs">{short(c.user1.id)} ↔ {short(c.user2.id)}</td>
                        <td>{c.user1.country || '?'} ↔ {c.user2.country || '?'}</td>
                        <td className="tabular-nums">{fmtSec(c.durationSec)}</td>
                        <td>{c.webrtcConnected ? <span className="text-emerald-400">connected</span> : <span className="text-amber-300">connecting…</span>}</td>
                      </tr>
                    ))}
                    {!overview.calls.length && (
                      <tr><td colSpan={4} className="py-2 text-gray-500">No calls right now.</td></tr>
                    )}
                  </tbody>
                </table>
              </Card>

              <Card title={`Online users (${users.length})`}>
                <div className="max-h-[480px] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-gray-400 sticky top-0 bg-gray-800">
                      <tr>
                        <th className="py-1">ID</th>
                        <th>Country</th>
                        <th>State</th>
                        <th>Online for</th>
                        <th>IP</th>
                        <th>Reports</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {users
                        .slice()
                        .sort((a, b) => b.reports - a.reports)
                        .map(u => (
                          <tr key={u.id} className="border-t border-gray-700">
                            <td className="py-1.5 font-mono text-xs" title={u.id}>{short(u.id)}</td>
                            <td>{u.country || '?'}</td>
                            <td>{u.isInCall ? 'in call' : 'idle / queue'}</td>
                            <td>{fmtSec((Date.now() - new Date(u.joinedAt).getTime()) / 1000)}</td>
                            <td className="font-mono text-xs">{u.ip || '—'}</td>
                            <td className={u.reports ? 'text-red-400' : ''}>{u.reports}</td>
                            <td className="text-right space-x-2 whitespace-nowrap">
                              <button
                                className="text-xs px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600"
                                onClick={() =>
                                  window.confirm(`Disconnect ${short(u.id)}…?`) &&
                                  act(() => api(`/kick/${encodeURIComponent(u.id)}`, { method: 'POST' }))
                                }
                              >
                                Kick
                              </button>
                              <button className="text-xs px-2 py-0.5 rounded bg-red-700 hover:bg-red-600" onClick={() => banUser(u.id)}>
                                Ban
                              </button>
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </Card>

              <BroadcastBox onSend={msg => act(() => api('/broadcast', { method: 'POST', body: JSON.stringify({ message: msg }) }))} />
            </>
          )}

          {tab === 'moderation' && (
            <>
              <Card title={`Reports (${openReports.length} open, ${reports.length} total)`}>
                <div className="max-h-[560px] overflow-auto">
                  <table className="w-full text-sm">
                    <thead className="text-left text-gray-400 sticky top-0 bg-gray-800">
                      <tr>
                        <th className="py-1">When</th>
                        <th>Reported user</th>
                        <th>Reason</th>
                        <th>Details</th>
                        <th>Total vs user</th>
                        <th>Status</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {reports.map(r => (
                        <tr key={r.id} className={`border-t border-gray-700 align-top ${r.reviewed ? 'opacity-50' : ''}`}>
                          <td className="py-1.5 whitespace-nowrap" title={timeAgo(r.timestamp)}>{istDateTime(r.timestamp)}</td>
                          <td className="font-mono text-xs" title={r.reportedUserId}>
                            {short(r.reportedUserId)}
                            <div className="text-gray-500">{r.reportedCountry || ''} {r.reportedIp || ''}</div>
                          </td>
                          <td>{r.reason.replace(/_/g, ' ')}</td>
                          <td className="max-w-xs break-words text-gray-300">{r.description || '—'}</td>
                          <td className={r.totalReportsAgainst >= 3 ? 'text-red-400 font-semibold' : ''}>{r.totalReportsAgainst}</td>
                          <td>{r.reviewed ? r.actionTaken || 'reviewed' : <span className="text-amber-300">open</span>}</td>
                          <td className="text-right space-x-1 whitespace-nowrap">
                            {!r.reviewed && (
                              <>
                                <button
                                  className="text-xs px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600"
                                  onClick={() => act(() => api(`/reports/${r.id}/review`, { method: 'POST', body: JSON.stringify({ action: 'none' }) }))}
                                >
                                  Dismiss
                                </button>
                                <button
                                  className="text-xs px-2 py-0.5 rounded bg-red-700 hover:bg-red-600"
                                  onClick={async () => {
                                    if (!(await banUser(r.reportedUserId, `Reported for ${r.reason.replace(/_/g, ' ')}`))) return
                                    await act(() => api(`/reports/${r.id}/review`, { method: 'POST', body: JSON.stringify({ action: 'ban' }) }))
                                  }}
                                >
                                  Ban
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      ))}
                      {!reports.length && (
                        <tr><td colSpan={7} className="py-2 text-gray-500">No reports.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>

              <Card title={`Bans (${bans.length})`}>
                <ManualBan onBan={body => act(() => api('/bans', { method: 'POST', body: JSON.stringify(body) }))} />
                <table className="w-full text-sm mt-3">
                  <thead className="text-left text-gray-400">
                    <tr>
                      <th className="py-1">Client ID</th>
                      <th>IP</th>
                      <th>Reason</th>
                      <th>Created</th>
                      <th>Expires</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {bans.map(b => (
                      <tr key={b.id} className="border-t border-gray-700">
                        <td className="py-1.5 font-mono text-xs" title={b.clientId}>{b.clientId ? short(b.clientId) : '—'}</td>
                        <td className="font-mono text-xs">{b.ip || '—'}</td>
                        <td>{b.reason}</td>
                        <td>{istDateTime(b.createdAt)}</td>
                        <td>{b.expiresAt ? istDateTime(b.expiresAt) : 'never'}</td>
                        <td className="text-right">
                          <button
                            className="text-xs px-2 py-0.5 rounded bg-gray-700 hover:bg-gray-600"
                            onClick={() => window.confirm('Lift this ban?') && act(() => api(`/bans/${b.id}`, { method: 'DELETE' }))}
                          >
                            Unban
                          </button>
                        </td>
                      </tr>
                    ))}
                    {!bans.length && (
                      <tr><td colSpan={6} className="py-2 text-gray-500">No active bans.</td></tr>
                    )}
                  </tbody>
                </table>
              </Card>
            </>
          )}
        </div>
      )}
    </main>
  )
}

function BroadcastBox({ onSend }: { onSend: (msg: string) => void }) {
  const [msg, setMsg] = useState('')
  return (
    <Card title="Broadcast a message to everyone online">
      <form
        className="flex gap-2"
        onSubmit={e => {
          e.preventDefault()
          if (!msg.trim() || !window.confirm(`Send to everyone online?\n\n${msg}`)) return
          onSend(msg.trim())
          setMsg('')
        }}
      >
        <input
          value={msg}
          onChange={e => setMsg(e.target.value)}
          maxLength={300}
          placeholder="e.g. Short maintenance in 5 minutes. Calls will reconnect."
          className="flex-1 rounded-lg bg-gray-900 border border-gray-600 px-3 py-2"
        />
        <button className="rounded-lg bg-sky-600 hover:bg-sky-500 px-4">Send</button>
      </form>
    </Card>
  )
}

function ManualBan({ onBan }: { onBan: (b: { clientId?: string; ip?: string; reason: string; durationHours?: number }) => void }) {
  const [clientId, setClientId] = useState('')
  const [ip, setIp] = useState('')
  const [reason, setReason] = useState('')
  const [hours, setHours] = useState('')
  return (
    <form
      className="grid grid-cols-2 md:grid-cols-5 gap-2"
      onSubmit={e => {
        e.preventDefault()
        if (!clientId.trim() && !ip.trim()) return
        onBan({
          clientId: clientId.trim() || undefined,
          ip: ip.trim() || undefined,
          reason: reason.trim() || 'Violation of community guidelines',
          durationHours: hours ? Number(hours) : undefined,
        })
        setClientId('')
        setIp('')
        setReason('')
        setHours('')
      }}
    >
      <input value={clientId} onChange={e => setClientId(e.target.value)} placeholder="Client ID" className="rounded bg-gray-900 border border-gray-600 px-2 py-1.5 text-sm" />
      <input value={ip} onChange={e => setIp(e.target.value)} placeholder="IP address" className="rounded bg-gray-900 border border-gray-600 px-2 py-1.5 text-sm" />
      <input value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason" className="rounded bg-gray-900 border border-gray-600 px-2 py-1.5 text-sm" />
      <input value={hours} onChange={e => setHours(e.target.value)} placeholder="Hours (empty = forever)" inputMode="numeric" className="rounded bg-gray-900 border border-gray-600 px-2 py-1.5 text-sm" />
      <button className="rounded bg-red-700 hover:bg-red-600 text-sm">Add ban</button>
    </form>
  )
}
