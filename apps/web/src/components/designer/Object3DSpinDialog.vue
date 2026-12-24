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

const tagId = ref('')
const scope = ref<'object' | 'parts'>('object')
const inMin = ref(0)
const inMax = ref(100)
const speed = ref(45)
const axis = ref<'x' | 'y' | 'z'>('y')
const partNames = ref<string[]>([])
const signedDirection = ref(false)

const paramsEnabled = computed(() => Boolean(tagId.value))
const showPartPicker = computed(
  () => scope.value === 'parts' && Boolean(obj.value?.modelResourceId),
)

const pickerEl = ref<HTMLElement | null>(null)
let picker: LiquidPartPickerPreview | null = null
let applyingParts = false

function loadDraft() {
  const l = spinLink.value
  if (!l) {
    tagId.value = ''
    scope.value = 'object'
    inMin.value = 0
    inMax.value = 100
    speed.value = 45
    axis.value = 'y'
    partNames.value = []
    signedDirection.value = false
    return
  }
  tagId.value = l.tagId || ''
  scope.value = l.scope === 'parts' ? 'parts' : 'object'
  inMin.value = Number(l.inMin) || 0
  inMax.value = Number(l.inMax) || 100
  speed.value = Number(l.speed) || 45
  axis.value = l.axis === 'x' || l.axis === 'z' ? l.axis : 'y'
  partNames.value = Array.isArray(l.partNames) ? [...l.partNames] : []
  signedDirection.value = Number(l.outMin) < 0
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
  () => [showPartPicker.value, scope.value] as const,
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

const partPickerStatus = computed(() =>
  partNames.value.length ? `已选 ${partNames.value.length} 个零件` : '未选零件（零件模式不转）',
)

function clearParts() {
  partNames.value = []
  picker?.setSelectedParts([])
}

function commit() {
  if (!obj.value) return
  if (!tagId.value) {
    ElMessage.warning('请先选择控制变量')
    return
  }
  if (scope.value === 'parts' && partNames.value.length === 0) {
    ElMessage.warning('零件模式请在左侧预览中点选要转的零件')
    return
  }
  project.setObject3dSpin([obj.value.id], {
    tagId: tagId.value,
    scope: scope.value,
    inMin: inMin.value,
    inMax: inMax.value,
    outMin: signedDirection.value ? -1 : 0,
    outMax: 1,
    speed: speed.value,
    axis: axis.value,
    partNames: scope.value === 'parts' ? [...partNames.value] : [],
  })
  visible.value = false
  ElMessage.success(scope.value === 'parts' ? '已应用零件持续旋转' : '已应用整模持续旋转')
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
    :width="showPartPicker ? '1080px' : '640px'"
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
          点击零件多选，再点取消。拖拽旋转，滚轮缩放。选中的零件会一起持续转。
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
          <el-radio-group v-model="scope" size="small" :disabled="!paramsEnabled">
            <el-radio-button value="object">整模自转</el-radio-button>
            <el-radio-button value="parts">零件自转</el-radio-button>
          </el-radio-group>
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
.footer {
  display: flex;
  align-items: center;
  width: 100%;
}
.spacer {
  flex: 1;
}
</style>
