import type { Page2D, Widget2D } from '@web-scada/core'
import { apiQueryTagHistory } from '@/shared/api/client'
import { echartTagIds } from '@/shared/echart/content'
import { replaceCurveSamples } from '@/shared/runtime/trendSeries'
import {
  applyTrendHistoryPlayback,
  setTrendHistoryPlaybackClock,
  resolveEchartEnterMaxPoints,
  resolveEchartEnterRange,
  restoreTrendHistoryPlayback,
  trendPresetSpanMs,
} from '@/shared/runtime/trendHistoryQuery'
import { useTagStore } from '@/stores/tag'
import { usePlaybackStore } from '@/stores/playback'
import { playbackRawSeriesUpTo } from '@/shared/runtime/playbackRawTimeline'

function pageWidgets(page: Page2D): Widget2D[] {
  return (page.layers ?? []).flatMap((layer) => layer.widgets ?? [])
}

function liveLineWidgets(page: Page2D): Widget2D[] {
  return pageWidgets(page).filter((widget) => {
    if (widget.visible === false) return false
    if (widget.type !== 'echart') return false
    const variant = String(widget.props.variant || '')
    if (!variant.startsWith('line') && !variant.startsWith('area')) return false
    return echartTagIds(widget.props).some((id) => Boolean(id))
  })
}

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function parseTimeMs(text: string | undefined): number | null {
  if (!text) return null
  const t = Date.parse(text)
  return Number.isFinite(t) ? t : null
}

/** 丢弃过期的曲线同步，避免切页/播放时旧请求先清空再失败把图画空 */
let syncGen = 0

/** 回放时按「回放时刻」为右端，用与实时相同的进页窗口规则填曲线缓冲。 */
export async function syncPlaybackCharts(page: Page2D, atMs: number): Promise<void> {
  const playback = usePlaybackStore()
  const my = ++syncGen
  setTrendHistoryPlaybackClock(atMs, { from: playback.startMs, to: playback.endMs })
  for (const widget of pageWidgets(page)) {
    if (widget.visible === false) continue
    if (widget.type === 'trendHistory') applyTrendHistoryPlayback(widget.id, atMs)
  }
  const widgets = liveLineWidgets(page)
  if (!widgets.length) return
  if (my !== syncGen) return
  const tags = useTagStore()

  const jobs: Array<{
    widget: Widget2D
    tagId: string
    spanMs: number
    maxPoints: number
    scanMs: number | null
  }> = []

  for (const widget of widgets) {
    const ids = echartTagIds(widget.props).filter(Boolean)
    const periods = ids.map((id) => tags.metas.find((m) => m.tagId === id)?.scanPeriodMs)
    const known = periods.some((ms) => Number(ms) > 0) ? periods : [1000]
    const rangeId = resolveEchartEnterRange(widget.props.range, known)
    const spanMs = trendPresetSpanMs(rangeId)
    const maxPoints = resolveEchartEnterMaxPoints(rangeId, known, widget.props.maxPoints)
    for (const tagId of ids) {
      const scanMs = tags.metas.find((m) => m.tagId === tagId)?.scanPeriodMs ?? null
      jobs.push({ widget, tagId, spanMs, maxPoints, scanMs })
    }
  }

  const byTag = new Map<string, { from: number; to: number; maxPoints: number }>()
  for (const job of jobs) {
    const from = Math.max(0, atMs - Math.max(job.spanMs, 1000))
    const prev = byTag.get(job.tagId)
    if (!prev) {
      byTag.set(job.tagId, { from, to: atMs, maxPoints: job.maxPoints })
    } else {
      byTag.set(job.tagId, {
        from: Math.min(prev.from, from),
        to: atMs,
        maxPoints: Math.max(prev.maxPoints, job.maxPoints),
      })
    }
  }

  const seriesMap = new Map<string, Array<{ t: number; v: number | null }>>()
  /** 本批历史请求成功的变量；失败的不替换，避免先清空后失败把图画空 */
  const fetchedTags = new Set<string>()
  const ids = [...byTag.keys()]
  const needFetch: string[] = []
  for (const id of ids) {
    const cached = playbackRawSeriesUpTo(id, atMs)
    if (cached) {
      seriesMap.set(id, cached)
      fetchedTags.add(id)
    } else {
      needFetch.push(id)
    }
  }
  for (let i = 0; i < needFetch.length; i += 8) {
    if (my !== syncGen) return
    const chunk = needFetch.slice(i, i + 8)
    const from = Math.min(...chunk.map((id) => byTag.get(id)!.from))
    const maxPoints = Math.max(...chunk.map((id) => byTag.get(id)!.maxPoints))
    try {
      const res = await apiQueryTagHistory({
        tagIds: chunk,
        start: new Date(from).toISOString(),
        stop: new Date(atMs + 1).toISOString(),
        maxPoints,
        agg: 'none',
      })
      if (my !== syncGen) return
      for (const id of chunk) {
        fetchedTags.add(id)
        if (!seriesMap.has(id)) seriesMap.set(id, [])
      }
      for (const s of res.series ?? []) {
        const points: Array<{ t: number; v: number | null }> = []
        for (const p of s.points ?? []) {
          const t = parseTimeMs(p.time)
          if (t == null || t > atMs) continue
          const bad = p.quality === 'Bad' || p.quality === 'Offline'
          points.push({ t, v: bad ? null : asNumber(p.value) })
        }
        seriesMap.set(s.tagId, points)
      }
    } catch {
      // 单批失败不阻断其它曲线；不替换这些 tag，保留原缓冲
    }
  }

  if (my !== syncGen) return

  for (const job of jobs) {
    if (!fetchedTags.has(job.tagId)) continue
    const pts = seriesMap.get(job.tagId) ?? []
    replaceCurveSamples(
      job.widget.id,
      job.tagId,
      pts.map((p) => p.t),
      pts.map((p) => p.v),
      job.maxPoints,
      job.scanMs,
    )
  }

  tags.notifyPlaybackCharts()
}

export function clearPlaybackCharts(): void {
  syncGen += 1
  setTrendHistoryPlaybackClock(null)
  restoreTrendHistoryPlayback()
  // 实时曲线退出回放后由实时采样自然重建
}
