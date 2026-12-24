<script setup lang="ts">
/**
 * 「液位层」配置对话框（设计端）。
 * 选中罐体 → 新建液位层（罐体已有液位层时改为编辑该液位）；选中液位层 → 改配置。改一项立即写入。
 * 沿用罐体形状时，左侧预览可点选模型零件（多选），液体只出现在勾选零件上。
 */
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import type { Object3DNode } from '@web-scada/core'
import {
  LIQUID_DEFAULT_COLOR,
  LIQUID_DEFAULT_IN_MAX,
  LIQUID_DEFAULT_IN_MIN,
  LIQUID_DEFAULT_INSET,
  type LiquidLevelOptions,
} from '@web-scada/core'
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
/**
 * 当前编辑的已有液位层：选中液位层本身时是它；
 * 选中罐体时，若罐体下已有液位子对象，则是该液位层（点中罐体也能改 / 删已有液位）。
 */
const liquidNode = computed<Object3DNode | null>(() => {
  const o = obj.value
  if (!o) return null
  if (o.liquid) return o
  return (o.children ?? []).find((c) => Boolean(c.liquid)) ?? null
})
/** 当前是在编辑已有液位（而不是新建） */
const isLiquidNode = computed(() => Boolean(liquidNode.value?.liquid))

/** 罐体节点：点选零件预览加载它的模型 */
const tankNode = computed<Object3DNode | null>(() => {
  const liq = liquidNode.value?.liquid
  if (liq?.tankId) return project.findObject3dById(liq.tankId) ?? null
  const o = obj.value
  if (!o || o.liquid) return null
  return o
})

const visible = computed({
  get: () => project.liquidConfigOpen,
  set: (v: boolean) => {
    if (v) project.openLiquidConfig()
    else project.closeLiquidConfig()
  },
})

const tagId = ref('')
const mode = ref<'shape' | 'primitive'>('shape')
const inMin = ref(LIQUID_DEFAULT_IN_MIN)
const inMax = ref(LIQUID_DEFAULT_IN_MAX)
const color = ref(LIQUID_DEFAULT_COLOR)
const opacity = ref(1)
const shape = ref<'auto' | 'cylinder' | 'box'>('auto')
const inset = ref(LIQUID_DEFAULT_INSET)
const shellOpacity = ref(0.35)
/** 选中的模型零件名；空数组 = 整模液位（兼容旧工程） */
const partNames = ref<string[]>([])

const showPartPicker = computed(
  () => mode.value === 'shape' && Boolean(tankNode.value?.modelResourceId),
)

const pickerEl = ref<HTMLElement | null>(null)
let picker: LiquidPartPickerPreview | null = null
let applyingParts = false

async function ensurePicker() {
  await nextTick()
  if (!visible.value || !showPartPicker.value || !pickerEl.value || !tankNode.value) {
    disposePicker()
    return
  }
  if (!picker) {
    picker = createLiquidPartPickerPreview(pickerEl.value, {
      selectedColor: color.value || LIQUID_DEFAULT_COLOR,
      onSelectionChange: (names) => {
        if (applyingParts) return
        partNames.value = names
        apply()
      },
    })
  }
  await picker.setObject(tankNode.value, (id) => project.getResourceUrl(id))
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
  () => [visible.value, obj.value?.id, liquidNode.value?.id, liquidNode.value?.liquid?.tagId] as const,
  () => {
    if (!visible.value || !obj.value) return
    const liq = liquidNode.value?.liquid
    if (liq) {
      tagId.value = liq.tagId || ''
      mode.value = liq.mode === 'primitive' ? 'primitive' : 'shape'
      inMin.value = liq.inMin
      inMax.value = liq.inMax
      color.value = liq.color || LIQUID_DEFAULT_COLOR
      opacity.value = liq.opacity ?? 1
      shape.value =
        liq.shape === 'cylinder' || liq.shape === 'box' ? liq.shape : 'auto'
      inset.value = liq.inset ?? LIQUID_DEFAULT_INSET
      partNames.value = Array.isArray(liq.partNames) ? [...liq.partNames] : []
      const tank = project.findObject3dById(liq.tankId)
      const op = tank?.material?.opacity
      shellOpacity.value =
        op != null && Number.isFinite(op) ? Math.min(1, Math.max(0.05, Number(op))) : 0.35
      return
    }
    tagId.value = tags.metas[0]?.tagId ?? ''
    mode.value = 'shape'
    inMin.value = LIQUID_DEFAULT_IN_MIN
    inMax.value = LIQUID_DEFAULT_IN_MAX
    color.value = LIQUID_DEFAULT_COLOR
    opacity.value = 1
    shape.value = 'auto'
    inset.value = LIQUID_DEFAULT_INSET
    partNames.value = []
    const op = obj.value.material?.opacity
    shellOpacity.value =
      op != null && Number.isFinite(op) ? Math.min(1, Math.max(0.05, Number(op))) : 0.35
  },
  { immediate: true },
)

watch(
  () => [visible.value, showPartPicker.value, tankNode.value?.id, tankNode.value?.modelResourceId] as const,
  async () => {
    if (visible.value && showPartPicker.value) await ensurePicker()
    else disposePicker()
  },
)

watch(color, (c) => {
  // 高亮色跟液体色走：重载预览代价大，下次打开会用新色；此处仅同步已有选中态重绘意义不大
  void c
})

onBeforeUnmount(() => disposePicker())

function opts(): LiquidLevelOptions {
  return {
    tagId: tagId.value,
    mode: mode.value,
    inMin: Number(inMin.value) || 0,
    inMax: Number(inMax.value) || 100,
    color: color.value,
    opacity: Math.min(1, Math.max(0.05, Number(opacity.value) || 1)),
    shape: shape.value,
    inset: Math.min(0.25, Math.max(0, Number(inset.value) || 0)),
    partNames: mode.value === 'shape' ? [...partNames.value] : [],
  }
}

/** 改一项立即写入；新建时 addLiquidLevel 会选中液位层，后续走 update */
function apply() {
  if (!obj.value || !tagId.value) return
  const existing = liquidNode.value
  if (existing?.liquid) {
    project.updateLiquidLevel(existing.id, opts())
    project.setObject3dShellOpacity(existing.liquid.tankId, shellOpacity.value)
    return
  }
  const tankId = obj.value.id
  const node = project.addLiquidLevel(tankId, opts())
  if (!node) {
    ElMessage.warning('无法添加液位层（请先选择变量）')
    return
  }
  project.setObject3dShellOpacity(tankId, shellOpacity.value)
}

async function removeLiquid() {
  const existing = liquidNode.value
  if (!existing?.liquid) return
  try {
    await scadaConfirm('删除当前液位层？', '删除液位', { confirmButtonText: '删除' })
  } catch {
    return
  }
  project.removeLiquidLevel(existing.id)
  visible.value = false
  ElMessage.success('已删除液位层')
}

const partPickerStatus = computed(() =>
  partNames.value.length
    ? `已选 ${partNames.value.length} 个零件`
    : '未选零件（整模）'
)

function clearParts() {
  partNames.value = []
  applyingParts = true
  picker?.setSelectedParts([])
  applyingParts = false
  apply()
}

function setTag(v: unknown) {
  tagId.value = String(v ?? '')
  apply()
}
function setMode(v: unknown) {
  mode.value = v === 'primitive' ? 'primitive' : 'shape'
  apply()
  void ensurePicker()
}
function setShape(v: unknown) {
  shape.value = v === 'cylinder' || v === 'box' ? v : 'auto'
  apply()
}
function setColor(v: string | null) {
  if (!v) return
  color.value = v
  apply()
}
function setIn(which: 'inMin' | 'inMax', value: number | undefined) {
  if (which === 'inMin') inMin.value = Number(value) || 0
  else inMax.value = Number(value) || 100
  apply()
}
function setOpacity(v: number | undefined) {
  opacity.value = Number(v) || 1
  apply()
}
function setInset(v: number | undefined) {
  inset.value = Number(v) || 0
  apply()
}
function setShellOpacity(v: number | undefined) {
  shellOpacity.value = Number(v) || 0.35
  apply()
}
</script>

<template>
  <el-dialog
    v-model="visible"
    :title="isLiquidNode ? '液位配置' : '添加液位层'"
    width="1080px"
    align-center
    destroy-on-close
    append-to-body
    :close-on-click-modal="false"
    class="liquid-config-dialog"
    @opened="ensurePicker"
    @closed="disposePicker"
  >
    <div class="liquid-config-body">
      <aside v-if="showPartPicker" class="part-picker-col">
        <div ref="pickerEl" class="part-picker-canvas" />
        <div class="part-picker-hint">
          点击零件多选，再点取消。拖拽旋转，滚轮缩放。未选任何零件时液位覆盖整模。
        </div>
        <div class="part-picker-bar">
          <span class="part-picker-count">
            {{ partPickerStatus }}
          </span>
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

      <el-form class="cfg-form" label-width="108px" label-position="right" @submit.prevent>
        <el-alert class="cfg-alert" type="info" :closable="false" show-icon>
          液位由变量驱动（0%~100%）。推荐「沿用罐体形状」：任意罐形自动贴合。
          <template v-if="showPartPicker">
            左侧预览可点选装液体的零件（支腿等可不选）。
          </template>
        </el-alert>

        <el-form-item required>
          <template #label>
            <span class="cfg-label">
              液位变量
              <HelpTip content="液位由变量驱动（0%~100%）。变量缺失或质量差时液体隐藏。" />
            </span>
          </template>
          <el-select
            filterable
            clearable
            placeholder="选择变量"
            :model-value="tagId"
            popper-class="scada-select-dropdown"
            @update:model-value="setTag"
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
              变量量程
              <HelpTip content="量程下限 → 0% 空罐，上限 → 100% 满罐。" />
            </span>
          </template>
          <div class="range-row">
            <el-input-number
              size="small"
              :model-value="inMin"
              controls-position="right"
              @update:model-value="(v: number | undefined) => setIn('inMin', v)"
            />
            <span class="range-sep">~</span>
            <el-input-number
              size="small"
              :model-value="inMax"
              controls-position="right"
              @update:model-value="(v: number | undefined) => setIn('inMax', v)"
            />
          </div>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              生成方式
              <HelpTip content="推荐「沿用罐体形状」：复制罐体几何并裁剪液面，任意罐形自动贴合。图元模式适合规则圆柱/方罐。" />
            </span>
          </template>
          <el-radio-group :model-value="mode" size="small" @update:model-value="setMode">
            <el-radio-button value="shape">沿用罐体形状</el-radio-button>
            <el-radio-button value="primitive">圆柱 / 长方体图元</el-radio-button>
          </el-radio-group>
        </el-form-item>

        <el-form-item v-if="mode === 'primitive'">
          <template #label>
            <span class="cfg-label">
              液面形状
              <HelpTip content="自动按罐体横截面选择；也可强制圆柱或长方体。" />
            </span>
          </template>
          <el-radio-group :model-value="shape" size="small" @update:model-value="setShape">
            <el-radio-button value="auto">自动</el-radio-button>
            <el-radio-button value="cylinder">圆柱</el-radio-button>
            <el-radio-button value="box">长方体</el-radio-button>
          </el-radio-group>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              液体颜色
              <HelpTip content="液体填充色。" />
            </span>
          </template>
          <div class="color-row">
            <el-color-picker :model-value="color" @update:model-value="setColor" />
            <span class="unit">{{ color }}</span>
          </div>
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              液体不透明度
              <HelpTip content="液体本身透明度；建议接近 1，靠罐壁透明度看清内部。" />
            </span>
          </template>
          <el-slider
            :min="0.05"
            :max="1"
            :step="0.05"
            :model-value="opacity"
            @update:model-value="(v: number | number[]) => setOpacity(Number(v))"
            @change="apply"
          />
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              内缩
              <HelpTip content="相对罐体内壁的内缩比例，避免液体穿模。" />
            </span>
          </template>
          <el-slider
            :min="0"
            :max="0.25"
            :step="0.01"
            :model-value="inset"
            @update:model-value="(v: number | number[]) => setInset(Number(v))"
            @change="apply"
          />
        </el-form-item>

        <el-form-item>
          <template #label>
            <span class="cfg-label">
              罐壁透明度
              <HelpTip content="调低罐壁透明度才能看清罐内液体（约 0.25~0.4）。" />
            </span>
          </template>
          <el-slider
            :min="0.05"
            :max="1"
            :step="0.05"
            :model-value="shellOpacity"
            @update:model-value="(v: number | number[]) => setShellOpacity(Number(v))"
            @change="apply"
          />
        </el-form-item>
      </el-form>
    </div>

    <template #footer>
      <div class="footer">
        <el-button v-if="isLiquidNode" type="danger" plain @click="removeLiquid">删除液位</el-button>
        <span class="spacer" />
        <el-button @click="visible = false">{{ isLiquidNode ? '关闭' : '取消' }}</el-button>
        <el-button v-if="!isLiquidNode" type="primary" @click="apply">应用</el-button>
        <el-button v-else type="primary" @click="visible = false">确定</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<style scoped>
.liquid-config-body {
  display: flex;
  gap: 16px;
  align-items: stretch;
  min-height: 520px;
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
  flex: 1 1 auto;
  min-height: 480px;
  border: 1px solid var(--el-border-color);
  border-radius: 8px;
  overflow: hidden;
  background: #0b1220;
}

.part-picker-hint {
  font-size: 12px;
  color: var(--scada-muted);
  line-height: 1.45;
}

.part-picker-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.part-picker-count {
  font-size: 12px;
  color: var(--el-color-primary);
}

.cfg-form {
  flex: 1 1 auto;
  min-width: 0;
}

.cfg-alert {
  margin-bottom: 12px;
}

.cfg-label {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  line-height: 1;
}

.cfg-form :deep(.el-form-item) {
  margin-bottom: 14px;
}

.cfg-form :deep(.el-form-item__label) {
  color: var(--scada-muted);
  font-size: 12px;
}

.cfg-form :deep(.el-select),
.cfg-form :deep(.el-slider) {
  width: 100%;
}

.range-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
}

.range-row :deep(.el-input-number) {
  flex: 1;
}

.range-sep {
  margin: 0 2px;
  color: var(--scada-muted);
}

.color-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.unit {
  font-size: 12px;
  color: var(--scada-muted);
}

.footer {
  display: flex;
  align-items: center;
  gap: 8px;
}

.footer .spacer {
  flex: 1;
}
</style>
