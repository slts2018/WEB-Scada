import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ActiveAlarm, TagValue } from '@web-scada/core'
import { apiPlaybackSnapshot } from '@/shared/api/client'
import { useTagStore } from '@/stores/tag'

export type PlaybackSpeed = 1 | 2

/**
 * 工程级历史回放：所有页面共用一个回放时间。
 * 进入回放后画面仍在当前页；切页不退出，新页继续显示同一历史时刻。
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

  /** 当前快照（无历史点的变量不在此 map，调用方不得编造） */
  const values = ref<Record<string, TagValue>>({})
  const alarms = ref<ActiveAlarm[]>([])

  let timer: number | null = null
  let lastFetchAt = 0
  /** 播放定时器上次墙钟，用来按真实流逝 × 倍速推进，避免 setInterval 抖动少走 */
  let lastTickWall = 0
  /** 单飞：播放中只保留一条进行中的快照请求，新时刻合并到 queuedAt */
  let seekInFlight = false
  let queuedSeekAt: number | null = null
  let seekAbort: AbortController | null = null
  let seekGen = 0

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
    speed.value = next === 2 ? 2 : 1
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
    stopTimer()
    playing.value = false
    active.value = false
    values.value = {}
    alarms.value = []
    error.value = ''
    queuedSeekAt = null
    seekInFlight = false
    if (seekAbort) {
      seekAbort.abort()
      seekAbort = null
    }
    useTagStore().setPlaybackMode(false)
    useTagStore().clearPlaybackSnapshot()
  }

  function play(tagIds: string[]) {
    if (!active.value) return
    if (currentMs.value >= endMs.value) currentMs.value = startMs.value
    playing.value = true
    stopTimer()
    lastTickWall = performance.now()
    const tickMs = 100
    timer = window.setInterval(() => {
      if (!playing.value || !active.value) return
      const wall = performance.now()
      const elapsed = Math.max(0, wall - lastTickWall)
      lastTickWall = wall
      // 按真实墙钟 × 倍速推进，不受 setInterval 抖动影响
      const next = currentMs.value + elapsed * speed.value
      if (next >= endMs.value) {
        currentMs.value = endMs.value
        playing.value = false
        stopTimer()
        void seek(currentMs.value, tagIds)
        return
      }
      currentMs.value = next
      // 播放中节流拉快照；单飞合并。间隔略大于快照耗时，减少排队积压
      if (Math.abs(currentMs.value - lastFetchAt) >= 500) {
        void seek(currentMs.value, tagIds)
      }
    }, tickMs)
  }

  function pause() {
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
          values.value = map
          alarms.value = snap.alarms ?? []
          lastFetchAt = target
          // 播放中快照较慢时，时钟已由 tick 往前走；不要用过期 target 回拨，否则 2× 会看起来偏慢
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
        // 循环结束后若又排入了新时刻（finally 与 play tick 竞态），再补一次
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
    values,
    alarms,
    progress,
    openPanel,
    closePanel,
    setRange,
    setSpeed,
    enter,
    exit,
    play,
    pause,
    seek,
  }
})
