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
  let gen = 0
  let lastFetchAt = 0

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
    useTagStore().setPlaybackMode(false)
    useTagStore().clearPlaybackSnapshot()
  }

  function play(tagIds: string[]) {
    if (!active.value) return
    if (currentMs.value >= endMs.value) currentMs.value = startMs.value
    playing.value = true
    stopTimer()
    const tickMs = 200
    timer = window.setInterval(() => {
      if (!playing.value || !active.value) return
      const next = currentMs.value + tickMs * speed.value
      if (next >= endMs.value) {
        currentMs.value = endMs.value
        playing.value = false
        stopTimer()
        void seek(currentMs.value, tagIds)
        return
      }
      currentMs.value = next
      // 播放中节流拉快照，避免每个 tick 打爆 Influx
      if (Math.abs(currentMs.value - lastFetchAt) >= 400) {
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
    const my = ++gen
    loading.value = true
    error.value = ''
    try {
      // 不把订阅变量塞进 URL：变量一多会超过请求头长度，快照直接 400。
      // 不传 tagIds 时后端返回所有有历史点的变量，切页后也能取到同一时刻的值。
      const snap = await apiPlaybackSnapshot({ at: clamped, tagIds: [] })
      if (my !== gen) return
      const map: Record<string, TagValue> = {}
      for (const row of snap.values ?? []) {
        if (!row?.tagId) continue
        map[row.tagId] = {
          tagId: row.tagId,
          value: row.value as TagValue['value'],
          quality: (row.quality as TagValue['quality']) || 'Uncertain',
          timestamp: typeof row.timestamp === 'number' ? row.timestamp : clamped,
        }
      }
      values.value = map
      alarms.value = snap.alarms ?? []
      lastFetchAt = clamped
      useTagStore().applyPlaybackSnapshot(map, alarms.value)
    } catch (e) {
      if (my !== gen) return
      error.value = e instanceof Error ? e.message : '回放快照失败'
    } finally {
      if (my === gen) loading.value = false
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
