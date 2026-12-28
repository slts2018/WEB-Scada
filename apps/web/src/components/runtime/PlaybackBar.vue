<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { usePlaybackStore, type PlaybackSpeed } from '@/stores/playback'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { syncPlaybackCharts, clearPlaybackCharts } from '@/shared/runtime/playbackCharts'
import type { Page2D } from '@web-scada/core'

const playback = usePlaybackStore()
const project = useProjectStore()
const tags = useTagStore()

const rangeDraft = ref<[Date, Date] | null>(null)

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

const currentLabel = computed(() => formatTime(playback.currentMs))
const rangeLabel = computed(
  () => `${formatTime(playback.startMs)} ~ ${formatTime(playback.endMs)}`,
)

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
  if (playback.playing) playback.pause()
  else playback.play(ids)
}

async function onScrub(pct: number) {
  const span = Math.max(1, playback.endMs - playback.startMs)
  const at = playback.startMs + span * Math.min(1, Math.max(0, pct))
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
  const page = project.activePage
  if (!page || page.type !== '2d') return
  await syncPlaybackCharts(page as Page2D, playback.currentMs)
}

watch(
  () => [playback.active, playback.currentMs, project.activePageId] as const,
  async ([active]) => {
    if (!active) return
    await refreshCharts()
  },
)

watch(
  () => playback.playing,
  async (on) => {
    if (!on && playback.active) await refreshCharts()
  },
)
</script>

<template>
  <div class="playback-root">
    <button
      v-if="!playback.panelOpen"
      type="button"
      class="playback-entry"
      title="历史回放"
      @click="playback.openPanel()"
    >
      回放
    </button>

    <div v-if="playback.panelOpen" class="playback-panel" @click.stop>
      <div class="playback-panel-head">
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
        <input
          class="scrubber"
          type="range"
          min="0"
          max="1000"
          :value="Math.round(playback.progress * 1000)"
          :disabled="!playback.active"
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

      <div class="hint">{{ rangeLabel }}</div>
      <div v-if="playback.error" class="err">{{ playback.error }}</div>
    </div>

    <div v-if="playback.active" class="playback-banner" role="status">
      回放中 · {{ currentLabel }}
      <span v-if="playback.playing"> · {{ playback.speed }}×</span>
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
.playback-entry,
.playback-panel,
.playback-banner {
  pointer-events: auto;
}
.playback-entry {
  position: absolute;
  left: 12px;
  bottom: 12px;
  padding: 4px 10px;
  border: 1px solid rgba(148, 163, 184, 0.35);
  border-radius: 6px;
  background: rgba(15, 23, 42, 0.72);
  color: #cbd5e1;
  font-size: 12px;
  cursor: pointer;
}
.playback-entry:hover {
  color: #f8fafc;
  border-color: rgba(61, 139, 253, 0.7);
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
  width: 100%;
}
.scrubber {
  width: 100%;
}
.hint {
  color: #94a3b8;
}
.err {
  color: #fca5a5;
}
.playback-banner {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  z-index: 99998;
  padding: 8px 16px;
  background: #1e3a8a;
  color: #dbeafe;
  font-size: 14px;
  font-weight: 600;
  text-align: center;
  letter-spacing: 0.02em;
}
</style>
