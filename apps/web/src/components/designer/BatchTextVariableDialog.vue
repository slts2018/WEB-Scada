<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ANIMATION_LINK_TREE,
  BUILTIN_WIDGETS,
  animationLinkTypeLabel,
  type AnimationLink,
  type AnimationLinkType,
  type Widget2D,
} from '@web-scada/core'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { formatTagOptionLabel } from '@/shared/runtime/tagLabel'
import { createAnimationLink } from '@/shared/runtime/bindingEngine'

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
  type: AnimationLinkType
  originalTagId: string
  tagId: string
  /** 对话框里标记删除，点「应用」才真正删 */
  removed: boolean
  /** 打开对话框时是否已激活；只有已激活的连接才列出来 */
  enabled: boolean
}

/** 对话框里新增的连接草稿，点「应用」时按动画连接对话框同一套默认参数创建 */
interface NewLinkDraft {
  key: number
  type: AnimationLinkType
  tagId: string
  /** 该类型已有一条未激活的连接时，记它的下标：应用时改这一条，不再新增一条 */
  existingIndex?: number
}

interface RowDraft {
  id: string
  name: string
  typeLabel: string
  hasText: boolean
  originalText: string
  text: string
  links: LinkDraft[]
  added: NewLinkDraft[]
  /** 「增加」正在选择类型和变量 */
  adding: boolean
  addType: AnimationLinkType | ''
  addTagId: string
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
      added: [],
      adding: false,
      addType: '',
      addTagId: '',
      links: (widget.animationLinks ?? []).map((link, index) => ({
        index,
        id: link.id,
        typeLabel: animationLinkTypeLabel(link.type, '2d'),
        type: link.type,
        removed: false,
        enabled: link.enabled === true,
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
  if (row.added.length) return true
  return row.links.some((l) => (l.removed && l.enabled) || l.tagId !== l.originalTagId)
}

let newKey = 0

/**
 * 不能再增加的类型：已激活且未删的连接 + 本次新增。
 * 未激活的已有连接不列出，但同一种类型只能有一条，增加该类型时改为激活那一条。
 */
function usedTypes(row: RowDraft): Set<AnimationLinkType> {
  const set = new Set<AnimationLinkType>()
  for (const l of row.links) if (!l.removed && l.enabled) set.add(l.type)
  for (const l of row.added) set.add(l.type)
  return set
}

/** 可增加的类型：2D 动画连接类型里，这个组件还没有已激活连接的 */
function availableTypes(row: RowDraft) {
  const used = usedTypes(row)
  const out: Array<{ value: AnimationLinkType; label: string }> = []
  for (const group of ANIMATION_LINK_TREE) {
    for (const item of group.items) {
      if (!used.has(item.type)) out.push({ value: item.type, label: `${group.group} / ${item.label}` })
    }
  }
  return out
}

function startAdd(row: RowDraft) {
  const types = availableTypes(row)
  if (!types.length) return
  row.adding = true
  row.addType = types[0]!.value
  // 没绑定过的变量显示空，不默认填变量表第一个变量
  row.addTagId = ''
}

function cancelAdd(row: RowDraft) {
  row.adding = false
  row.addType = ''
  row.addTagId = ''
}

function confirmAdd(row: RowDraft) {
  if (!row.addType) return
  if (usedTypes(row).has(row.addType)) return
  const existing = row.links.find((l) => l.type === row.addType && !l.enabled)
  row.added.push({
    key: ++newKey,
    type: row.addType,
    tagId: row.addTagId || '',
    ...(existing ? { existingIndex: existing.index } : {}),
  })
  cancelAdd(row)
}

function removeAdded(row: RowDraft, key: number) {
  row.added = row.added.filter((l) => l.key !== key)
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
    const next: AnimationLink[] = []
    current.forEach((link, index) => {
      const draft = row.links.find((l) => l.index === index && (!l.id || !link.id || l.id === link.id))
      const addedHere = row.added.find((a) => a.existingIndex === index)
      if (addedHere) {
        // 未激活的已有连接：选了变量就绑定并激活；没选变量则保持原样，不算激活
        if (!addedHere.tagId) {
          next.push(link)
          return
        }
        linksChanged = true
        next.push({ ...link, tagId: addedHere.tagId, enabled: true } as AnimationLink)
        return
      }
      if (draft?.removed) {
        // 只删这一行这个组件的这一条
        linksChanged = true
        return
      }
      if (!draft || draft.tagId === draft.originalTagId) {
        next.push(link)
        return
      }
      // 只改用户动过的连接，且连接当前绑定仍是打开对话框时的值
      if ((link.tagId ?? '') !== draft.originalTagId) {
        next.push(link)
        return
      }
      linksChanged = true
      // 激活必须绑定变量：清掉变量时同时取消激活
      next.push(
        (draft.tagId ? { ...link, tagId: draft.tagId } : { ...link, tagId: '', enabled: false }) as AnimationLink,
      )
    })
    for (const add of row.added) {
      if (add.existingIndex !== undefined) continue
      // 同一组件同一种动画连接只能有一条
      if (next.some((l) => l.type === add.type)) continue
      const created = createAnimationLink(add.type, add.tagId || '')
      // 选了变量的新增连接写成已激活；没绑定变量的不算激活
      created.enabled = Boolean(add.tagId)
      next.push(created)
      linksChanged = true
    }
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
    width="820px"
    align-center
    append-to-body
    destroy-on-close
    :close-on-click-modal="false"
  >
    <div class="batch-tv-tip">
      每行对应一个选中的组件，只修改该组件自己的文本和动画连接：可改已有连接绑定的变量，也可给该组件增加或删除连接。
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
          <div
            v-if="!row.links.some((l) => !l.removed && l.enabled) && !row.added.length"
            class="batch-tv-unbound"
          >
            未绑定
          </div>
          <template v-for="link in row.links" :key="link.index">
            <div
              v-if="!link.removed && link.enabled"
              class="batch-tv-link"
              :data-link-index="link.index"
              :data-link-type="link.type"
            >
              <span class="batch-tv-link-type">{{ link.typeLabel }}</span>
              <el-select
                v-model="link.tagId"
                size="small"
                filterable
                clearable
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
              <el-button
                size="small"
                type="danger"
                plain
                class="batch-tv-del"
                @click="link.removed = true"
              >
                删除
              </el-button>
            </div>
          </template>
          <div
            v-for="add in row.added"
            :key="'new-' + add.key"
            class="batch-tv-link batch-tv-link-new"
            :data-new-link-type="add.type"
          >
            <span class="batch-tv-link-type">
              {{ animationLinkTypeLabel(add.type, '2d') }}
              <span class="batch-tv-new-tag">新增</span>
            </span>
            <el-select
              v-model="add.tagId"
              size="small"
              filterable
              class="batch-tv-link-select"
              placeholder="选择变量"
            >
              <el-option
                v-for="opt in optionsFor(add.tagId)"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-button
              size="small"
              type="danger"
              plain
              class="batch-tv-del"
              @click="removeAdded(row, add.key)"
            >
              删除
            </el-button>
          </div>
          <div v-if="row.adding" class="batch-tv-link batch-tv-add-form">
            <el-select
              v-model="row.addType"
              size="small"
              class="batch-tv-add-type"
              placeholder="动画类型"
            >
              <el-option
                v-for="opt in availableTypes(row)"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-select
              v-model="row.addTagId"
              size="small"
              filterable
              class="batch-tv-link-select"
              placeholder="绑定变量"
            >
              <el-option
                v-for="opt in optionsFor(row.addTagId)"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <span class="batch-tv-add-actions">
              <el-button
                size="small"
                type="primary"
                class="batch-tv-add-ok"
                :disabled="!row.addType"
                @click="confirmAdd(row)"
              >
                确定
              </el-button>
              <el-button size="small" class="batch-tv-add-cancel" @click="cancelAdd(row)">取消</el-button>
            </span>
          </div>
          <div v-else class="batch-tv-add-row">
            <el-button
              size="small"
              class="batch-tv-add"
              :disabled="!availableTypes(row).length"
              @click="startAdd(row)"
            >
              增加
            </el-button>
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
  grid-template-columns: 96px minmax(0, 1fr) auto;
  gap: 8px;
  align-items: center;
}

.batch-tv-add-form {
  grid-template-columns: 150px minmax(0, 1fr) auto;
}

.batch-tv-add-actions {
  display: inline-flex;
  gap: 4px;
}

.batch-tv-add-actions .el-button + .el-button {
  margin-left: 0;
}

.batch-tv-new-tag {
  margin-left: 4px;
  font-size: 11px;
  color: var(--el-color-success);
}

.batch-tv-add-row {
  display: flex;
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
