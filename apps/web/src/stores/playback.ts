import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ActiveAlarm, TagValue } from '@web-scada/core'
import { apiPlaybackSnapshot } from '@/shared/api/client'
import { useTagStore } from '@/stores/tag'
import {
  clearPlaybackRawData,
  loadPlaybackRawData,
  playbackRawAlarmsAt,
  playbackRawTimeline,
  playbackRawValuesAt,
} from '@/shared/runtime/playbackRawTimeline'

export type PlaybackSpeed = 1 | 2

/**
 * 工程级历史回放：所有页面共用一个回放时间。
 * 进入回放后画面仍在当前页；切页不退出，新页继续显示同一历史时刻。
 * 播放按查询阶段合并好的原始点时间轴逐个前进（1× 用相邻点实际间隔，2× 减半等待）。
 */
export const usePlaybackStore = defineStore('playback', () => {
  const active = ref(false)
  const playing = ref(false)
  const startMs = ref(0)
  const endMs = ref(0)
  const currentMs = ref(0)
  const speed = ref<PlaybackSpeed>(1)
  const loading = ref(false)
  const error = ref('')
  const panelOpen = ref(false)
  /** 原始点时间轴（多变量并集，升序）；查询完成后才有 */
  const rawTimeline = ref<number[]>([])

  /** 当前快照（无历史点的变量不在此 map，调用方不得编造） */
  const values = ref<Record<string, TagValue>>({})
  const alarms = ref<ActiveAlarm[]>([])

  let timer: number | null = null
  let lastFetchAt = 0
  /** 单飞：播放中只保留一条进行中的快照请求，新时刻合并到 queuedAt */
  let seekInFlight = false
  let queuedSeekAt: number | null = null
  let seekAbort: AbortController | null = null
  let seekGen = 0
  /** 播放步进世代：pause/exit/新 play 时作废旧的 setTimeout 链 */
  let playGen = 0
  let lastPlayTagIds: string[] = []
  /** 本次播放的墙钟锚点与回放时刻锚点，用来算每个原始点的截止时间 */
  let playAnchorWall = 0
  let playAnchorPlayback = 0

  const progress = computed(() => {
    const span = Math.max(1, endMs.value - startMs.value)
    return Math.min(1, Math.max(0, (currentMs.value - startMs.value) / span))
  })

  function openPanel() {
    panelOpen.value = true
    if (!active.value) {
      const now = Date.now()
      endMs.value = now
      startMs.value = now - 5 * 60 * 1000
      currentMs.value = startMs.value
    }
  }

  function closePanel() {
    panelOpen.value = false
  }

  function setRange(start: number, end: number) {
    if (!(end > start)) return
    startMs.value = start
    endMs.value = end
    if (currentMs.value < start || currentMs.value > end) currentMs.value = start
  }

  function setSpeed(next: PlaybackSpeed) {
    const s = next === 2 ? 2 : 1
    if (s === speed.value) return
    speed.value = s
    // 播放中改倍速：从当前时刻重新锚定墙钟，后续仍按截止时间走
    if (playing.value && active.value) {
      play(lastPlayTagIds)
    }
  }

  function setRawTimeline(times: number[]) {
    rawTimeline.value = times.slice()
  }

  async function prepareRawTimeline(tagIds: string[], from: number, to: number): Promise<void> {
    const res = await loadPlaybackRawData(tagIds, from, to)
    rawTimeline.value = res.times.slice()
  }

  async function enter(tagIds: string[]) {
    error.value = ''
    if (!(endMs.value > startMs.value)) {
      error.value = '请选择有效的开始/结束时间'
      return false
    }
    active.value = true
    playing.value = false
    currentMs.value = startMs.value
    useTagStore().setPlaybackMode(true)
    await seek(currentMs.value, tagIds)
    return true
  }

  async function exit() {
    playGen += 1
    stopTimer()
    playing.value = false
    active.value = false
    values.value = {}
    alarms.value = []
    error.value = ''
    rawTimeline.value = []
    clearPlaybackRawData()
    queuedSeekAt = null
    seekInFlight = false
    if (seekAbort) {
      seekAbort.abort()
      seekAbort = null
    }
    useTagStore().setPlaybackMode(false)
    useTagStore().clearPlaybackSnapshot()
  }

  /**
   * 按原始点本地缓存推进一帧（数值 + 报警），不打快照接口。
   * 播放步进用这个，保证 50ms 密点也不会被 500ms/单飞合并跳过。
   */
  function applyRawFrame(at: number): void {
    const clamped = Math.min(endMs.value, Math.max(startMs.value, Math.round(at)))
    currentMs.value = clamped
    const local = playbackRawValuesAt(clamped)
    const localAlarms = playbackRawAlarmsAt(clamped)
    if (Object.keys(local).length) values.value = local
    alarms.value = localAlarms
    useTagStore().applyPlaybackSnapshot(values.value, localAlarms)
  }

  function nextRawIndex(afterMs: number): number {
    const times = rawTimeline.value.length ? rawTimeline.value : playbackRawTimeline()
    let lo = 0
    let hi = times.length - 1
    let ans = times.length
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (times[mid] > afterMs) {
        ans = mid
        hi = mid - 1
      } else lo = mid + 1
    }
    return ans
  }

  function deadlineFor(pointMs: number): number {
    return playAnchorWall + (pointMs - playAnchorPlayback) / Math.max(1, speed.value)
  }

  function play(tagIds: string[]) {
    if (!active.value) return
    lastPlayTagIds = tagIds.slice()
    if (currentMs.value >= endMs.value) currentMs.value = startMs.value
    playing.value = true
    stopTimer()
    const my = ++playGen
    playAnchorWall = performance.now()
    playAnchorPlayback = currentMs.value
    const times = rawTimeline.value.length ? rawTimeline.value : playbackRawTimeline().slice()
    if (times.length) rawTimeline.value = times

    const finishAtEnd = () => {
      currentMs.value = endMs.value
      playing.value = false
      stopTimer()
      applyRawFrame(currentMs.value)
    }

    const scheduleNext = () => {
      if (my !== playGen || !playing.value || !active.value) return
      const axis = rawTimeline.value
      if (!axis.length) {
        fallbackWallClockPlay(tagIds, my)
        return
      }
      const idx = nextRawIndex(currentMs.value)
      if (idx >= axis.length) {
        if (currentMs.value < endMs.value) {
          const waitEnd = deadlineFor(endMs.value) - performance.now()
          if (waitEnd > 0.5) {
            timer = window.setTimeout(() => {
              timer = null
              if (my !== playGen || !playing.value || !active.value) return
              finishAtEnd()
            }, waitEnd)
            return
          }
        }
        finishAtEnd()
        return
      }
      const next = axis[idx]
      const wait = deadlineFor(next) - performance.now()
      if (wait > 0.5) {
        timer = window.setTimeout(() => {
          timer = null
          if (my !== playGen || !playing.value || !active.value) return
          applyRawFrame(next)
          scheduleNext()
        }, wait)
        return
      }
      // 已到或已过截止时间：立刻走到这个原始点。
      // 若后面还有已到期的点，继续逐个 apply，不合并跳过。
      // 同一同步回合里画面可能只画出最后一帧，但每个原始点的数值、报警和曲线缓冲都会依次写入。
      applyRawFrame(next)
      scheduleNext()
    }
    scheduleNext()
  }

  /** 无原始点时间轴时的旧逻辑：墙钟 × 倍速，快照仍节流 */
  function fallbackWallClockPlay(tagIds: string[], my: number) {
    let lastTickWall = performance.now()
    const tickMs = 100
    timer = window.setInterval(() => {
      if (my !== playGen || !playing.value || !active.value) return
      const wall = performance.now()
      const elapsed = Math.max(0, wall - lastTickWall)
      lastTickWall = wall
      const next = currentMs.value + elapsed * speed.value
      if (next >= endMs.value) {
        currentMs.value = endMs.value
        playing.value = false
        stopTimer()
        void seek(currentMs.value, tagIds)
        return
      }
      currentMs.value = next
      if (Math.abs(currentMs.value - lastFetchAt) >= 500) {
        void seek(currentMs.value, tagIds)
      }
    }, tickMs)
  }

  function pause() {
    playGen += 1
    playing.value = false
    stopTimer()
  }

  async function seek(at: number, tagIds: string[]) {
    void tagIds
    if (!active.value) return
    const clamped = Math.min(endMs.value, Math.max(startMs.value, Math.round(at)))
    currentMs.value = clamped

    // 已有请求在飞：只记下最新目标时刻。不要 abort——全量快照较慢，
    // 播放中若一直取消会导致数值永远停在进入时的那一帧。
    if (seekInFlight) {
      queuedSeekAt = clamped
      return
    }

    seekInFlight = true
    loading.value = true
    error.value = ''
    const my = ++seekGen

    try {
      let target = clamped
      while (active.value && my === seekGen) {
        queuedSeekAt = null
        seekAbort = new AbortController()
        const signal = seekAbort.signal
        try {
          // 优先只查当前订阅（本页 + 后台曲线）。几百个 id 会撑爆 URL，
          // 订阅为空或过多时才回退全量，保证切页后仍能取到新页变量。
          const subscribed = [...useTagStore().subscribed]
          const tagIdsForSnap =
            subscribed.length > 0 && subscribed.length <= 200 ? subscribed : []
          const snap = await apiPlaybackSnapshot({ at: target, tagIds: tagIdsForSnap, signal })
          if (!active.value || my !== seekGen) return
          const map: Record<string, TagValue> = {}
          for (const row of snap.values ?? []) {
            if (!row?.tagId) continue
            map[row.tagId] = {
              tagId: row.tagId,
              value: row.value as TagValue['value'],
              quality: (row.quality as TagValue['quality']) || 'Uncertain',
              timestamp: typeof row.timestamp === 'number' ? row.timestamp : target,
            }
          }
          // 本地原始点补齐快照里缺的变量
          const local = playbackRawValuesAt(target)
          for (const [id, row] of Object.entries(local)) {
            if (!map[id]) map[id] = row
          }
          values.value = map
          alarms.value = snap.alarms ?? []
          lastFetchAt = target
          // 播放中快照较慢时，时钟已由步进往前走；不要用过期 target 回拨
          if (!playing.value) currentMs.value = target
          useTagStore().applyPlaybackSnapshot(map, alarms.value)
        } catch (e) {
          if (!active.value || my !== seekGen) return
          if (signal.aborted) {
            // 被更新的目标时刻取消，继续 while 拉最新
          } else {
            error.value = e instanceof Error ? e.message : '回放快照失败'
          }
        }
        if (queuedSeekAt == null) break
        target = queuedSeekAt
        queuedSeekAt = null
      }
    } finally {
      if (my === seekGen) {
        seekInFlight = false
        loading.value = false
        if (active.value && queuedSeekAt != null) {
          const again = queuedSeekAt
          queuedSeekAt = null
          void seek(again, tagIds)
        }
      }
    }
  }

  function stopTimer() {
    if (timer != null) {
      window.clearTimeout(timer)
      window.clearInterval(timer)
      timer = null
    }
  }

  return {
    active,
    playing,
    startMs,
    endMs,
    currentMs,
    speed,
    loading,
    error,
    panelOpen,
    rawTimeline,
    values,
    alarms,
    progress,
    openPanel,
    closePanel,
    setRange,
    setSpeed,
    setRawTimeline,
    prepareRawTimeline,
    enter,
    exit,
    play,
    pause,
    seek,
    applyRawFrame,
  }
})
