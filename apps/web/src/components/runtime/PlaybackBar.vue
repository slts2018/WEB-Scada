<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { usePlaybackStore, type PlaybackSpeed } from '@/stores/playback'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { syncPlaybackCharts, clearPlaybackCharts } from '@/shared/runtime/playbackCharts'
import { trendHistoryLoadingCount } from '@/shared/runtime/trendHistoryQuery'
import type { Page2D } from '@web-scada/core'
import { RUNTIME_PLAYBACK_TOGGLE_EVENT } from '@/shared/runtime/runtimeActionWidgets'

const playback = usePlaybackStore()
const project = useProjectStore()
const tags = useTagStore()

const rangeDraft = ref<[Date, Date] | null>(null)

/**
 * 「查询」：点了查询并等回放数据（快照 + 历史趋势整段原始点）准备好之后，
 * 进度条和下面的播放 / 倍速 / 退出才能用。查询后又改了起止时间，要重新查询。
 */
const querying = ref(false)
const queriedRange = ref<{ from: number; to: number } | null>(null)

function draftRange(): { from: number; to: number } | null {
  const v = rangeDraft.value
  if (!v || v.length !== 2) return null
  const from = v[0]?.getTime()
  const to = v[1]?.getTime()
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) return null
  return { from, to }
}

const rangeChangedSinceQuery = computed(() => {
  const q = queriedRange.value
  if (!q) return true
  const d = draftRange()
  if (!d) return true
  return d.from !== q.from || d.to !== q.to
})

/** 已查询完成，且起止时间没再改过 */
const controlsReady = computed(
  () => playback.active && !querying.value && queriedRange.value != null && !rangeChangedSinceQuery.value,
)

/** 面板拖动：相对默认位置的偏移。点回放打开面板时放到画面中央；从悬浮球打开时让「收起」落在球的位置 */
const panelOffset = ref({ x: 0, y: 0 })
const rootEl = ref<HTMLElement | null>(null)
/** 点「收起」后面板隐藏，显示悬浮球；点悬浮球再打开面板。退出回放后悬浮球消失 */
const collapsedToBall = ref(false)
const ballPos = ref<{ x: number; y: number } | null>(null)
let ballDrag: { startX: number; startY: number; originX: number; originY: number; moved: boolean } | null = null
const BALL_SIZE = 56
const collapseBtnEl = ref<HTMLElement | null>(null)
/** 下一次打开面板是否来自点击悬浮球 */
let openFromBall = false

function clampBall(x: number, y: number): { x: number; y: number } {
  const root = rootEl.value?.getBoundingClientRect()
  const maxX = Math.max(0, (root?.width ?? window.innerWidth) - BALL_SIZE)
  const maxY = Math.max(0, (root?.height ?? window.innerHeight) - BALL_SIZE)
  return { x: Math.min(maxX, Math.max(0, x)), y: Math.min(maxY, Math.max(0, y)) }
}

/** 收起那一刻，把悬浮球中心放到「收起」文字中心（按当时的实际位置，面板拖到别处也一样） */
function placeBallAtCollapseButton(): void {
  const root = rootEl.value?.getBoundingClientRect()
  const btn = collapseBtnEl.value?.getBoundingClientRect()
  if (!root || !btn || btn.width <= 0) return
  const cx = btn.left + btn.width / 2 - root.left
  const cy = btn.top + btn.height / 2 - root.top
  ballPos.value = clampBall(cx - BALL_SIZE / 2, cy - BALL_SIZE / 2)
}

function collapsePanel(): void {
  // 还没进入回放（或已退出回放）：按钮是「关闭」，只关面板，不出现悬浮球
  if (!playback.active) {
    collapsedToBall.value = false
    playback.closePanel()
    return
  }
  placeBallAtCollapseButton()
  playback.closePanel()
  collapsedToBall.value = true
}

const ballStyle = computed(() => {
  if (!ballPos.value) return { right: '24px', bottom: '24px' }
  return { left: ballPos.value.x + 'px', top: ballPos.value.y + 'px', right: 'auto', bottom: 'auto' }
})

function onBallMove(ev: MouseEvent): void {
  if (!ballDrag) return
  const dx = ev.clientX - ballDrag.startX
  const dy = ev.clientY - ballDrag.startY
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) ballDrag.moved = true
  const root = rootEl.value?.getBoundingClientRect()
  const maxX = Math.max(0, (root?.width ?? window.innerWidth) - 56)
  const maxY = Math.max(0, (root?.height ?? window.innerHeight) - 56)
  ballPos.value = {
    x: Math.min(maxX, Math.max(0, ballDrag.originX + dx)),
    y: Math.min(maxY, Math.max(0, ballDrag.originY + dy)),
  }
}

function onBallUp(): void {
  const moved = ballDrag?.moved === true
  ballDrag = null
  window.removeEventListener('mousemove', onBallMove)
  window.removeEventListener('mouseup', onBallUp)
  if (!moved) {
    openFromBall = true
    collapsedToBall.value = false
    playback.openPanel()
  }
}

function onBallDown(ev: MouseEvent): void {
  if (ev.button !== 0) return
  const el = ev.currentTarget as HTMLElement
  const root = rootEl.value?.getBoundingClientRect()
  const r = el.getBoundingClientRect()
  ballDrag = {
    startX: ev.clientX,
    startY: ev.clientY,
    originX: r.left - (root?.left ?? 0),
    originY: r.top - (root?.top ?? 0),
    moved: false,
  }
  window.addEventListener('mousemove', onBallMove)
  window.addEventListener('mouseup', onBallUp)
  ev.preventDefault()
}
const panelEl = ref<HTMLElement | null>(null)

async function centerPanel(): Promise<void> {
  panelOffset.value = { x: 0, y: 0 }
  await nextTick()
  const root = rootEl.value
  const panel = panelEl.value
  if (!root || !panel) return
  const rr = root.getBoundingClientRect()
  const pr = panel.getBoundingClientRect()
  if (rr.width <= 0 || pr.width <= 0) return
  panelOffset.value = {
    x: rr.left + rr.width / 2 - (pr.left + pr.width / 2),
    y: rr.top + rr.height / 2 - (pr.top + pr.height / 2),
  }
}
/** 从悬浮球打开：平移面板，使「收起」文字中心落在悬浮球中心 */
async function placePanelCollapseAtBall(): Promise<void> {
  await nextTick()
  const root = rootEl.value?.getBoundingClientRect()
  const btn = collapseBtnEl.value?.getBoundingClientRect()
  const ball = ballPos.value
  if (!root || !btn || !ball || btn.width <= 0) {
    await centerPanel()
    return
  }
  const ballCx = root.left + ball.x + BALL_SIZE / 2
  const ballCy = root.top + ball.y + BALL_SIZE / 2
  panelOffset.value = {
    x: panelOffset.value.x + (ballCx - (btn.left + btn.width / 2)),
    y: panelOffset.value.y + (ballCy - (btn.top + btn.height / 2)),
  }
}
const dragging = ref(false)
let dragStartX = 0
let dragStartY = 0
let dragOriginX = 0
let dragOriginY = 0

/** 播放中节流刷曲线，避免每个 currentMs 都打历史接口拖慢倍速、清空曲线 */
let chartSyncing = false
let chartQueued = false

/** 进度条手柄时间提示：仅手柄悬停或拖动时显示 */
const scrubHover = ref(false)
const scrubDragging = ref(false)
/** 拖动中用本地百分比，悬停用手柄当前位置 */
const scrubDragPct = ref<number | null>(null)

const scrubTipVisible = computed(() => scrubDragging.value || scrubHover.value)
const scrubTipPct = computed(() => {
  if (scrubDragging.value && scrubDragPct.value != null) return scrubDragPct.value
  return playback.progress
})
const scrubTipMs = computed(() => {
  const span = Math.max(1, playback.endMs - playback.startMs)
  return playback.startMs + span * Math.min(1, Math.max(0, scrubTipPct.value))
})
const scrubTipStyle = computed(() => {
  const pct = Math.min(1, Math.max(0, scrubTipPct.value)) * 100
  // 两端改锚点，避免提示条被面板裁掉半截
  const transform = pct < 10 ? 'translateX(0)' : pct > 90 ? 'translateX(-100%)' : 'translateX(-50%)'
  return { left: `${pct}%`, transform }
})

/** 画面上的「回放」控件点击：展开面板；面板已展开时收起 */
function onPlaybackWidgetToggle() {
  if (playback.panelOpen) playback.closePanel()
  else {
    collapsedToBall.value = false
    playback.openPanel()
  }
}

function onDragMove(ev: MouseEvent) {
  if (!dragging.value) return
  panelOffset.value = {
    x: dragOriginX + (ev.clientX - dragStartX),
    y: dragOriginY + (ev.clientY - dragStartY),
  }
}

function onDragEnd() {
  if (!dragging.value) return
  dragging.value = false
  window.removeEventListener('mousemove', onDragMove)
  window.removeEventListener('mouseup', onDragEnd)
}

function onDragStart(ev: MouseEvent) {
  if (ev.button !== 0) return
  // 点到收起按钮时不拖
  const t = ev.target as HTMLElement | null
  if (t && t.closest('button')) return
  dragging.value = true
  dragStartX = ev.clientX
  dragStartY = ev.clientY
  dragOriginX = panelOffset.value.x
  dragOriginY = panelOffset.value.y
  window.addEventListener('mousemove', onDragMove)
  window.addEventListener('mouseup', onDragEnd)
  ev.preventDefault()
}

onMounted(() => {
  window.addEventListener(RUNTIME_PLAYBACK_TOGGLE_EVENT, onPlaybackWidgetToggle)
})

onUnmounted(() => {
  window.removeEventListener(RUNTIME_PLAYBACK_TOGGLE_EVENT, onPlaybackWidgetToggle)
  onDragEnd()
  onScrubPointerUp()
})

watch(
  () => playback.panelOpen,
  (open) => {
    if (open) {
      collapsedToBall.value = false
      const fromBall = openFromBall
      openFromBall = false
      if (fromBall) void placePanelCollapseAtBall()
      else void centerPanel()
    }
  },
)

watch(
  () => playback.active,
  (active, was) => {
    if (was && !active) collapsedToBall.value = false
  },
)

watch(
  () => [playback.startMs, playback.endMs, playback.panelOpen] as const,
  () => {
    if (!playback.panelOpen) return
    rangeDraft.value = [new Date(playback.startMs), new Date(playback.endMs)]
  },
  { immediate: true },
)

/** 用当前订阅集合（本页 + 后台实时曲线），切页后仍按同一回放时刻拉快照 */
function collectTagIds(): string[] {
  return [...tags.subscribed]
}

const panelStyle = computed(() => ({
  transform: `translate(${panelOffset.value.x}px, ${panelOffset.value.y}px)`,
}))

function scrubPctFromClientX(el: HTMLInputElement, clientX: number): number {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return 0
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
}

/** 只在拇指附近悬停才出提示（轨道其它位置不弹） */
function isNearScrubThumb(el: HTMLInputElement, clientX: number): boolean {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0) return false
  const thumbX = rect.left + playback.progress * rect.width
  return Math.abs(clientX - thumbX) <= 14
}

function onScrubPointerMove(ev: MouseEvent) {
  const el = ev.currentTarget as HTMLInputElement
  if (scrubDragging.value) {
    scrubDragPct.value = scrubPctFromClientX(el, ev.clientX)
    return
  }
  scrubHover.value = isNearScrubThumb(el, ev.clientX)
}

function onScrubPointerLeave() {
  if (!scrubDragging.value) scrubHover.value = false
}

function onScrubPointerUp() {
  scrubDragging.value = false
  scrubDragPct.value = null
  window.removeEventListener('mouseup', onScrubPointerUp)
}

function onScrubPointerDown(ev: MouseEvent) {
  if (ev.button !== 0) return
  const el = ev.currentTarget as HTMLInputElement
  if (el.disabled) return
  scrubDragging.value = true
  scrubHover.value = true
  scrubDragPct.value = scrubPctFromClientX(el, ev.clientX)
  window.addEventListener('mouseup', onScrubPointerUp)
}
function formatTime(ms: number): string {
  if (!ms) return '--'
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function onRangeChange(v: [Date, Date] | null) {
  // 只改草稿；点「查询」后才应用这段起止时间
  rangeDraft.value = v
}

async function waitHistoryTrendsLoaded(): Promise<void> {
  // 历史趋势的查询在微任务里合并发出，先等它开始
  await new Promise((r) => window.setTimeout(r, 50))
  const deadline = Date.now() + 180_000
  while (trendHistoryLoadingCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => window.setTimeout(r, 100))
  }
}

async function queryPlayback() {
  if (querying.value) return
  const d = draftRange()
  if (!d) {
    playback.error = '请选择有效的开始/结束时间'
    return
  }
  querying.value = true
  queriedRange.value = null
  try {
    playback.pause()
    playback.setRange(d.from, d.to)
    if (!playback.active) {
      const ok = await playback.enter(collectTagIds())
      if (!ok) return
    } else {
      playback.currentMs = d.from
      await playback.seek(d.from, collectTagIds())
    }
    await refreshCharts()
    await waitHistoryTrendsLoaded()
    // 订阅变量原始点并集时间轴 + 本地数值/报警缓存，供按原始点播放
    await playback.prepareRawTimeline(collectTagIds(), d.from, d.to)
    queriedRange.value = { from: d.from, to: d.to }
  } finally {
    querying.value = false
  }
}

async function stopPlayback() {
  if (!controlsReady.value) return
  await playback.exit()
  clearPlaybackCharts()
  queriedRange.value = null
  collapsedToBall.value = false
}

function togglePlay() {
  if (!controlsReady.value) return
  const ids = collectTagIds()
  if (playback.playing) {
    playback.pause()
    void refreshCharts()
  } else {
    playback.play(ids)
  }
}

async function onScrub(pct: number) {
  if (!controlsReady.value) return
  const clamped = Math.min(1, Math.max(0, pct))
  scrubDragPct.value = clamped
  scrubDragging.value = true
  scrubHover.value = true
  const span = Math.max(1, playback.endMs - playback.startMs)
  const at = playback.startMs + span * clamped
  const ids = collectTagIds()
  playback.pause()
  await playback.seek(at, ids)
  await refreshCharts()
}

function setSpeed(v: PlaybackSpeed) {
  if (!controlsReady.value) return
  playback.setSpeed(v)
}

async function refreshCharts() {
  if (!playback.active) return
  if (chartSyncing) {
    chartQueued = true
    return
  }
  chartSyncing = true
  try {
    do {
      chartQueued = false
      const page = project.activePage
      if (!page || page.type !== '2d') break
      await syncPlaybackCharts(page as Page2D, playback.currentMs)
    } while (chartQueued && playback.active)
  } finally {
    chartSyncing = false
  }
}

/**
 * 播放中：数值/颜色/报警在每个原始点瞬间更新；左侧折线走本地缓存，
 * 用 rAF 合并，且最快约 50ms 刷一次，避免密点时拖慢 1×/2× 节拍。
 * 历史趋势整段只查一次。暂停/拖进度条仍立即刷曲线。
 */
let playChartRaf: number | null = null
let playChartLastAt = 0
watch(
  () => [playback.active, playback.playing, playback.currentMs, project.activePageId] as const,
  async ([active, playing]) => {
    if (!active) {
      if (playChartRaf != null) {
        window.cancelAnimationFrame(playChartRaf)
        playChartRaf = null
      }
      return
    }
    if (playing) {
      if (playChartRaf != null) return
      playChartRaf = window.requestAnimationFrame(() => {
        playChartRaf = null
        if (!playback.active || !playback.playing) return
        const now = performance.now()
        if (now - playChartLastAt < 50) return
        playChartLastAt = now
        void refreshCharts()
      })
      return
    }
    playChartLastAt = 0
    await refreshCharts()
  },
)
</script>

<template>
  <div ref="rootEl" class="playback-root">
    <div
      v-if="playback.panelOpen"
      ref="panelEl"
      class="playback-panel"
      :style="panelStyle"
      @click.stop
    >
      <div class="playback-panel-head" @mousedown="onDragStart">
        <strong>历史回放</strong>
        <button ref="collapseBtnEl" type="button" class="link" @click="collapsePanel()">{{ playback.active ? '收起' : '关闭' }}</button>
      </div>

      <div class="row range-row">
        <el-date-picker
          v-model="rangeDraft"
          type="datetimerange"
          size="small"
          range-separator="至"
          start-placeholder="开始时间"
          end-placeholder="结束时间"
          format="YYYY-MM-DD HH:mm:ss"
          :clearable="false"
          @change="onRangeChange"
        />
        <el-button
          class="query-btn"
          type="primary"
          size="small"
          :loading="querying"
          :disabled="querying"
          title="查询：按起止时间准备回放数据，完成后才能拖进度条和播放"
          @click="queryPlayback"
        >
          查询
        </el-button>
      </div>

      <div class="row scrub">
        <div
          v-if="scrubTipVisible && playback.active"
          class="scrub-tip"
          :style="scrubTipStyle"
        >{{ formatTime(scrubTipMs) }}</div>
        <input
          class="scrubber"
          type="range"
          min="0"
          max="1000"
          :value="Math.round((scrubDragging && scrubDragPct != null ? scrubDragPct : playback.progress) * 1000)"
          :disabled="!controlsReady"
          @mousedown="onScrubPointerDown"
          @mousemove="onScrubPointerMove"
          @mouseleave="onScrubPointerLeave"
          @input="onScrub(Number(($event.target as HTMLInputElement).value) / 1000)"
        />
      </div>

      <div class="row actions">
        <template v-if="!playback.active">
          <el-button type="primary" size="small" :loading="playback.loading || querying" disabled title="请先点起止时间右边的「查询」">
            进入回放
          </el-button>
        </template>
        <template v-else>
          <el-button size="small" :disabled="!controlsReady" @click="togglePlay">{{ playback.playing ? '暂停' : '播放' }}</el-button>
          <el-button size="small" :disabled="!controlsReady" :type="playback.speed === 1 ? 'primary' : 'default'" @click="setSpeed(1)">
            1×
          </el-button>
          <el-button size="small" :disabled="!controlsReady" :type="playback.speed === 2 ? 'primary' : 'default'" @click="setSpeed(2)">
            2×
          </el-button>
          <el-button size="small" type="danger" plain :disabled="!controlsReady" @click="stopPlayback">退出回放</el-button>
        </template>
      </div>

      <div v-if="playback.error" class="err">{{ playback.error }}</div>
    </div>
    <div
      v-if="collapsedToBall && playback.active && !playback.panelOpen"
      class="playback-ball"
      :style="ballStyle"
      title="打开历史回放"
      @mousedown="onBallDown"
    >回放中</div>
    <div v-if="playback.active" class="playback-frame" aria-hidden="true"></div>
  </div>
</template>

<style scoped>
.playback-root {
  position: absolute;
  inset: 0;
  pointer-events: none;
  z-index: 99980;
}
.playback-panel {
  pointer-events: auto;
}
.playback-panel {
  position: absolute;
  left: 12px;
  bottom: 12px;
  width: min(520px, calc(100vw - 24px));
  padding: 10px 12px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 8px;
  background: rgba(15, 23, 42, 0.92);
  color: #e2e8f0;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.range-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.range-row .query-btn {
  flex: none;
}
/* 回放边框：四边各一条从画面边缘向内逐渐变淡的渐变带，按悬浮球同样的 2.4s 周期明暗变化 */
.playback-frame {
  position: absolute;
  inset: 0;
  pointer-events: none;
  box-sizing: border-box;
  z-index: 99979;
  background:
    linear-gradient(to bottom, rgba(56, 189, 248, 0.95), rgba(56, 189, 248, 0)) top / 100% 36px no-repeat,
    linear-gradient(to top, rgba(56, 189, 248, 0.95), rgba(56, 189, 248, 0)) bottom / 100% 36px no-repeat,
    linear-gradient(to right, rgba(56, 189, 248, 0.95), rgba(56, 189, 248, 0)) left / 36px 100% no-repeat,
    linear-gradient(to left, rgba(56, 189, 248, 0.95), rgba(56, 189, 248, 0)) right / 36px 100% no-repeat;
  animation: playback-ball-blink 2.4s ease-in-out infinite;
}
.playback-ball {
  animation: playback-ball-blink 2.4s ease-in-out infinite;
  pointer-events: auto;
  position: absolute;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(37, 99, 235, 0.92);
  border: 1px solid rgba(147, 197, 253, 0.8);
  color: #eff6ff;
  font-size: 13px;
  cursor: grab;
  user-select: none;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
  z-index: 99981;
}
@keyframes playback-ball-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.playback-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: move;
  user-select: none;
}
.playback-panel-head .link {
  border: none;
  background: transparent;
  color: #93c5fd;
  cursor: pointer;
  font-size: 12px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.row.actions {
  flex-wrap: wrap;
}
.scrub {
  position: relative;
  width: 100%;
  padding-top: 26px;
  overflow: visible;
}
.scrubber {
  width: 100%;
}
.scrub-tip {
  position: absolute;
  top: 0;
  transform: translateX(-50%);
  padding: 3px 8px;
  border-radius: 4px;
  background: #1e293b;
  border: 1px solid #38bdf8;
  color: #f8fafc;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
  z-index: 5;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.45);
}
.hint {
  color: #94a3b8;
}
.err {
  color: #fca5a5;
}
</style>
