<script setup lang="ts">
/**
 * 「持续旋转」配置对话框（设计端）。
 * 整模自转 / 零件自转；零件模式左侧预览点选（与液位相同交互）。
 * 点「确定」才写入；取消放弃草稿。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { AnimationLinkSpin } from '@web-scada/core'
import { scadaConfirm } from '@/shared/ui/scadaMessageBox'
import HelpTip from '@/components/designer/HelpTip.vue'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { formatTagOptionLabel } from '@/shared/runtime/tagLabel'
import {
  createLiquidPartPickerPreview,
  type LiquidPartPickerPreview,
} from '@/shared/three/createLiquidPartPickerPreview'

const project = useProjectStore()
const tags = useTagStore()

const obj = computed(() => project.selectedObject3d)
const spinLink = computed(
  () =>
    (obj.value?.animationLinks ?? []).find((l) => l.type === 'spin') as
      | AnimationLinkSpin
      | undefined,
)

const visible = computed({
  get: () => project.spinConfigOpen,
  set: (v: boolean) => {
    if (v) project.openSpinConfig()
    else project.closeSpinConfig()
  },
})

type SpinGroupDraft = {
  key: string
  tagId: string
  /** 只有第 1 组可以是整模自转；附加组固定为零件 */
  scope: 'object' | 'parts'
  inMin: number
  inMax: number
  speed: number
  axis: 'x' | 'y' | 'z'
  partNames: string[]
  signedDirection: boolean
}

let groupSeq = 0
function newGroup(scope: 'object' | 'parts' = 'parts'): SpinGroupDraft {
  groupSeq += 1
  return {
    key: 'g' + groupSeq,
    tagId: '',
    scope,
    inMin: 0,
    inMax: 100,
    speed: 45,
    axis: 'y',
    partNames: [],
    signedDirection: false,
  }
}

const groups = ref<SpinGroupDraft[]>([newGroup('object')])
const activeIndex = ref(0)
const active = computed(() => groups.value[activeIndex.value] ?? groups.value[0])

const tagId = computed({
  get: () => active.value.tagId,
  set: (v: string) => {
    active.value.tagId = v
  },
})
const scope = computed({
  get: () => active.value.scope,
  set: (v: 'object' | 'parts') => {
    if (activeIndex.value !== 0) return
    active.value.scope = v
  },
})
const inMin = computed({
  get: () => active.value.inMin,
  set: (v: number) => {
    active.value.inMin = v
  },
})
const inMax = computed({
  get: () => active.value.inMax,
  set: (v: number) => {
    active.value.inMax = v
  },
})
const speed = computed({
  get: () => active.value.speed,
  set: (v: number) => {
    active.value.speed = v
  },
})
const axis = computed({
  get: () => active.value.axis,
  set: (v: 'x' | 'y' | 'z') => {
    active.value.axis = v
  },
})
const signedDirection = computed({
  get: () => active.value.signedDirection,
  set: (v: boolean) => {
    active.value.signedDirection = v
  },
})
const partNames = computed({
  get: () => active.value.partNames,
  set: (v: string[]) => {
    active.value.partNames = v
  },
})

const paramsEnabled = computed(() => Boolean(tagId.value))
const hasModel = computed(() => Boolean(obj.value?.modelResourceId))
const anyPartsGroup = computed(() => groups.value.some((g) => g.scope === 'parts'))
const showPartPicker = computed(() => anyPartsGroup.value && hasModel.value)

const pickerEl = ref<HTMLElement | null>(null)
let picker: LiquidPartPickerPreview | null = null
let applyingParts = false

function axisOf(v: unknown): 'x' | 'y' | 'z' {
  return v === 'x' || v === 'z' ? v : 'y'
}

function loadDraft() {
  const l = spinLink.value
  activeIndex.value = 0
  if (!l) {
    groups.value = [newGroup('object')]
    return
  }
  const first = newGroup(l.scope === 'parts' ? 'parts' : 'object')
  first.tagId = l.tagId || ''
  first.inMin = Number(l.inMin) || 0
  first.inMax = Number(l.inMax) || 100
  first.speed = Number(l.speed) || 45
  first.axis = axisOf(l.axis)
  first.partNames = Array.isArray(l.partNames) ? [...l.partNames] : []
  first.signedDirection = Number(l.outMin) < 0
  const list: SpinGroupDraft[] = [first]
  // 旧工程只有单组（没有 groups），照常作为第 1 组打开
  for (const g of Array.isArray(l.groups) ? l.groups : []) {
    if (!g) continue
    const d = newGroup('parts')
    d.tagId = g.tagId || ''
    d.inMin = Number(g.inMin) || 0
    d.inMax = Number(g.inMax) || 100
    d.speed = Number(g.speed) || 45
    d.axis = axisOf(g.axis)
    d.partNames = Array.isArray(g.partNames) ? [...g.partNames] : []
    d.signedDirection = Number(g.outMin) < 0
    list.push(d)
  }
  groups.value = list
}

function addGroup() {
  const d = newGroup('parts')
  groups.value.push(d)
  activeIndex.value = groups.value.length - 1
}

function removeGroup(i: number) {
  if (i <= 0 || i >= groups.value.length) return
  groups.value.splice(i, 1)
  if (activeIndex.value >= groups.value.length) activeIndex.value = groups.value.length - 1
  else if (activeIndex.value > i) activeIndex.value -= 1
}

function groupLabel(i: number) {
  const g = groups.value[i]
  if (i === 0 && g?.scope === 'object') return '第 1 组 · 整模'
  return '第 ' + (i + 1) + ' 组 · 零件'
}

async function ensurePicker() {
  await nextTick()
  if (!visible.value || !showPartPicker.value || !pickerEl.value || !obj.value) {
    disposePicker()
    return
  }
  if (!picker) {
    picker = createLiquidPartPickerPreview(pickerEl.value, {
      selectedColor: '#38bdf8',
      onSelectionChange: (names) => {
        if (applyingParts) return
        // 第 1 组为整模自转时，左侧点选不属于任何零件组，忽略
        if (active.value.scope !== 'parts') {
          applyingParts = true
          picker?.setSelectedParts([])
          applyingParts = false
          return
        }
        partNames.value = names
      },
    })
  }
  await picker.setObject(obj.value, (id) => project.getResourceUrl(id))
  applyingParts = true
  picker.setSelectedParts(partNames.value)
  applyingParts = false
  picker.resize()
}

function disposePicker() {
  picker?.dispose()
  picker = null
}

watch(
  () => [visible.value, obj.value?.id] as const,
  () => {
    if (!visible.value || !obj.value) return
    loadDraft()
    void ensurePicker()
  },
)

watch(
  () => [showPartPicker.value, scope.value, activeIndex.value] as const,
  () => {
    if (!visible.value) return
    void ensurePicker()
  },
)

watch(
  () => partNames.value.slice(),
  () => {
    if (!picker || applyingParts) return
    applyingParts = true
    picker.setSelectedParts(partNames.value)
    applyingParts = false
  },
)

onBeforeUnmount(() => disposePicker())

const partPickerStatus = computed(() => {
  const prefix = groups.value.length > 1 ? '第 ' + (activeIndex.value + 1) + ' 组：' : ''
  const n = partNames.value.length
  return prefix + (n ? '已选 ' + n + ' 个零件' : '未选零件（该组不转）')
})

function clearParts() {
  partNames.value = []
  picker?.setSelectedParts([])
}

function commit() {
  if (!obj.value) return
  const list = groups.value
  for (let i = 0; i < list.length; i++) {
    const g = list[i]
    if (!g.tagId) {
      activeIndex.value = i
      ElMessage.warning(list.length > 1 ? '第 ' + (i + 1) + ' 组请先选择控制变量' : '请先选择控制变量')
      return
    }
    if (g.scope === 'parts' && g.partNames.length === 0) {
      activeIndex.value = i
      ElMessage.warning(
        list.length > 1
          ? '第 ' + (i + 1) + ' 组请在左侧预览中点选要转的零件'
          : '零件模式请在左侧预览中点选要转的零件',
      )
      return
    }
  }
  const first = list[0]
  const extra = list.slice(1).map((g) => ({
    tagId: g.tagId,
    inMin: g.inMin,
    inMax: g.inMax,
    outMin: g.signedDirection ? -1 : 0,
    outMax: 1,
    speed: g.speed,
    axis: g.axis,
    partNames: [...g.partNames],
  }))
  project.setObject3dSpin([obj.value.id], {
    tagId: first.tagId,
    scope: first.scope,
    inMin: first.inMin,
    inMax: first.inMax,
    outMin: first.signedDirection ? -1 : 0,
    outMax: 1,
    speed: first.speed,
    axis: first.axis,
    partNames: first.scope === 'parts' ? [...first.partNames] : [],
    groups: extra,
  })
  visible.value = false
  ElMessage.success(
    list.length > 1
      ? '已应用 ' + list.length + ' 组持续旋转'
      : first.scope === 'parts'
        ? '已应用零件持续旋转'
        : '已应用整模持续旋转',
  )
}

async function removeSpin() {
  if (!obj.value || !spinLink.value) return
  try {
    await scadaConfirm('删除当前对象的持续旋转？', '删除持续旋转', {
      confirmButtonText: '删除',
    })
  } catch {
    return
  }
  project.setObject3dSpin([obj.value.id], null)
  visible.value = false
  ElMessage.success('已删除持续旋转')
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="spinLink ? '持续旋转配置' : '添加持续旋转'"
    :width="showPartPicker ? '1180px' : '760px'"
    align-center
    destroy-on-close
    append-to-body
    :close-on-click-modal="false"
    class="spin-config-dialog"
    @opened="ensurePicker"
    @closed="disposePicker"
  >
    <div class="spin-config-body">
      <aside v-if="showPartPicker" class="part-picker-col">
        <div ref="pickerEl" class="part-picker-canvas" />
        <div class="part-picker-hint">
          点击零件多选，再点取消。拖拽旋转，滚轮缩放。同一组选中的零件作为一个整体，绕该组共同中心一起转。多组时先在右侧选中要编辑的组，再在这里点选。
        </div>
        <div class="part-picker-bar">
          <span class="part-picker-count">{{ partPickerStatus }}</span>
          <el-button
            v-if="partNames.length"
            size="small"
            text
            type="primary"
            @click="clearParts"
          >
            清除选择
          </el-button>
        </div>
      </aside>

      <el-form class="cfg-form" label-width="120px" label-position="right" @submit.prevent>
        <el-alert class="cfg-alert" type="info" :closable="false" show-icon>
          持续旋转由变量控制转速与方向（与「旋转 X/Y/Z」按量程映射到固定角度不同）。变量为 0 时停止；可开正负方向。
        </el-alert>

        <div class="spin-groups">
          <div class="spin-groups-head">
            <span class="spin-groups-title">旋转组</span>
            <HelpTip content="一个模型可以配置多组持续旋转。每组单独点选零件、单独选控制变量：两组选同一个变量就一起启停变速，选不同变量就分开控制。每组绕本组选中零件的共同中心转。" />
            <span class="spacer" />
            <el-button
              v-if="hasModel"
              size="small"
              type="primary"
              plain
              class="spin-group-add"
              @click="addGroup"
            >
              + 添加一组零件旋转
            </el-button>
          </div>
          <div class="spin-groups-list">
            <div
              v-for="(g, i) in groups"
              :key="g.key"
              class="spin-group-item"
              :class="{ active: i === activeIndex }"
              @click="activeIndex = i"
            >
              <span class="spin-group-name">{{ groupLabel(i) }}</span>
              <span class="spin-group-sub">
                {{ g.tagId ? g.tagId : '未选变量' }}
                <template v-if="g.scope === 'parts'"> · {{ g.partNames.length }} 个零件</template>
              </span>
              <el-button
                v-if="i > 0"
                size="small"
                text
                type="danger"
                class="spin-group-remove"
                @click.stop="removeGroup(i)"
              >
                删除
              </el-button>
            </div>
          </div>
        </div>

        <el-form-item required>
          <template #label>
            <span class="cfg-label">
              控制变量
              <HelpTip content="变量映射为速度系数。为 0 时停止；开启正负方向后，负值反转。" />
            </span>
          </template>
          <el-select
            filterable
            clearable
            placeholder="选择变量"
            :model-value="tagId"
            popper-class="scada-select-dropdown"
            @update:model-value="(v: string) => (tagId = String(v || ''))"
          >
            <el-option
              v-for="item in tags.list"
              :key="item.meta.tagId"
              :label="formatTagOptionLabel(item.meta)"
              :value="item.meta.tagId"
            />
          </el-select>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              旋转范围
              <HelpTip content="整模：整个对象持续自转。零件：只转左侧点选的零件，其余不动。" />
            </span>
          </template>
          <el-radio-group
            v-if="activeIndex === 0"
            v-model="scope"
            size="small"
            :disabled="!paramsEnabled"
          >
            <el-radio-button value="object">整模自转</el-radio-button>
            <el-radio-button value="parts">零件自转</el-radio-button>
          </el-radio-group>
          <span v-else class="spin-group-fixed">零件（附加组固定为零件旋转）</span>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              旋转轴
              <HelpTip content="默认竖直轴 Y。按对象局部坐标。" />
            </span>
          </template>
          <el-radio-group v-model="axis" size="small" :disabled="!paramsEnabled">
            <el-radio-button value="y">Y（竖直）</el-radio-button>
            <el-radio-button value="x">X</el-radio-button>
            <el-radio-button value="z">Z</el-radio-button>
          </el-radio-group>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              变量量程
              <HelpTip content="量程映射到速度系数。默认 0~100 → 0~1。" />
            </span>
          </template>
          <div class="range-row">
            <el-input-number
              size="small"
              v-model="inMin"
              controls-position="right"
              :disabled="!paramsEnabled"
            />
            <span class="range-sep">~</span>
            <el-input-number
              size="small"
              v-model="inMax"
              controls-position="right"
              :disabled="!paramsEnabled"
            />
          </div>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              满速角速度
              <HelpTip content="系数=1 时的角速度（度/秒）。负值表示反向。最终角速度 = 本值 × 变量系数。" />
            </span>
          </template>
          <div class="speed-row">
            <el-input-number
              size="small"
              v-model="speed"
              :step="5"
              controls-position="right"
              :disabled="!paramsEnabled"
            />
            <span class="unit">°/s</span>
          </div>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              正负控向
              <HelpTip content="打开后方向只看变量正负号：正值正向、负值反向，0 停止；转速按变量绝对值相对量程大小（取 |下限|、|上限| 中较大者），默认 0~100 时 50 与 -50 约为半速。关闭时负值只停止。" />
            </span>
          </template>
          <el-switch v-model="signedDirection" :disabled="!paramsEnabled" />
        </el-form-item>
      </el-form>
    </div>

    <template #footer>
      <div class="footer">
        <el-button v-if="spinLink" type="danger" plain @click="removeSpin">删除持续旋转</el-button>
        <span class="spacer" />
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" @click="commit">确定</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.spin-config-body {
  display: flex;
  gap: 16px;
  align-items: stretch;
  min-height: 420px;
}
.part-picker-col {
  width: 440px;
  flex: 0 0 440px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}
.part-picker-canvas {
  flex: 1;
  min-height: 360px;
  border-radius: 8px;
  background: #0f172a;
  overflow: hidden;
}
.part-picker-hint {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.4;
}
.part-picker-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.part-picker-count {
  font-size: 12px;
  color: var(--el-text-color-regular);
}
.cfg-form {
  flex: 1;
  min-width: 0;
}
.cfg-alert {
  margin-bottom: 12px;
}
.cfg-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.range-row,
.speed-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.range-sep,
.unit {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.spin-groups {
  margin-bottom: 12px;
  padding: 8px 10px;
  border: 1px solid var(--el-border-color);
  border-radius: 6px;
}
.spin-groups-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
}
.spin-groups-title {
  font-size: 13px;
  font-weight: 600;
}
.spin-groups-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 150px;
  overflow: auto;
}
.spin-group-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  cursor: pointer;
  border: 1px solid transparent;
}
.spin-group-item:hover {
  background: var(--el-fill-color-light);
}
.spin-group-item.active {
  border-color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
.spin-group-name {
  font-size: 13px;
  white-space: nowrap;
}
.spin-group-sub {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.spin-group-fixed {
  font-size: 13px;
  color: var(--el-text-color-regular);
}
.footer {
  display: flex;
  align-items: center;
  width: 100%;
}
.spacer {
  flex: 1;
}
</style>
