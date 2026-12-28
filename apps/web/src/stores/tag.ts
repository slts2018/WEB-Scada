import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import {
  MOCK_TAG_METAS,
  createInitialMockValues,
  effectiveTagSimulation,
  simulationFollowsClock,
  simulationSlot,
  stepSimulatedValue,
  type ActiveAlarm,
  type QualityCode,
  type TagMeta,
  type TagValue,
} from '@web-scada/core'
import { useDeviceStore } from './device'
import {
  ApiError,
  apiCreateTag,
  apiDeleteTag,
  apiListActiveAlarms,
  apiAckAlarm,
  apiListTags,
  apiUpdateTag,
  apiWriteTag,
  tagsWebSocketUrl,
} from '@/shared/api/client'
import { onAlarmHistoryLoaded, reloadAlarmHistoryQueries } from '@/shared/runtime/alarmHistoryQuery'
import { onTrendHistoryLoaded, reloadTrendHistoryQueries } from '@/shared/runtime/trendHistoryQuery'

type TagListener = (changedTagIds: string[]) => void

/**
 * Tag 数据源：优先 REST + WebSocket；后端不可用时回退本地 Mock。
 */
export const useTagStore = defineStore('tag', () => {
  const metas = ref<TagMeta[]>([...MOCK_TAG_METAS])
  const values = ref<Record<string, TagValue>>(
    Object.fromEntries(createInitialMockValues().map((v) => [v.tagId, v])),
  )
  const subscribed = ref<Set<string>>(new Set())
  /** 当前页面要看的变量。切页时整组换掉。 */
  const pageTagIds = new Set<string>()
  /** 工程里所有实时趋势的变量。切页后仍要收到值，才能在后台继续记点。 */
  const backgroundTagIds = new Set<string>()
  /** 变量表等监视器用：并入订阅，不覆盖页面/趋势订阅。 */
  const watchTagIds = new Set<string>()
  const connected = ref(false)
  /** 已经连上过后，后端或 WebSocket 断开：保持最后一值，品质标为 Offline */
  const realtimeOffline = ref(false)
  /** channel=仅实时通道断开，后端仍在采集；backend=后端也不可达 */
  const realtimeOfflineReason = ref<'channel' | 'backend' | null>(null)
  const realtimeOfflineMessage = computed(() => {
    if (!realtimeOffline.value) return ''
    if (realtimeOfflineReason.value === 'backend') {
      return '后端已断开，正在显示最后一值'
    }
    return '实时通道已断开，正在尝试重连（后端采集仍在运行）'
  })
  const mode = ref<'live' | 'mock'>('mock')
  const activeAlarms = ref<ActiveAlarm[]>([])
  const playbackMode = ref(false)
  const playbackValues = ref<Record<string, TagValue>>({})
  const liveAlarmsBackup = ref<ActiveAlarm[] | null>(null)
  const listeners = new Set<TagListener>()
  /** 收到推送立刻回调（曲线记点等）；不走 rAF，页面隐藏时也照样触发 */
  const immediateListeners = new Set<TagListener>()
  /** 同一帧内的多次推送合并成一次回调；页面隐藏时先积压，回到前台再刷新一次（只影响重画，不影响记点） */
  let pendingNotify: Set<string> | null = null
  let notifyFlushQueued = false
  let removeNotifyVisibility: (() => void) | null = null

  let ws: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let mockTimer: ReturnType<typeof setInterval> | null = null
  let qualityTimer: ReturnType<typeof setInterval> | null = null
  let historyTimer: ReturnType<typeof setInterval> | null = null
  let historySoon: ReturnType<typeof setTimeout> | null = null
  let wantLive = false
  let hadLiveSession = false
  let offlineTimer: ReturnType<typeof setTimeout> | null = null
  const simSlots = new Map<string, number>()
  const scanSlots = new Map<string, number>()

  const list = computed(() =>
    metas.value.map((meta) => ({
      meta,
      value: values.value[meta.tagId],
    })),
  )

  function flushPendingNotify() {
    notifyFlushQueued = false
    const batch = pendingNotify
    pendingNotify = null
    if (!batch || batch.size === 0) return
    const changed = [...batch]
    for (const listener of listeners) listener(changed)
  }

  function scheduleNotifyFlush() {
    if (notifyFlushQueued) return
    if (typeof document !== 'undefined' && document.hidden) return
    notifyFlushQueued = true
    const kick = () => flushPendingNotify()
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(kick)
    else setTimeout(kick, 0)
  }

  function notify(changed: string[]) {
    if (!changed.length) return
    // 先同步记点：隐藏时 rAF 不跑，若只积压 id，中间点会被 applyValues 覆盖丢掉
    for (const listener of immediateListeners) {
      try {
        listener(changed)
      } catch (err) {
        console.error('[tag] immediate listener failed', err)
      }
    }
    if (!pendingNotify) pendingNotify = new Set()
    for (const id of changed) pendingNotify.add(id)
    scheduleNotifyFlush()
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined' && !removeNotifyVisibility) {
    const onVisible = () => {
      if (pendingNotify && pendingNotify.size) scheduleNotifyFlush()
    }
    const onVisibilityChange = () => {
      if (!document.hidden) onVisible()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pageshow', onVisible)
    removeNotifyVisibility = () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pageshow', onVisible)
    }
  }

  onAlarmHistoryLoaded(() => notify(['__alarm_history__']))
  onTrendHistoryLoaded(() => notify(['__trend_history__']))

  function applyValues(list: TagValue[], silent = false) {
    const changed: string[] = []
    for (const v of list) {
      values.value[v.tagId] = v
      changed.push(v.tagId)
    }
    if (!silent) notify(changed)
  }

  function getValue(tagId: string): TagValue | undefined {
    if (playbackMode.value) return playbackValues.value[tagId]
    return values.value[tagId]
  }

  function setValue(tagId: string, value: TagValue['value'], quality: QualityCode = 'Good') {
    values.value[tagId] = {
      tagId,
      value,
      quality,
      timestamp: Date.now(),
    }
    notify([tagId])
  }

  async function hydrateFromServer(): Promise<boolean> {
    try {
      const res = await apiListTags()
      metas.value = res.items
      applyValues(res.values, true)
      mode.value = 'live'
      try {
        const alarms = await apiListActiveAlarms()
        activeAlarms.value = alarms.items ?? []
      } catch {
        activeAlarms.value = []
      }
      return true
    } catch {
      mode.value = 'mock'
      return false
    }
  }

  async function createTag(meta: TagMeta) {
    const saved = await apiCreateTag(meta)
    await hydrateFromServer()
    return saved
  }

  async function updateTag(tagId: string, patch: Partial<TagMeta>) {
    const saved = await apiUpdateTag(tagId, patch)
    await hydrateFromServer()
    return saved
  }

  async function removeTag(tagId: string) {
    await apiDeleteTag(tagId)
    await hydrateFromServer()
  }

  async function writeValue(
    tagId: string,
    value: TagValue['value'],
  ): Promise<{ ok: boolean; message: string }> {
    if (playbackMode.value) return { ok: false, message: '回放中，禁止写值' }
    const meta = metas.value.find((m) => m.tagId === tagId)
    if (!meta) return { ok: false, message: 'Tag 不存在' }
    if (!meta.writable) return { ok: false, message: 'Tag 只读' }

    if (mode.value === 'live') {
      try {
        const res = await apiWriteTag(tagId, value)
        if (res.value) applyValues([res.value])
        return { ok: res.ok, message: res.ok ? '写值成功' : res.message }
      } catch (e) {
        const body = e instanceof ApiError ? e.body : undefined
        const fromBody =
          body && typeof body === 'object' && body !== null && 'message' in body
            ? String((body as { message: unknown }).message || '').trim()
            : ''
        return { ok: false, message: fromBody || '写值请求失败' }
      }
    }

    await new Promise((r) => setTimeout(r, 80))
    setValue(tagId, value, 'Good')
    return { ok: true, message: '写值成功（本地 Mock）' }
  }

  function publishSubscription() {
    const ids = new Set<string>([...pageTagIds, ...backgroundTagIds, ...watchTagIds])
    subscribed.value = ids
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (ids.size) {
      ws.send(JSON.stringify({ type: 'subscribe', tagIds: [...ids] }))
    } else {
      ws.send(JSON.stringify({ type: 'unsubscribe' }))
    }
  }

  function setPageSubscription(tagIds: string[]) {
    pageTagIds.clear()
    for (const id of tagIds) if (id) pageTagIds.add(id)
    publishSubscription()
  }

  function clearPageSubscription() {
    pageTagIds.clear()
    publishSubscription()
  }

  function setBackgroundSubscription(tagIds: string[]) {
    const next = new Set(tagIds.filter(Boolean))
    if (next.size === backgroundTagIds.size && [...next].every((id) => backgroundTagIds.has(id))) {
      return
    }
    backgroundTagIds.clear()
    for (const id of next) backgroundTagIds.add(id)
    publishSubscription()
  }

  function setWatchSubscription(tagIds: string[]) {
    const next = new Set(tagIds.filter(Boolean))
    if (next.size === watchTagIds.size && [...next].every((id) => watchTagIds.has(id))) {
      return
    }
    watchTagIds.clear()
    for (const id of next) watchTagIds.add(id)
    publishSubscription()
  }

  function clearWatchSubscription() {
    if (!watchTagIds.size) return
    watchTagIds.clear()
    publishSubscription()
  }

  function addListener(listener: TagListener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  /** 推送到达时同步回调，页面隐藏也触发；用于曲线缓冲记点，不要做重画 */
  function addImmediateListener(listener: TagListener) {
    immediateListeners.add(listener)
    return () => immediateListeners.delete(listener)
  }

  function stopMockStream() {
    if (mockTimer) {
      clearInterval(mockTimer)
      mockTimer = null
    }
    if (qualityTimer) {
      clearInterval(qualityTimer)
      qualityTimer = null
    }
  }

  function startMockStream() {
    if (mockTimer) return
    mode.value = 'mock'
    mockTimer = setInterval(() => {
      const devices = useDeviceStore()
      const mockIds = new Set(
        devices.items.filter((d) => d.enabled && d.protocol === 'mock').map((d) => d.deviceId),
      )
      const changed: string[] = []
      const nowMs = Date.now()
      for (const meta of metas.value) {
        if (!meta.deviceId || !mockIds.has(meta.deviceId)) continue
        if (subscribed.value.size && !subscribed.value.has(meta.tagId)) continue
        const scan = Math.max(25, meta.scanPeriodMs ?? 1000)
        const scanSlot = Math.floor(nowMs / scan)
        if (scanSlots.get(meta.tagId) === scanSlot) continue
        scanSlots.set(meta.tagId, scanSlot)
        const sim = effectiveTagSimulation(meta)
        if (!sim.enabled) continue
        const slot = simulationFollowsClock(sim.mode) ? Math.floor(nowMs / 1000) : simulationSlot(nowMs, sim.periodSec)
        if (simSlots.get(meta.tagId) === slot) continue
        simSlots.set(meta.tagId, slot)
        const cur = values.value[meta.tagId]
        if (!cur) continue
        const next = stepSimulatedValue(meta, cur.value, Math.random(), nowMs)
        if (Object.is(next, cur.value)) continue
        values.value[meta.tagId] = {
          tagId: meta.tagId,
          value: next,
          quality: 'Good',
          timestamp: nowMs,
        }
        changed.push(meta.tagId)
      }
      if (changed.length) notify(changed)
    }, 50)
  }

  async function refreshAlarmHistory() {
    if (mode.value !== 'live') return
    try {
      await Promise.all([reloadAlarmHistoryQueries(), reloadTrendHistoryQueries()])
    } catch {
      // 单个控件的失败已在查询里保留上一份
    }
  }

  function scheduleHistoryRefresh() {
    if (historySoon) return
    historySoon = setTimeout(() => {
      historySoon = null
      void refreshAlarmHistory()
    }, 400)
  }

  function startHistoryPoll() {
    void refreshAlarmHistory()
    if (historyTimer) return
    historyTimer = setInterval(() => void refreshAlarmHistory(), 10000)
  }

  function stopHistoryPoll() {
    if (historyTimer) {
      clearInterval(historyTimer)
      historyTimer = null
    }
    if (historySoon) {
      clearTimeout(historySoon)
      historySoon = null
    }
  }

  function clearOfflineTimer() {
    if (offlineTimer) {
      clearTimeout(offlineTimer)
      offlineTimer = null
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (wantLive) connectRealtime()
    }, 2000)
  }

  function markLiveTagsOffline() {
    const changed: string[] = []
    const next = { ...values.value }
    for (const id of Object.keys(next)) {
      const cur = next[id]
      if (!cur || cur.quality === 'Offline') continue
      next[id] = { ...cur, quality: 'Offline' }
      changed.push(id)
    }
    if (!changed.length) return
    values.value = next
    notify(changed)
  }

  function enterRealtimeOffline(reason: 'channel' | 'backend') {
    if (!wantLive) return
    realtimeOffline.value = true
    if (reason === 'backend') {
      realtimeOfflineReason.value = 'backend'
      // 后端不可达时，客户端把品质标为 Offline，与「正在显示最后一值」一致。
      markLiveTagsOffline()
      return
    }
    // 仅实时通道断开：后端仍在轮询，REST 品质可能仍是 Good。
    // 不要改成 Offline，以免把设备故障和通道中断混在一起。
    if (realtimeOfflineReason.value !== 'backend') {
      realtimeOfflineReason.value = 'channel'
    }
  }

  function scheduleRealtimeOffline(
    delayMs = 3000,
    reason: 'channel' | 'backend' = 'channel',
  ) {
    if (!wantLive) return
    if (realtimeOffline.value) {
      if (reason === 'backend') enterRealtimeOffline('backend')
      return
    }
    if (offlineTimer) {
      if (reason !== 'backend') return
      clearTimeout(offlineTimer)
      offlineTimer = null
    }
    if (delayMs <= 0) {
      enterRealtimeOffline(reason)
      return
    }
    offlineTimer = setTimeout(() => {
      offlineTimer = null
      if (!wantLive || connected.value) return
      enterRealtimeOffline(reason)
    }, delayMs)
  }

  function clearRealtimeOffline() {
    clearOfflineTimer()
    realtimeOffline.value = false
    realtimeOfflineReason.value = null
  }

  function disconnectWs() {
    wantLive = false
    hadLiveSession = false
    stopHistoryPoll()
    clearRealtimeOffline()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (ws) {
      ws.onclose = null
      ws.close()
      ws = null
    }
    connected.value = false
  }

  function connectRealtime() {
    wantLive = true
    stopMockStream()
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      startHistoryPoll()
      return
    }

    void hydrateFromServer().then((ok) => {
      if (!wantLive) return
      if (!ok) {
        stopHistoryPoll()
        // 曾经在线时不要回退 Mock，否则画面会像一切正常；保持最后一值并提示通讯中断。
        if (hadLiveSession || mode.value === 'live') {
          scheduleRealtimeOffline(0, 'backend')
          scheduleReconnect()
          return
        }
        startMockStream()
        return
      }
      // REST 已通但 WS 可能仍未连上：横幅改为「仅通道断开」，品质以服务端为准（刚 hydrate）。
      if (realtimeOffline.value) {
        realtimeOfflineReason.value = 'channel'
      }
      // 并发 hydrate 时可能已有连接，避免再建一条并在错误 socket 上 send
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        startHistoryPoll()
        return
      }
      startHistoryPoll()
      let socket: WebSocket
      try {
        socket = new WebSocket(tagsWebSocketUrl())
      } catch {
        startMockStream()
        return
      }
      ws = socket

      socket.onopen = () => {
        if (ws !== socket || socket.readyState !== WebSocket.OPEN) return
        connected.value = true
        mode.value = 'live'
        hadLiveSession = true
        clearRealtimeOffline()
        // 空订阅必须显式 unsubscribe：服务端 subscribed==null 会推送全部变量。
        // 设计端未开实时预览时若不发此帧，行走变量会以每秒上百条 delta 淹没前端。
        if (subscribed.value.size) {
          socket.send(JSON.stringify({ type: 'subscribe', tagIds: [...subscribed.value] }))
        } else {
          socket.send(JSON.stringify({ type: 'unsubscribe' }))
        }
      }

      socket.onmessage = (ev) => {
        if (ws !== socket) return
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type: string
            metas?: TagMeta[]
            values?: TagValue[]
            active?: ActiveAlarm[]
            raised?: ActiveAlarm[]
            updated?: ActiveAlarm[]
            cleared?: string[]
          }
          if (msg.type === 'tag.snapshot') {
            if (msg.metas?.length) metas.value = msg.metas
            if (msg.values) applyValues(msg.values, true)
            notify(msg.values?.map((v) => v.tagId) ?? [])
          } else if (msg.type === 'tag.delta' && msg.values) {
            applyValues(msg.values)
          } else if (msg.type === 'alarm.snapshot') {
            if (!playbackMode.value) activeAlarms.value = msg.active ?? []
            notify(['__alarm__'])
            scheduleHistoryRefresh()
          } else if (msg.type === 'alarm.delta') {
            if (playbackMode.value) {
              /* ignore live alarm deltas while playing back */
            } else {
            const cleared = new Set(msg.cleared ?? [])
            const next = activeAlarms.value.filter((a) => !cleared.has(a.alarmId))
            for (const alarm of [...(msg.raised ?? []), ...(msg.updated ?? [])]) {
              const idx = next.findIndex((a) => a.alarmId === alarm.alarmId)
              if (idx >= 0) next[idx] = alarm
              else next.push(alarm)
            }
            activeAlarms.value = next
            notify(['__alarm__'])
            scheduleHistoryRefresh()
            }
          }
        } catch {
          // ignore
        }
      }

      socket.onclose = () => {
        if (ws === socket) {
          connected.value = false
          ws = null
        }
        if (!wantLive) return
        scheduleRealtimeOffline(3000, 'channel')
        scheduleReconnect()
      }

      socket.onerror = () => {
        // onclose will handle reconnect / fallback
      }
    })
  }

  /** 兼容旧调用名 */
  function startLiveOrMock() {
    connectRealtime()
  }

  async function ackAlarm(alarmId: string): Promise<{ ok: boolean; message: string }> {
    if (mode.value !== 'live') return { ok: false, message: '未连接服务，不能确认' }
    try {
      const res = await apiAckAlarm(alarmId)
      if (res.removed) {
        activeAlarms.value = activeAlarms.value.filter((a) => a.alarmId !== alarmId)
      } else if (res.alarm) {
        const next = activeAlarms.value.slice()
        const idx = next.findIndex((a) => a.alarmId === alarmId)
        if (idx >= 0) next[idx] = res.alarm
        else next.push(res.alarm)
        activeAlarms.value = next
      }
      notify(['__alarm__'])
      scheduleHistoryRefresh()
      return { ok: true, message: '已确认' }
    } catch {
      return { ok: false, message: '确认失败' }
    }
  }

  function setPlaybackMode(on: boolean) {
    playbackMode.value = on
    if (on) {
      if (liveAlarmsBackup.value == null) liveAlarmsBackup.value = activeAlarms.value.slice()
    } else {
      playbackValues.value = {}
      if (liveAlarmsBackup.value) {
        activeAlarms.value = liveAlarmsBackup.value
        liveAlarmsBackup.value = null
      }
      notify(['__playback__', '__alarm__'])
    }
  }

  function applyPlaybackSnapshot(map: Record<string, TagValue>, alarms: ActiveAlarm[]) {
    playbackValues.value = map
    activeAlarms.value = alarms
    const changed = Object.keys(map)
    changed.push('__playback__', '__alarm__')
    notify(changed)
  }

  function clearPlaybackSnapshot() {
    playbackValues.value = {}
    notify(['__playback__'])
  }

  function notifyPlaybackCharts() {
    notify(['__playback_charts__'])
  }

  return {
    metas,
    values,
    list,
    activeAlarms,
    subscribed,
    connected,
    realtimeOffline,
    realtimeOfflineReason,
    realtimeOfflineMessage,
    mode,
    getValue,
    setValue,
    writeValue,
    setPlaybackMode,
    applyPlaybackSnapshot,
    clearPlaybackSnapshot,
    notifyPlaybackCharts,
    playbackMode,
    ackAlarm,
    setPageSubscription,
    clearPageSubscription,
    setBackgroundSubscription,
    setWatchSubscription,
    clearWatchSubscription,
    addListener,
    addImmediateListener,
    hydrateFromServer,
    createTag,
    updateTag,
    removeTag,
    connectRealtime,
    disconnectWs,
    startMockStream,
    stopMockStream,
    startLiveOrMock,
  }
})
