<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { usePlaybackStore, type PlaybackSpeed } from '@/stores/playback'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { syncPlaybackCharts, clearPlaybackCharts } from '@/shared/runtime/playbackCharts'
import type { Page2D } from '@web-scada/core'
import { RUNTIME_PLAYBACK_TOGGLE_EVENT } from '@/shared/runtime/runtimeActionWidgets'

const playback = usePlaybackStore()
const project = useProjectStore()
const tags = useTagStore()

const rangeDraft = ref<[Date, Date] | null>(null)

/** 面板拖动：相对左下角默认位置的偏移 */
const panelOffset = ref({ x: 0, y: 0 })
const dragging = ref(false)
let dragStartX = 0
let dragStartY = 0
let dragOriginX = 0
let dragOriginY = 0

/** 播放中节流刷曲线，避免每个 currentMs 都打历史接口拖慢倍速、清空曲线 */
let chartTimer: number | null = null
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
  else playback.openPanel()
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
  if (chartTimer != null) {
    window.clearTimeout(chartTimer)
    chartTimer = null
  }
})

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

const rangeLabel = computed(
  () => `${formatTime(playback.startMs)} ~ ${formatTime(playback.endMs)}`,
)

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
  rangeDraft.value = v
  if (!v || v.length !== 2) return
  playback.setRange(v[0].getTime(), v[1].getTime())
}

async function startPlayback() {
  if (rangeDraft.value && rangeDraft.value.length === 2) {
    playback.setRange(rangeDraft.value[0].getTime(), rangeDraft.value[1].getTime())
  }
  const ids = collectTagIds()
  const ok = await playback.enter(ids)
  if (ok) await refreshCharts()
}

async function stopPlayback() {
  await playback.exit()
  clearPlaybackCharts()
}

function togglePlay() {
  const ids = collectTagIds()
  if (playback.playing) {
    playback.pause()
    void refreshCharts()
  } else {
    playback.play(ids)
  }
}

async function onScrub(pct: number) {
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

/** 播放中低频刷左侧实时折线；历史趋势本身只查一次，这里调用也是幂等 */
function schedulePlayChartRefresh() {
  if (chartTimer != null) return
  chartTimer = window.setTimeout(() => {
    chartTimer = null
    if (!playback.active || !playback.playing) return
    void refreshCharts()
    schedulePlayChartRefresh()
  }, 1000)
}

watch(
  () => [playback.active, project.activePageId] as const,
  async ([active]) => {
    if (!active) return
    await refreshCharts()
  },
)

watch(
  () => playback.playing,
  (on) => {
    if (on && playback.active) {
      schedulePlayChartRefresh()
    } else if (chartTimer != null) {
      window.clearTimeout(chartTimer)
      chartTimer = null
    }
  },
)
</script>

<template>
  <div class="playback-root">
    <div
      v-if="playback.panelOpen"
      class="playback-panel"
      :style="panelStyle"
      @click.stop
    >
      <div class="playback-panel-head" @mousedown="onDragStart">
        <strong>历史回放</strong>
        <button type="button" class="link" @click="playback.closePanel()">收起</button>
      </div>

      <div class="row">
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
          :disabled="!playback.active"
          @mousedown="onScrubPointerDown"
          @mousemove="onScrubPointerMove"
          @mouseleave="onScrubPointerLeave"
          @input="onScrub(Number(($event.target as HTMLInputElement).value) / 1000)"
        />
      </div>

      <div class="row actions">
        <template v-if="!playback.active">
          <el-button type="primary" size="small" :loading="playback.loading" @click="startPlayback">
            进入回放
          </el-button>
        </template>
        <template v-else>
          <el-button size="small" @click="togglePlay">{{ playback.playing ? '暂停' : '播放' }}</el-button>
          <el-button size="small" :type="playback.speed === 1 ? 'primary' : 'default'" @click="setSpeed(1)">
            1×
          </el-button>
          <el-button size="small" :type="playback.speed === 2 ? 'primary' : 'default'" @click="setSpeed(2)">
            2×
          </el-button>
          <el-button size="small" type="danger" plain @click="stopPlayback">退出回放</el-button>
        </template>
      </div>

      <div class="hint">{{ rangeLabel }} · {{ formatTime(playback.currentMs) }}</div>
      <div v-if="playback.error" class="err">{{ playback.error }}</div>
    </div>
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
