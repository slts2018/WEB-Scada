<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  BUILTIN_WIDGETS,
  animationLinkTypeLabel,
  type AnimationLink,
  type Widget2D,
} from '@web-scada/core'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { formatTagOptionLabel } from '@/shared/runtime/tagLabel'

const props = defineProps<{ modelValue: boolean }>()
const emit = defineEmits<{ (e: 'update:modelValue', value: boolean): void }>()

const project = useProjectStore()
const tags = useTagStore()

/** 类型本身就带文本内容的图元（默认 props.text） */
const TEXT_WIDGET_TYPES = new Set(['text', 'button', 'playback', 'log'])

interface LinkDraft {
  /** 在组件 animationLinks 里的下标 */
  index: number
  id: string
  typeLabel: string
  originalTagId: string
  tagId: string
}

interface RowDraft {
  id: string
  name: string
  typeLabel: string
  hasText: boolean
  originalText: string
  text: string
  links: LinkDraft[]
}

const rows = ref<RowDraft[]>([])

const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
})

function typeLabelOf(type: string): string {
  return BUILTIN_WIDGETS.find((item) => item.type === type)?.label ?? type
}

/** 只有组件本身带 props.text，或该类型本来就有文本内容的，才可编辑文本 */
function widgetHasText(widget: Widget2D): boolean {
  return widget.props?.text !== undefined || TEXT_WIDGET_TYPES.has(widget.type)
}

function buildRows(): RowDraft[] {
  const ids = project.selectedWidgetIds
  const all = project.getActiveWidgets()
  const out: RowDraft[] = []
  for (const id of ids) {
    const widget = all.find((w) => w.id === id)
    if (!widget) continue
    const hasText = widgetHasText(widget)
    const text = hasText ? String(widget.props?.text ?? '') : ''
    out.push({
      id: widget.id,
      name: widget.name || typeLabelOf(widget.type),
      typeLabel: typeLabelOf(widget.type),
      hasText,
      originalText: text,
      text,
      links: (widget.animationLinks ?? []).map((link, index) => ({
        index,
        id: link.id,
        typeLabel: animationLinkTypeLabel(link.type, '2d'),
        originalTagId: link.tagId ?? '',
        tagId: link.tagId ?? '',
      })),
    })
  }
  return out
}

watch(
  () => props.modelValue,
  (open) => {
    if (open) rows.value = buildRows()
  },
)

const tagOptions = computed(() =>
  tags.metas.map((meta) => ({ value: meta.tagId, label: formatTagOptionLabel(meta) })),
)

/** 已绑定但变量表里找不到的变量，也要能显示出来 */
function optionsFor(tagId: string) {
  if (tagId && !tags.metas.some((m) => m.tagId === tagId)) {
    return [{ value: tagId, label: tagId }, ...tagOptions.value]
  }
  return tagOptions.value
}

function rowChanged(row: RowDraft): boolean {
  if (row.hasText && row.text !== row.originalText) return true
  return row.links.some((l) => l.tagId !== l.originalTagId)
}

const changedCount = computed(() => rows.value.filter(rowChanged).length)

function apply() {
  const all = project.getActiveWidgets()
  const patches: Array<{ id: string; patch: Partial<Widget2D> }> = []
  for (const row of rows.value) {
    const widget = all.find((w) => w.id === row.id)
    if (!widget) continue
    const patch: Partial<Widget2D> = {}
    if (row.hasText && row.text !== row.originalText) {
      patch.props = { ...widget.props, text: row.text }
    }
    const current = widget.animationLinks ?? []
    let linksChanged = false
    const next: AnimationLink[] = current.map((link, index) => {
      const draft = row.links.find((l) => l.index === index && (!l.id || !link.id || l.id === link.id))
      if (!draft || draft.tagId === draft.originalTagId) return link
      // 只改用户动过的连接，且连接当前绑定仍是打开对话框时的值
      if ((link.tagId ?? '') !== draft.originalTagId) return link
      linksChanged = true
      return { ...link, tagId: draft.tagId } as AnimationLink
    })
    if (linksChanged) patch.animationLinks = next
    if (patch.props || patch.animationLinks) patches.push({ id: widget.id, patch })
  }
  // 整批只记一次历史，一次撤销即可全部恢复
  patches.forEach((item, i) => {
    project.updateWidget(item.id, item.patch, { recordHistory: i === 0 })
  })
  visible.value = false
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="批量修改文本和变量"
    width="760px"
    align-center
    append-to-body
    destroy-on-close
    :close-on-click-modal="false"
  >
    <div class="batch-tv-tip">
      每行对应一个选中的组件，只修改该组件自己的文本和已有动画连接绑定的变量。
    </div>
    <div class="batch-tv-head">
      <span>组件</span>
      <span>文本</span>
      <span>动画连接 / 绑定变量</span>
    </div>
    <div class="batch-tv-list">
      <div v-for="row in rows" :key="row.id" class="batch-tv-row" :data-widget-id="row.id">
        <div class="batch-tv-name">
          <span class="batch-tv-title" :title="row.name">{{ row.name }}</span>
          <span class="batch-tv-type">{{ row.typeLabel }}</span>
        </div>
        <div class="batch-tv-text">
          <el-input
            v-if="row.hasText"
            v-model="row.text"
            size="small"
            class="batch-tv-text-input"
          />
          <el-input
            v-else
            size="small"
            model-value="无文本"
            disabled
            class="batch-tv-text-input batch-tv-no-text"
          />
        </div>
        <div class="batch-tv-links">
          <div v-if="!row.links.length" class="batch-tv-unbound">未绑定</div>
          <div
            v-for="link in row.links"
            :key="link.index"
            class="batch-tv-link"
            :data-link-index="link.index"
          >
            <span class="batch-tv-link-type">{{ link.typeLabel }}</span>
            <el-select
              v-model="link.tagId"
              size="small"
              filterable
              class="batch-tv-link-select"
              placeholder="选择变量"
            >
              <el-option
                v-for="opt in optionsFor(link.tagId)"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
          </div>
        </div>
      </div>
    </div>
    <template #footer>
      <span class="batch-tv-count">已修改 {{ changedCount }} 个组件</span>
      <el-button size="small" @click="visible = false">取消</el-button>
      <el-button size="small" type="primary" :disabled="changedCount === 0" @click="apply">
        应用
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.batch-tv-tip {
  font-size: 12px;
  color: var(--scada-muted);
  margin-bottom: 8px;
}

.batch-tv-head,
.batch-tv-row {
  display: grid;
  grid-template-columns: 150px 200px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.batch-tv-head {
  font-size: 12px;
  color: var(--scada-muted);
  padding: 0 4px 6px;
  border-bottom: 1px solid var(--el-border-color);
}

.batch-tv-list {
  max-height: 56vh;
  overflow: auto;
}

.batch-tv-row {
  padding: 8px 4px;
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.batch-tv-name {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding-top: 4px;
}

.batch-tv-title {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.batch-tv-type {
  font-size: 12px;
  color: var(--scada-muted);
}

.batch-tv-links {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.batch-tv-link {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: 8px;
  align-items: center;
}

.batch-tv-link-type {
  font-size: 12px;
}

.batch-tv-unbound {
  font-size: 12px;
  color: var(--scada-muted);
  padding-top: 5px;
}

.batch-tv-count {
  float: left;
  font-size: 12px;
  color: var(--scada-muted);
  line-height: 24px;
}
</style>
