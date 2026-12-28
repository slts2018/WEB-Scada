import { apiQueryTagHistory, apiListAlarmEvents, apiPlaybackSnapshot } from '@/shared/api/client'
import type { ActiveAlarm, AlarmEvent, AlarmLevel, TagValue } from '@web-scada/core'

/**
 * 回放按原始点播放：查询阶段把订阅变量的原始点整段取回，
 * 合并成统一时间轴；播放时按相邻点实际间隔 × 倍速前进，数值/曲线/报警都走本地缓存。
 */

export type PlaybackRawCurve = {
  t: number[]
  v: Array<number | string | null>
  q: Array<string | null>
}

const PLAYBACK_RAW_SERVER_CAP = 5000
const PLAYBACK_RAW_CHUNK_MS = 60_000

let range: { from: number; to: number } | null = null
let timeline: number[] = []
/** tagId → 原始点序列（已按时间升序、同刻去重保留最后一条） */
const curves = new Map<string, PlaybackRawCurve>()
/** 回放区间内的报警事件（按时间升序），用于本地重建活动表 */
let alarmEvents: AlarmEvent[] = []
/** 当前仍存在的报警配置 created_at */
let alarmConfigCreatedAt: Record<string, number> = {}
/** 全部删除记录 */
let alarmTombstones: Array<{ alarmId: string; deletedAt: number }> = []
let loadGen = 0

export function playbackRawTimeline(): readonly number[] {
  return timeline
}

export function playbackRawCurve(tagId: string): PlaybackRawCurve | null {
  return curves.get(tagId) ?? null
}

export function clearPlaybackRawData(): void {
  loadGen += 1
  range = null
  timeline = []
  curves.clear()
  alarmEvents = []
  alarmConfigCreatedAt = {}
  alarmTombstones = []
}

function asTagValue(
  tagId: string,
  value: number | string | null,
  quality: string | null | undefined,
  timestamp: number,
): TagValue {
  return {
    tagId,
    value: value as TagValue['value'],
    quality: (quality as TagValue['quality']) || 'Uncertain',
    timestamp,
  }
}

/** 取 at 时刻或之前最近一点的各变量值（无历史点的变量不出现） */
export function playbackRawValuesAt(at: number): Record<string, TagValue> {
  const map: Record<string, TagValue> = {}
  const tAt = Math.round(at)
  for (const [tagId, curve] of curves) {
    const { t, v, q } = curve
    if (!t.length) continue
    let lo = 0
    let hi = t.length - 1
    let best = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (t[mid] <= tAt) {
        best = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    if (best < 0) continue
    map[tagId] = asTagValue(tagId, v[best] ?? null, q[best], t[best])
  }
  return map
}

/** 左侧实时折线：截取 t <= at 的原始点 */
export function playbackRawSeriesUpTo(
  tagId: string,
  at: number,
): Array<{ t: number; v: number | null }> | null {
  const curve = curves.get(tagId)
  if (!curve) return null
  const tAt = Math.round(at)
  const out: Array<{ t: number; v: number | null }> = []
  for (let i = 0; i < curve.t.length; i++) {
    if (curve.t[i] > tAt) break
    const raw = curve.v[i]
    const q = curve.q[i]
    const bad = q === 'Bad' || q === 'Offline'
    const num = typeof raw === 'number' ? raw : raw == null || raw === '' ? null : Number(raw)
    out.push({ t: curve.t[i], v: bad || num == null || !Number.isFinite(num) ? null : num })
  }
  return out
}

type Track = {
  seen: boolean
  active: boolean
  acked: boolean
  tagId: string
  name: string
  level: string
  message: string
  value: TagValue['value']
  quality: string
  raisedAt: number
  updatedAt: number
  clearedAt: number | null
  ackedAt: number | null
}

function firstNonBlank(...vals: Array<string | null | undefined>): string {
  for (const v of vals) {
    if (v != null && String(v).trim() !== '') return String(v)
  }
  return ''
}

function parseValue(text: string | null | undefined): TagValue['value'] {
  if (text == null || text === '') return null
  if (text === 'true') return true
  if (text === 'false') return false
  const n = Number(text)
  return Number.isFinite(n) ? n : text
}

/** 与服务端 PlaybackController.configAliveAt 相同：删除后且尚未重建的配置不显示。 */
function configAliveAt(alarmId: string, at: number): boolean {
  const created = alarmConfigCreatedAt[alarmId]
  let deleted: number | null = null
  for (const row of alarmTombstones) {
    if (!row || row.alarmId !== alarmId) continue
    if (!(row.deletedAt <= at)) continue
    if (deleted == null || row.deletedAt > deleted) deleted = row.deletedAt
  }
  if (created != null && created <= at) {
    return deleted == null || created > deleted
  }
  if (deleted != null) return false
  return true
}

/**
 * 按 event_at <= at 的 raise/clear/ack 重建活动报警，并按配置创建时间和删除记录隐藏已删配置。
 */
export function playbackRawAlarmsAt(at: number): ActiveAlarm[] {
  const tAt = Math.round(at)
  const tracks = new Map<string, Track>()
  for (const ev of alarmEvents) {
    if (!ev?.alarmId || !(ev.eventAt <= tAt)) continue
    const kind = String(ev.eventKind || '')
      .trim()
      .toLowerCase()
    let t = tracks.get(ev.alarmId)
    if (!t) {
      t = {
        seen: false,
        active: false,
        acked: false,
        tagId: firstNonBlank(ev.tagId, ''),
        name: firstNonBlank(ev.name, ev.alarmId),
        level: firstNonBlank(ev.level, 'alarm'),
        message: firstNonBlank(ev.message, ev.name, ev.alarmId),
        value: null,
        quality: 'Good',
        raisedAt: ev.eventAt,
        updatedAt: ev.eventAt,
        clearedAt: null,
        ackedAt: null,
      }
      tracks.set(ev.alarmId, t)
    }
    if (!t.tagId) t.tagId = firstNonBlank(ev.tagId, t.tagId)
    if (!t.name) t.name = firstNonBlank(ev.name, t.name, ev.alarmId)
    if (kind === 'raise') {
      t.active = true
      t.raisedAt = ev.eventAt
      t.updatedAt = ev.eventAt
      t.clearedAt = null
      t.acked = false
      t.ackedAt = null
      t.message = firstNonBlank(ev.message, t.message, t.name)
      t.value = parseValue(ev.valueText)
      t.quality = firstNonBlank(ev.quality, t.quality, 'Good')
      t.seen = true
    } else if (kind === 'clear') {
      if (!t.seen) {
        t.active = false
        t.raisedAt = ev.eventAt
        t.seen = true
      }
      t.active = false
      t.clearedAt = ev.eventAt
      t.updatedAt = ev.eventAt
      t.message = firstNonBlank(ev.message, t.message, t.name)
      t.value = parseValue(ev.valueText)
      t.quality = firstNonBlank(ev.quality, t.quality, 'Good')
    } else if (kind === 'ack') {
      if (!t.seen) continue
      t.acked = true
      t.ackedAt = ev.eventAt
      t.updatedAt = ev.eventAt
    }
  }
  const out: ActiveAlarm[] = []
  for (const [alarmId, t] of tracks) {
    if (!t.seen) continue
    if (!t.active && t.acked) continue
    if (!configAliveAt(alarmId, tAt)) continue
    const level: AlarmLevel =
      t.level === 'info' || t.level === 'fault' || t.level === 'alarm' ? t.level : 'alarm'
    out.push({
      alarmId,
      tagId: t.tagId,
      name: t.name,
      level,
      message: t.message || t.name,
      value: t.value,
      quality: t.quality || 'Good',
      raisedAt: t.raisedAt,
      updatedAt: t.updatedAt,
      active: t.active,
      acked: t.acked,
      clearedAt: t.clearedAt,
      ackedAt: t.ackedAt,
    })
  }
  out.sort((a, b) => b.raisedAt - a.raisedAt)
  return out
}

type HistoryBatch = Awaited<ReturnType<typeof apiQueryTagHistory>>

async function fetchRawRange(
  tagIds: string[],
  from: number,
  to: number,
  signal: AbortSignal,
): Promise<Map<string, Map<number, NonNullable<HistoryBatch['series']>[number]['points'][number]>>> {
  const merged = new Map<string, Map<number, NonNullable<HistoryBatch['series']>[number]['points'][number]>>()
  const fetchRange = async (a: number, b: number, depth: number): Promise<void> => {
    const res = await apiQueryTagHistory({
      tagIds,
      start: new Date(a).toISOString(),
      stop: new Date(b).toISOString(),
      maxPoints: PLAYBACK_RAW_SERVER_CAP,
      agg: 'none',
      signal,
    })
    let truncated = false
    for (const item of res.series ?? []) {
      if ((item.points?.length ?? 0) >= PLAYBACK_RAW_SERVER_CAP - 1) truncated = true
    }
    if (truncated && b - a > 1000 && depth < 12) {
      const mid = Math.floor((a + b) / 2)
      await fetchRange(a, mid, depth + 1)
      await fetchRange(mid, b, depth + 1)
      return
    }
    for (const item of res.series ?? []) {
      let bucket = merged.get(item.tagId)
      if (!bucket) {
        bucket = new Map()
        merged.set(item.tagId, bucket)
      }
      for (const pt of item.points ?? []) {
        const t = Date.parse(String(pt.time))
        if (Number.isFinite(t)) bucket.set(t, pt)
      }
    }
  }
  const start = Math.round(from)
  const end = Math.round(to)
  for (let a = start; a < end; a += PLAYBACK_RAW_CHUNK_MS) {
    const b = Math.min(end, a + PLAYBACK_RAW_CHUNK_MS)
    await fetchRange(a, b === end ? end + 1 : b, 0)
  }
  return merged
}

/**
 * 查询回放要用的原始点：多变量时间戳取并集升序，作为播放步进轴。
 * 同时拉报警事件，供播放时本地重建活动表。
 */
export async function loadPlaybackRawData(
  tagIds: string[],
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<{ times: number[]; tagCount: number; pointCount: number }> {
  const my = ++loadGen
  const ids = [...new Set(tagIds.map((id) => String(id || '').trim()).filter(Boolean))]
  const ctrl = signal ?? new AbortController().signal
  if (!ids.length || !(to > from)) {
    if (my === loadGen) {
      range = { from: Math.round(from), to: Math.round(to) }
      timeline = []
      curves.clear()
      alarmEvents = []
    }
    return { times: [], tagCount: 0, pointCount: 0 }
  }

  const alarmPromise = apiListAlarmEvents({ to: Math.round(to), limit: 5000 }).catch(
    () => ({ items: [] as AlarmEvent[] }),
  )
  // 一次取回配置创建时间和删除记录，播放步进不再为报警打快照
  const metaPromise = apiPlaybackSnapshot({ at: Math.round(to), tagIds: [] }).catch(() => null)

  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += 8) chunks.push(ids.slice(i, i + 8))
  const merged = new Map<string, Map<number, NonNullable<HistoryBatch['series']>[number]['points'][number]>>()
  for (const chunk of chunks) {
    if (my !== loadGen) return { times: [], tagCount: 0, pointCount: 0 }
    const part = await fetchRawRange(chunk, from, to, ctrl)
    for (const [tagId, pts] of part) {
      let bucket = merged.get(tagId)
      if (!bucket) {
        bucket = new Map()
        merged.set(tagId, bucket)
      }
      for (const [t, pt] of pts) bucket.set(t, pt)
    }
  }
  if (my !== loadGen) return { times: [], tagCount: 0, pointCount: 0 }

  const timeSet = new Set<number>()
  const nextCurves = new Map<string, PlaybackRawCurve>()
  let pointCount = 0
  const fromR = Math.round(from)
  const toR = Math.round(to)
  for (const [tagId, pts] of merged) {
    const rows = [...pts.entries()].sort((a, b) => a[0] - b[0])
    const curve: PlaybackRawCurve = { t: [], v: [], q: [] }
    for (const [t, pt] of rows) {
      if (t < fromR || t > toR) continue
      curve.t.push(t)
      curve.v.push(pt.value as number | string | null)
      curve.q.push(pt.quality ?? null)
      timeSet.add(t)
    }
    pointCount += curve.t.length
    nextCurves.set(tagId, curve)
  }
  const times = [...timeSet].sort((a, b) => a - b)
  const alarmRes = await alarmPromise
  if (my !== loadGen) return { times: [], tagCount: 0, pointCount: 0 }
  const events = (alarmRes.items ?? []).slice().sort((a, b) => {
    const c = a.eventAt - b.eventAt
    if (c !== 0) return c
    return String(a.alarmId).localeCompare(String(b.alarmId))
  })

  range = { from: fromR, to: toR }
  timeline = times
  curves.clear()
  for (const [k, v] of nextCurves) curves.set(k, v)
  alarmEvents = events
  const meta = await metaPromise
  if (my !== loadGen) return { times: [], tagCount: 0, pointCount: 0 }
  alarmConfigCreatedAt = meta?.alarmConfigCreatedAt ? { ...meta.alarmConfigCreatedAt } : {}
  alarmTombstones = Array.isArray(meta?.alarmTombstones) ? meta!.alarmTombstones!.slice() : []
  return { times, tagCount: nextCurves.size, pointCount }
}

export function playbackRawRange(): { from: number; to: number } | null {
  return range ? { ...range } : null
}
