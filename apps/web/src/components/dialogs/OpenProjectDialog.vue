<script setup lang="ts">
import { computed } from 'vue'
import type { ProjectIndexItem } from '@/shared/storage/projectStorage'

export type OpenProjectPhase = 'document' | 'publish' | 'list'

const props = defineProps<{
  modelValue: boolean
  projects: ProjectIndexItem[]
  loading?: boolean
  loadingId?: string
  loadingName?: string
  phase?: OpenProjectPhase
  elapsed?: number
}>()

const emit = defineEmits<{
  'update:modelValue': [boolean]
  open: [id: string]
  remove: [id: string]
}>()

const steps: { phase: OpenProjectPhase; label: string }[] = [
  { phase: 'document', label: '读取工程' },
  { phase: 'publish', label: '读取发布包' },
  { phase: 'list', label: '刷新工程列表' },
]

function stepIndex(phase: OpenProjectPhase | undefined) {
  const idx = steps.findIndex((s) => s.phase === phase)
  return idx < 0 ? 0 : idx
}

function stepMark(index: number) {
  const current = stepIndex(props.phase)
  if (index < current) return '完成'
  if (props.loading && index === current) return '进行中'
  return '等待'
}

const clock = computed(() => {
  const sec = Math.max(0, props.elapsed ?? 0)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
})

const detail = computed(() => {
  const name = props.loadingName?.trim()
  const who = name ? `「${name}」` : ''
  if (props.phase === 'publish') return `正在读取发布包${who}… 已用时 ${clock.value}`
  if (props.phase === 'list') return `正在刷新工程列表… 已用时 ${clock.value}`
  return `正在读取工程${who}… 已用时 ${clock.value}`
})

function close() {
  if (props.loading) return
  emit('update:modelValue', false)
}

function onVisible(next: boolean) {
  if (props.loading && !next) return
  emit('update:modelValue', next)
}

function beforeClose(done: () => void) {
  if (props.loading) return
  done()
}

function onOpen(id: string) {
  if (props.loading) return
  emit('open', id)
}

function onRemove(id: string) {
  if (props.loading) return
  emit('remove', id)
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    title="打开工程"
    width="560px"
    align-center
    :close-on-click-modal="false"
    :close-on-press-escape="!loading"
    :show-close="!loading"
    :before-close="beforeClose"
    @update:model-value="onVisible"
  >
    <div v-if="loading" class="open-progress" role="status" aria-live="polite">
      <p class="open-progress-lead">正在打开工程。加载完成前不能再选其他工程。</p>
      <ol class="open-progress-steps">
        <li
          v-for="(step, index) in steps"
          :key="step.phase"
          :class="{
            on: stepIndex(phase) === index,
            ok: stepIndex(phase) > index,
          }"
        >
          <span>{{ step.label }}</span>
          <span>{{ stepMark(index) }}</span>
        </li>
      </ol>
      <el-progress :percentage="0" :indeterminate="true" :show-text="false" :stroke-width="8" />
      <p class="open-progress-detail">{{ detail }}</p>
    </div>
    <el-empty v-if="!projects.length" description="还没有已保存工程" />
    <ul v-else class="list" :class="{ locked: loading }">
      <li v-for="item in projects" :key="item.id" :class="{ current: loading && item.id === loadingId }">
        <button
          type="button"
          class="meta"
          :disabled="loading"
          @click="onOpen(item.id)"
        >
          <strong>{{ item.name }}</strong>
          <span>v{{ item.version }} · {{ new Date(item.updatedAt).toLocaleString() }}</span>
        </button>
        <el-button size="small" text type="danger" :disabled="loading" @click="onRemove(item.id)">
          删除
        </el-button>
      </li>
    </ul>
    <template #footer>
      <el-button :disabled="loading" @click="close">关闭</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.list {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 360px;
  overflow: auto;
}

.list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 0;
  border-bottom: 1px solid var(--scada-border);
}

.list.locked {
  opacity: 0.62;
}

.list li.current strong {
  color: var(--scada-accent);
}

.meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
  flex: 1;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  padding: 0;
}

.meta:disabled {
  cursor: default;
}

.meta:hover:not(:disabled) strong {
  color: var(--scada-accent);
}

.meta span {
  font-size: 12px;
  color: var(--scada-muted);
}

.open-progress {
  margin: 0 0 12px;
  padding: 0 0 12px;
  border-bottom: 1px solid var(--scada-border);
}

.open-progress-lead,
.open-progress-detail {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
  color: var(--scada-muted);
}

.open-progress-steps {
  margin: 10px 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.open-progress-steps li {
  display: flex;
  justify-content: space-between;
  font-size: 13px;
  color: var(--scada-muted);
}

.open-progress-steps li.on {
  color: var(--scada-text);
}

.open-progress-steps li.ok {
  color: #86efac;
}

.open-progress-detail {
  margin-top: 8px;
}
</style>
