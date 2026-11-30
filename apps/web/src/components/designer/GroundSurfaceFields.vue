<script setup lang="ts">
import { computed, ref } from 'vue'
import type { GroundSurfaceConfig, Page3DGround, ProjectResource } from '@web-scada/core'
import {
  GROUND_PRESET_OPTIONS,
  GROUND_PRESET_DEFAULTS,
  resolveGroundPreset,
  resolveGroundSurface,
  resolvePage3DGround,
} from '@web-scada/core'
import HelpTip from '@/components/designer/HelpTip.vue'

const props = defineProps<{
  modelValue?: GroundSurfaceConfig | Page3DGround | null
  showEnabled?: boolean
  showSize?: boolean
  /** 页面地面：用数值平移/绕 Y 旋转整块地面（不可点选拖拽） */
  showPlacement?: boolean
  enabled?: boolean
  imageResources?: ProjectResource[]
  disabled?: boolean
}>()

const emit = defineEmits<{
  'update:modelValue': [value: GroundSurfaceConfig | Page3DGround]
  'update:enabled': [value: boolean]
  upload: [file: File]
}>()

const fileInput = ref<HTMLInputElement | null>(null)
const resolved = computed(() => resolveGroundSurface(props.modelValue))
const placement = computed(() => resolvePage3DGround(props.modelValue))
const preset = computed(() => resolveGroundPreset(props.modelValue?.preset))
const isEpoxy = computed(() => preset.value === 'epoxy')
const isCustom = computed(() => preset.value === 'custom')

function patch(partial: Partial<Page3DGround>) {
  emit('update:modelValue', { ...(props.modelValue ?? {}), ...partial })
}

function onPreset(v: string) {
  const next = resolveGroundPreset(v)
  const defaults = next === 'custom' ? GROUND_PRESET_DEFAULTS.concrete : GROUND_PRESET_DEFAULTS[next]
  patch({
    preset: next,
    color: defaults.color,
    repeat: defaults.repeat,
    roughness: defaults.roughness,
    metalness: defaults.metalness,
    clearcoat: defaults.clearcoat,
    clearcoatRoughness: defaults.clearcoatRoughness,
  })
}

function onFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) emit('upload', file)
}
</script>

<template>
  <div class="ground-fields">
    <label v-if="showEnabled" class="row">
      <span>显示地面</span>
      <el-checkbox
        :model-value="Boolean(enabled)"
        :disabled="disabled"
        @update:model-value="(v: boolean | string | number) => emit('update:enabled', Boolean(v))"
      />
    </label>
    <template v-if="!showEnabled || enabled">
      <label class="row">
        <span>材质</span>
        <el-select
          size="small"
          :disabled="disabled"
          :model-value="preset"
          @update:model-value="onPreset"
        >
          <el-option
            v-for="item in GROUND_PRESET_OPTIONS"
            :key="item.value"
            :label="item.label"
            :value="item.value"
          />
        </el-select>
      </label>
      <div v-if="showSize" class="pair">
        <label>
          <span>宽 (X，米)</span>
          <el-input-number
            size="small"
            :min="0.2"
            :max="2000"
            :step="1"
            :disabled="disabled"
            controls-position="right"
            :model-value="resolved.sizeX"
            @update:model-value="(v: number | undefined) => patch({ sizeX: Number(v) || resolved.sizeX })"
          />
        </label>
        <label>
          <span>长 (Z，米)</span>
          <el-input-number
            size="small"
            :min="0.2"
            :max="2000"
            :step="1"
            :disabled="disabled"
            controls-position="right"
            :model-value="resolved.sizeZ"
            @update:model-value="(v: number | undefined) => patch({ sizeZ: Number(v) || resolved.sizeZ })"
          />
        </label>
      </div>
      <template v-if="showPlacement">
        <div class="pair">
          <label>
            <span>位置 X（米）</span>
            <el-input-number
              size="small"
              :min="-5000"
              :max="5000"
              :step="0.1"
              :disabled="disabled"
              controls-position="right"
              :model-value="placement.positionX"
              @update:model-value="(v: number | undefined) => patch({ positionX: Number.isFinite(Number(v)) ? Number(v) : placement.positionX })"
            />
          </label>
          <label>
            <span>位置 Z（米）</span>
            <el-input-number
              size="small"
              :min="-5000"
              :max="5000"
              :step="0.1"
              :disabled="disabled"
              controls-position="right"
              :model-value="placement.positionZ"
              @update:model-value="(v: number | undefined) => patch({ positionZ: Number.isFinite(Number(v)) ? Number(v) : placement.positionZ })"
            />
          </label>
        </div>
        <label class="row">
          <span>
            旋转 Y（度）
            <HelpTip content="绕竖直轴旋转整块页面地面。高度贴地锁定。大地面不可在场景里点选，请用数值平移/旋转来对齐设备。" />
          </span>
          <el-input-number
            size="small"
            :min="-3600"
            :max="3600"
            :step="1"
            :disabled="disabled"
            controls-position="right"
            :model-value="placement.rotationY"
            @update:model-value="(v: number | undefined) => patch({ rotationY: Number.isFinite(Number(v)) ? Number(v) : placement.rotationY })"
          />
        </label>
      </template>
      <label class="row">
        <span>
          纹理密度
          <HelpTip content="每米重复次数。数值越大，纹理越密。" />
        </span>
        <el-input-number
          size="small"
          :min="0.01"
          :max="20"
          :step="0.05"
          :disabled="disabled"
          controls-position="right"
          :model-value="resolved.repeat"
          @update:model-value="(v: number | undefined) => patch({ repeat: Number(v) || resolved.repeat })"
        />
      </label>
      <label class="row">
        <span>颜色</span>
        <el-color-picker
          size="small"
          :disabled="disabled"
          :model-value="resolved.color"
          @update:model-value="(v: string | null) => v && patch({ color: v })"
        />
      </label>
      <label class="row">
        <span>
          粗糙度
          <HelpTip content="越小越反光。环氧地坪建议较低。" />
        </span>
        <el-slider
          class="scene-slider"
          :min="0"
          :max="1"
          :step="0.01"
          :disabled="disabled"
          :model-value="resolved.roughness"
          @update:model-value="(v: number | number[]) => patch({ roughness: Number(v) })"
        />
        <el-input-number
          size="small"
          :min="0"
          :max="1"
          :step="0.01"
          :disabled="disabled"
          controls-position="right"
          :model-value="resolved.roughness"
          @update:model-value="(v: number | undefined) => patch({ roughness: Number(v) || 0 })"
        />
      </label>
      <template v-if="isEpoxy">
        <label class="row">
          <span>
            反光（清漆）
            <HelpTip content="环氧地坪的清漆层强度。调高后会更像光滑地坪。" />
          </span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="disabled"
            :model-value="resolved.clearcoat"
            @update:model-value="(v: number | number[]) => patch({ clearcoat: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="disabled"
            controls-position="right"
            :model-value="resolved.clearcoat"
            @update:model-value="(v: number | undefined) => patch({ clearcoat: Number(v) || 0 })"
          />
        </label>
        <label class="row">
          <span>清漆粗糙度</span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="disabled"
            :model-value="resolved.clearcoatRoughness"
            @update:model-value="(v: number | number[]) => patch({ clearcoatRoughness: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="disabled"
            controls-position="right"
            :model-value="resolved.clearcoatRoughness"
            @update:model-value="(v: number | undefined) => patch({ clearcoatRoughness: Number(v) || 0 })"
          />
        </label>
      </template>
      <label class="row">
        <span>接收阴影</span>
        <el-checkbox
          :disabled="disabled"
          :model-value="resolved.receiveShadow"
          @update:model-value="(v: boolean | string | number) => patch({ receiveShadow: Boolean(v) })"
        />
      </label>
      <template v-if="isCustom">
        <label class="row">
          <span>贴图资源</span>
          <el-select
            size="small"
            clearable
            :disabled="disabled"
            :model-value="modelValue?.textureResourceId || ''"
            placeholder="选择工程图片"
            @update:model-value="(v: string) => patch({ textureResourceId: v || undefined, preset: 'custom' })"
          >
            <el-option
              v-for="res in imageResources ?? []"
              :key="res.id"
              :label="res.name"
              :value="res.id"
            />
          </el-select>
        </label>
        <el-button size="small" :disabled="disabled" @click="fileInput?.click()">上传贴图…</el-button>
        <input
          ref="fileInput"
          class="hidden-file"
          type="file"
          accept="image/*,.png,.jpg,.jpeg,.webp,.svg"
          @change="onFile"
        />
      </template>
    </template>
  </div>
</template>

<style scoped>
.ground-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.hidden-file {
  display: none;
}
.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.row > span:first-child {
  flex: 0 0 88px;
  width: 88px;
  font-size: 12px;
  color: var(--scada-muted);
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.row :deep(.el-input-number) {
  width: 96px;
  flex-shrink: 0;
}
.row :deep(.el-select) {
  width: 140px;
}
.scene-slider {
  flex: 1;
  min-width: 0;
  margin: 0 8px;
}
.pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.pair > label {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  font-size: 12px;
  color: var(--scada-muted);
}
.pair :deep(.el-input-number),
.pair :deep(.el-select) {
  width: 100%;
}
</style>
