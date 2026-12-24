<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import type {
AnimationLinkFlow,
  AnimationLinkSpin,
  AnimationLinkSpinGroup,
  GroundSurfaceConfig,
  Page3DGround,
  Object3DNode,
  Object3DPanel,
  Page2D,
  Page3DPresentation,
} from '@web-scada/core'
import {
  animationLinkTypeLabel,
  createDefaultObject3DPanel,
  DEFAULT_PAGE3D_PRESENTATION,
  GROUND_TILE_Y,
  isGroundTile,
  pinGroundTileTransform,
  DEFAULT_PANEL_CONTENT_HEIGHT,
  DEFAULT_PANEL_CONTENT_WIDTH,
  MAX_PANEL_CONTENT_SIZE,
  MIN_PANEL_CONTENT_HEIGHT,
  MIN_PANEL_CONTENT_WIDTH,
  patchObject3dSizeMeters,
  resolvePage3DPresentation,
  resolvePanelContentSize,
  sizeMetersFromObject3d,
} from '@web-scada/core'
import HelpTip from '@/components/designer/HelpTip.vue'
import { useTagStore } from '@/stores/tag'
import { formatTagOptionLabel } from '@/shared/runtime/tagLabel'
import { scadaConfirm } from '@/shared/ui/scadaMessageBox'
import GroundSurfaceFields from '@/components/designer/GroundSurfaceFields.vue'
import { useProjectStore } from '@/stores/project'

const project = useProjectStore()
const tags = useTagStore()
const obj = computed(() => project.selectedObject3d)
const multiCount = computed(() => project.selectedObject3dIds.length)
const page3d = computed(() => project.activePage3d)
const scenePres = computed(() => resolvePage3DPresentation(page3d.value?.presentation))
/** 场景 / 对象属性分类：默认全部展开 */
const sceneCollapse = ref<string[]>(['env', 'ground', 'grid', 'sun', 'camera'])
const objectCollapse = ref<string[]>(['basic', 'ground', 'transform', 'panel', 'liquid', 'flow', 'spin', 'animLink'])

/** 纯面板：无模型，属性栏不显示旋转，缩放改控面板宽高 */
const isPanelOnly = computed(
  () => Boolean(obj.value?.panel) && !obj.value?.modelResourceId,
)
const isTile = computed(() => isGroundTile(obj.value))
const imageResources = computed(() =>
  project.document.resources.filter((r) => r.kind === 'image' || r.kind === 'svg'),
)

const animLinks = computed(() => obj.value?.animationLinks ?? [])

/**
 * 当前选中对象关联的液位层：选中液位层本身时是它；
 * 选中罐体时，是罐体下已有的液位子对象（没有则 null）。
 */
const liquidNode = computed<Object3DNode | null>(() => {
  const o = obj.value
  if (!o) return null
  if (o.liquid) return o
  return (o.children ?? []).find((c) => Boolean(c.liquid)) ?? null
})
/** 关联液位层的配置（配置入口在「液位」对话框里） */
const liquid = computed(() => liquidNode.value?.liquid ?? null)

/**
 * 属性面板直接改已有液位（变量 / 量程 / 生成方式 / 液体色），与「液位配置」对话框写同一份数据。
 * 选中罐体时写它下面的液位子对象；选中液位层本身时写它自己。
 * 必须带上原生成方式：updateLiquidLevel 未传 mode 时会按「沿用罐体形状」重算。
 */
function patchLiquidFromPanel(partial: {
  tagId?: string
  inMin?: number
  inMax?: number
  mode?: 'shape' | 'primitive'
  color?: string
}) {
  const node = liquidNode.value
  const liq = node?.liquid
  if (!node || !liq) return
  if (partial.tagId !== undefined && !partial.tagId) return
  project.updateLiquidLevel(node.id, {
    mode: liq.mode === 'primitive' ? 'primitive' : 'shape',
    ...partial,
  })
}

function setLiquidTagFromPanel(v: unknown) {
  patchLiquidFromPanel({ tagId: String(v ?? '') })
}
function setLiquidModeFromPanel(v: unknown) {
  patchLiquidFromPanel({ mode: v === 'primitive' ? 'primitive' : 'shape' })
}
function setLiquidRangeFromPanel(which: 'inMin' | 'inMax', v: number | undefined) {
  if (v == null || !Number.isFinite(Number(v))) return
  patchLiquidFromPanel(which === 'inMin' ? { inMin: Number(v) } : { inMax: Number(v) })
}
function setLiquidColorFromPanel(v: string | null) {
  if (!v) return
  patchLiquidFromPanel({ color: v })
}

/** 属性面板直接删除已有液位（与液位配置窗口里的「删除液位」一致，会还原添加前的罐壁透明度） */
async function removeLiquidFromPanel() {
  const node = liquidNode.value
  if (!node?.liquid) return
  try {
    await scadaConfirm('删除当前液位层？', '删除液位', { confirmButtonText: '删除' })
  } catch {
    return
  }
  project.removeLiquidLevel(node.id)
  ElMessage.success('已删除液位层')
}

/**
 * 属性面板直接改当前对象的流动配置（变量 / 基准速度 / 样式 / 颜色）。
 * 以对象上现有的流动连接为底，只替换改动的字段，其余参数（量程、正负方向、间隔、透明度等）保持不变，
 * 与「流动配置」对话框点「确定」后写入的是同一份数据。
 */
function patchFlowFromPanel(partial: {
  tagId?: string
  speed?: number
  style?: 'skin' | 'ribbon' | 'chevron' | 'arrow' | 'stripe'
  color?: string
}) {
  const o = obj.value
  const l = flowLink.value
  if (!o || !l) return
  const tagId = partial.tagId ?? l.tagId
  if (!tagId) return
  project.setObject3dFlow([o.id], {
    tagId,
    inMin: l.inMin,
    inMax: l.inMax,
    outMin: l.outMin,
    outMax: l.outMax,
    speed: partial.speed ?? l.speed,
    stripe: l.stripe,
    color: partial.color ?? l.color,
    duty: l.duty,
    axis: l.axis,
    style: partial.style ?? l.style,
    width: l.width,
    thick: l.thick,
    size: l.size,
    alpha: l.alpha,
    glow: l.glow,
  })
}

function setFlowTagFromPanel(v: unknown) {
  const tagId = String(v ?? '')
  if (!tagId) return
  patchFlowFromPanel({ tagId })
}
function setFlowSpeedFromPanel(v: number | undefined) {
  if (v == null || !Number.isFinite(Number(v))) return
  patchFlowFromPanel({ speed: Number(v) })
}
function setFlowStyleFromPanel(v: unknown) {
  const style =
    v === 'ribbon' || v === 'chevron' || v === 'arrow' || v === 'stripe' ? v : 'skin'
  patchFlowFromPanel({ style })
}
function setFlowColorFromPanel(v: string | null) {
  if (!v) return
  patchFlowFromPanel({ color: v })
}

/** 属性面板直接删除流动效果（与流动配置窗口里的「删除流动效果」一致） */
async function removeFlowFromPanel() {
  const ids =
    multiCount.value > 1
      ? project.selectedObject3dIds
      : obj.value
        ? [obj.value.id]
        : []
  if (!ids.length) return
  try {
    await scadaConfirm(`删除 ${ids.length} 个对象上的流动效果？`, '删除流动效果', {
      confirmButtonText: '删除',
    })
  } catch {
    return
  }
  project.setObject3dFlow(ids, null)
  ElMessage.success('已删除流动效果')
}

const spinLink = computed(() => {
  const link = (obj.value?.animationLinks ?? []).find((l) => l.type === 'spin')
  return link as AnimationLinkSpin | undefined
})
const spinExtraGroups = computed(() => {
  const g = (spinLink.value as (AnimationLinkSpin & { groups?: AnimationLinkSpinGroup[] }) | undefined)
    ?.groups
  return Array.isArray(g) ? g : []
})
const spinHelp = computed(() => {
  return '持续旋转：整模自转或点选零件自转，由变量控制转速与方向（0 停止）。与动画连接里的「旋转 X/Y/Z」（映射到固定角度）不同。'
})
async function removeSpinFromPanel() {
  const o = obj.value
  if (!o) return
  try {
    await scadaConfirm('删除当前对象的持续旋转？', '删除持续旋转', { confirmButtonText: '删除' })
  } catch {
    return
  }
  project.setObject3dSpin([o.id], null)
  ElMessage.success('已删除持续旋转')
}
/** 流动连接挂在主选对象上（配置入口在「流动」对话框里） */
const flowLink = computed(() => {
  const link = (obj.value?.animationLinks ?? []).find((l) => l.type === 'flow')
  return link as AnimationLinkFlow | undefined
})
const FLOW_STYLE_LABELS: Record<string, string> = {
  skin: '贴皮箭头',
  ribbon: '浮空箭头',
  chevron: '管面斜箭',
  arrow: '锥形箭头',
  stripe: '条纹',
}
const flowStyleValue = computed(() => {
  const st = flowLink.value?.style
  return st && st in FLOW_STYLE_LABELS ? st : 'skin'
})

const sizeMeters = computed(() =>
  obj.value ? sizeMetersFromObject3d(obj.value) : ([0, 0, 0] as [number, number, number]),
)

/** 变换栏的等比开关。只影响接下来的尺寸输入，不写入工程。 */
const scaleUniform = ref(true)

function patch(partial: Partial<NonNullable<typeof obj.value>>) {
  if (!obj.value) return
  project.updateObject3d(obj.value.id, partial as never)
}

function patchPresentation(partial: Partial<Page3DPresentation>) {
  project.updatePage3dPresentation(partial)
}

function formatCam(n: number) {
  return Number.isFinite(n) ? n.toFixed(2) : '--'
}

function captureDefaultCamera() {
  project.requestScene3dCamera('capture')
}

function applyDefaultCamera() {
  if (!page3d.value?.camera) {
    ElMessage.warning('尚未保存默认视角，请先「设为默认视角」')
    return
  }
  project.requestScene3dCamera('apply')
}

function resetPresentationDefaults() {
  project.updatePage3dPresentation({ ...DEFAULT_PAGE3D_PRESENTATION })
  ElMessage.success('已恢复场景默认观感')
}

function groupMulti() {
  if (project.selectedObject3dIds.length < 2) {
    ElMessage.warning('请先多选至少 2 个对象')
    return
  }
  const g = project.groupSelectedObject3ds()
  if (!g) ElMessage.warning('只能组合同一层级下的对象')
  else ElMessage.success(`已组合为「${g.name}」`)
}

function updateTransform(
  axis: 'position' | 'rotation' | 'scale',
  index: 0 | 1 | 2,
  value: number,
) {
  if (!obj.value) return
  const next = [...obj.value.transform[axis]] as [number, number, number]
  next[index] = value
  const transform = { ...obj.value.transform, [axis]: next }
  patch({
    transform: isGroundTile(obj.value) ? pinGroundTileTransform(transform) : transform,
  })
}

function patchGround(next: GroundSurfaceConfig) {
  if (!obj.value) return
  patch({ ground: next })
}

async function uploadGroundTexture(file: File) {
  try {
    const res = await project.addImageResource(file)
    const current = obj.value?.ground ?? { preset: 'custom' as const }
    patch({ ground: { ...current, preset: 'custom', textureResourceId: res.id } })
  } catch {
    ElMessage.error('贴图上传失败')
  }
}

function patchPageGround(next: GroundSurfaceConfig | Page3DGround) {
  project.updatePage3dGround({ ...next, enabled: page3d.value?.ground?.enabled === true })
}

async function uploadPageGroundTexture(file: File) {
  try {
    const res = await project.addImageResource(file)
    project.updatePage3dGround({
      ...(page3d.value?.ground ?? {}),
      enabled: true,
      preset: 'custom',
      textureResourceId: res.id,
    })
  } catch {
    ElMessage.error('贴图上传失败')
  }
}

/**
 * 缩放栏在失焦或回车后才写入。打字中间的空值和 .000 不进模型，
 * 否则等比锁定会用这个半成品去乘另外两轴。
 */
function commitSizeMeters(index: 0 | 1 | 2, value: number | undefined | null) {
  if (value == null || !Number.isFinite(value)) return
  updateSizeMeters(index, value)
}

/** 缩放栏编辑的是轴向真实尺寸（米），三位小数。锁定时三轴乘同一个倍数。 */
function updateSizeMeters(index: 0 | 1 | 2, value: number) {
  if (!obj.value) return
  const cur = sizeMetersFromObject3d(obj.value)
  const safe = Math.max(0.001, value)
  let next: [number, number, number]
  if (isGroundTile(obj.value) && index === 1) return
  if (scaleUniform.value && cur[index] > 1e-9) {
    const factor = safe / cur[index]
    if (isGroundTile(obj.value)) {
      next = [
        Math.max(0.001, cur[0] * factor),
        cur[1],
        Math.max(0.001, cur[2] * factor),
      ]
    } else {
      next = [
        Math.max(0.001, cur[0] * factor),
        Math.max(0.001, cur[1] * factor),
        Math.max(0.001, cur[2] * factor),
      ]
    }
  } else {
    next = [...cur]
    next[index] = safe
  }
  patch(patchObject3dSizeMeters(obj.value, next))
}

function updatePanelSize(wh: 'width' | 'height', value: number) {
  if (!obj.value?.panel) return
  const sized = resolvePanelContentSize(
    wh === 'width' ? value : obj.value.panel.width,
    wh === 'height' ? value : obj.value.panel.height,
  )
  patchPanel({ ...obj.value.panel, ...sized })
  const pageId = obj.value.panel.page2dId?.trim()
  if (pageId) {
    project.updatePageSettings(pageId, { width: sized.width, height: sized.height })
  }
}

function patchPanel(next: Object3DPanel | undefined) {
  patch({ panel: next })
}

function openPanelIn2dEditor() {
  if (!obj.value) return
  if (!isPanelOnly.value) {
    ElMessage.warning('跟镜头面板请从「基础图元」添加，不能挂在模型上')
    return
  }
  if (!obj.value.panel) {
    patchPanel(createDefaultObject3DPanel(obj.value.name || '操作面板'))
    project.ensurePanelPage2d(obj.value.id)
  }
  project.openObject3dPanelEditor(obj.value.id)
  if (!project.object3dPanelEditorOpen) ElMessage.warning('无法打开面板编辑器')
}

function openModelEditor() {
  if (!obj.value) return
  if (isPanelOnly.value) {
    ElMessage.warning('纯面板对象请使用「编辑 2D 内容」')
    return
  }
  project.openObject3dModelEditor()
}

const liquidHelp = computed(() => {
  const base =
    '给罐体加一层液体，变量驱动液位（0%~100%）。变量、量程、生成方式、液体色可在下方直接改，也可在对话框里配；内缩、罐壁透明度在对话框里配。'
  if (!liquid.value) return base
  return `${base}液位层已锁定变换：位置与高度由连接 / 液面裁剪接管。`
})

const flowHelp = computed(() => {
  const batch = multiCount.value > 1 ? `对 ${multiCount.value} 个选中对象批量生效。` : ''
  return `管道流动：贴管壁滚动的箭头，速度由变量驱动（不依赖模型 UV）。变量、基准速度、样式、颜色可在下方直接改，也可在对话框里配；箭头长度、间隔等在对话框里配。${batch}运行时按变量速度滚动；变量为 0 或测点坏 → 停流并隐藏箭头。`
})

const panelSummary = computed(() => {
  const p = obj.value?.panel
  if (!p) return ''
  const id = p.page2dId?.trim()
  const page = id
    ? project.document.pages.find((x): x is Page2D => x.type === '2d' && x.id === id)
    : undefined
  if (page) return `${page.width}×${page.height}`
  return `${p.width}×${p.height}`
})
</script>

<template>
  <div v-if="multiCount > 1" class="prop3d">
    <div class="panel-title">
      已选 {{ multiCount }} 个对象
      <HelpTip content="属性编辑针对主选（列表首项）。可批量组合。" />
    </div>
    <div class="ops">
      <el-button size="small" @click="groupMulti">组合</el-button>
    </div>
    <div v-if="obj" class="panel-title">主选：{{ obj.name }}</div>
  </div>
  <div v-if="obj" class="prop3d object-edit">
    <el-collapse v-model="objectCollapse" class="scene-collapse">
      <el-collapse-item title="1 · 基础" name="basic">
        <label class="row">
          <span>名称</span>
          <el-input
            size="small"
            :model-value="obj.name"
            @update:model-value="(v: string) => patch({ name: v })"
          />
        </label>
        <div class="flag-line">
          <label>
            <span>颜色</span>
            <el-color-picker
              size="small"
              :model-value="obj.style?.color || '#3d8bfd'"
              @update:model-value="(v: string | null) => v && patch({ style: { ...obj!.style, color: v } })"
            />
          </label>
          <el-checkbox
            :model-value="obj.visible !== false"
            @update:model-value="(v: boolean | string | number) => patch({ visible: Boolean(v) })"
          >
            可见
          </el-checkbox>
          <el-checkbox
            :model-value="Boolean(obj.locked)"
            @update:model-value="(v: boolean | string | number) => patch({ locked: Boolean(v) })"
          >
            锁定变换
          </el-checkbox>
        </div>
        <template v-if="!isPanelOnly && !isTile">
          <div class="sub-label">
            模型外观
            <HelpTip content="颜色、金属度/粗糙度与贴图；修改后写入工程并实时预览。" />
          </div>
          <el-button size="small" type="primary" style="width: 100%" @click="openModelEditor">
            编辑模型…
          </el-button>
        </template>
      </el-collapse-item>

      <el-collapse-item v-if="isTile" name="ground">
        <template #title>
          <span class="collapse-title">
            2 · 地面材质
            <HelpTip content="与页面地面相同的预设。用于在同一页拼接多种地面。" />
          </span>
        </template>
        <GroundSurfaceFields
          :model-value="obj.ground"
          :image-resources="imageResources"
          :disabled="Boolean(obj.locked)"
          @update:model-value="patchGround"
          @upload="uploadGroundTexture"
        />
      </el-collapse-item>

      <el-collapse-item :title="isTile ? '3 · 变换' : '2 · 变换'" name="transform">
        <div class="sub-label">位置</div>
        <div class="xyz">
          <el-input-number
            v-for="(axis, i) in (['X', 'Y', 'Z'] as const)"
            :key="'p' + axis"
            size="small"
            :disabled="Boolean(obj.locked) || (isTile && i === 1)"
            :model-value="isTile && i === 1 ? GROUND_TILE_Y : obj.transform.position[i]"
            :step="0.1"
            controls-position="right"
            @update:model-value="(v: number | undefined) => updateTransform('position', i as 0 | 1 | 2, Number(v) || 0)"
          />
        </div>
        <p v-if="isTile" class="section-hint">板块贴齐页面地面，高度锁定，可绕 Y 旋转，缩放只改变长宽。</p>
        <template v-if="!isPanelOnly">
          <div class="sub-label">旋转（°）</div>
          <div class="xyz">
            <el-input-number
              v-for="(axis, i) in (['X', 'Y', 'Z'] as const)"
              :key="'r' + axis"
              size="small"
              :disabled="Boolean(obj.locked) || (isTile && i !== 1)"
              :model-value="obj.transform.rotation[i]"
              :step="1"
              controls-position="right"
              @update:model-value="(v: number | undefined) => updateTransform('rotation', i as 0 | 1 | 2, Number(v) || 0)"
            />
          </div>
          <div class="sub-label scale-head">
            <span>缩放（米）</span>
            <button
              type="button"
              class="scale-lock"
              :class="{ on: scaleUniform }"
              :aria-pressed="scaleUniform"
              :disabled="Boolean(obj.locked)"
              @click="scaleUniform = !scaleUniform"
            >
              <span class="scale-lock-box" aria-hidden="true" />
              等比锁定
            </button>
          </div>
          <div class="xyz" :class="{ 'panel-size': isTile }">
            <label v-for="(axis, i) in (isTile ? (['宽 X', '长 Z'] as const) : (['X', 'Y', 'Z'] as const))" :key="'s' + axis">
              <span v-if="isTile">{{ axis }}</span>
              <el-input-number
                size="small"
                :disabled="Boolean(obj.locked)"
                :model-value="sizeMeters[isTile ? (i === 0 ? 0 : 2) : i]"
                :step="0.001"
                :min="0.001"
                :precision="3"
                controls-position="right"
                @change="(v: number | undefined) => commitSizeMeters((isTile ? (i === 0 ? 0 : 2) : i) as 0 | 1 | 2, v)"
              />
            </label>
          </div>
        </template>
        <template v-else>
          <div class="sub-label">面板大小</div>
          <div class="xyz panel-size">
            <label>
              <span>宽</span>
              <el-input-number
                size="small"
                :disabled="Boolean(obj.locked)"
                :model-value="obj.panel?.width ?? DEFAULT_PANEL_CONTENT_WIDTH"
                :min="MIN_PANEL_CONTENT_WIDTH"
                :max="MAX_PANEL_CONTENT_SIZE"
                :step="8"
                controls-position="right"
                @update:model-value="(v: number | undefined) => updatePanelSize('width', Number(v) || DEFAULT_PANEL_CONTENT_WIDTH)"
              />
            </label>
            <label>
              <span>高</span>
              <el-input-number
                size="small"
                :disabled="Boolean(obj.locked)"
                :model-value="obj.panel?.height ?? DEFAULT_PANEL_CONTENT_HEIGHT"
                :min="MIN_PANEL_CONTENT_HEIGHT"
                :max="MAX_PANEL_CONTENT_SIZE"
                :step="8"
                controls-position="right"
                @update:model-value="(v: number | undefined) => updatePanelSize('height', Number(v) || DEFAULT_PANEL_CONTENT_HEIGHT)"
              />
            </label>
          </div>
        </template>
      </el-collapse-item>

      <el-collapse-item v-if="isPanelOnly" name="panel">
        <template #title>
          <span class="collapse-title">
            3 · 跟镜头面板
            <HelpTip content="始终朝向相机。默认按世界尺寸钉在场景中，滚轮拉近拉远时与模型同步缩放。双击场景中的面板也可打开编辑弹窗。" />
          </span>
        </template>
        <p v-if="panelSummary" class="multi-hint">{{ panelSummary }}</p>
        <div class="ops">
          <el-button size="small" type="primary" style="flex: 1" @click="openPanelIn2dEditor">
            编辑面板内容
          </el-button>
        </div>
        <el-checkbox
          :model-value="Boolean(obj.panel?.fixedScreenSize)"
          :disabled="Boolean(obj.locked) || !obj.panel"
          @update:model-value="
            (v: boolean | string | number) => {
              const panel = obj?.panel
              if (!panel) return
              patchPanel({ ...panel, fixedScreenSize: Boolean(v) })
            }
          "
        >
          固定屏幕大小（不随模型缩放）
        </el-checkbox>
      </el-collapse-item>

      <el-collapse-item
        v-if="!isPanelOnly && !isTile"
        name="liquid"
      >
        <template #title>
          <span class="collapse-title">
            3 · 液位
            <HelpTip :content="liquidHelp" />
          </span>
        </template>
        <div class="ops">
          <el-button
            type="primary"
            size="small"
            style="flex: 1"
            @click="project.openLiquidConfig()"
          >
            {{ liquid ? '液位配置…' : '添加液位层…' }}
          </el-button>
        </div>
        <div v-if="liquid" class="summary-list summary-edit">
          <div class="summary-item">
            <span>变量</span>
            <el-select
              size="small"
              filterable
              placeholder="选择变量"
              popper-class="scada-select-dropdown"
              :model-value="liquid.tagId || ''"
              @update:model-value="setLiquidTagFromPanel"
            >
              <el-option
                v-for="item in tags.list"
                :key="item.meta.tagId"
                :label="formatTagOptionLabel(item.meta)"
                :value="item.meta.tagId"
              />
            </el-select>
          </div>
          <div class="summary-item">
            <span>量程</span>
            <div class="summary-range">
              <el-input-number
                size="small"
                controls-position="right"
                :model-value="liquid.inMin"
                @change="(v: number | undefined) => setLiquidRangeFromPanel('inMin', v)"
              />
              <span class="range-sep">~</span>
              <el-input-number
                size="small"
                controls-position="right"
                :model-value="liquid.inMax"
                @change="(v: number | undefined) => setLiquidRangeFromPanel('inMax', v)"
              />
            </div>
          </div>
          <div class="summary-item">
            <span>生成方式</span>
            <el-select
              size="small"
              popper-class="scada-select-dropdown"
              :model-value="liquid.mode === 'primitive' ? 'primitive' : 'shape'"
              @update:model-value="setLiquidModeFromPanel"
            >
              <el-option label="沿用罐体形状" value="shape" />
              <el-option label="圆柱 / 长方体图元" value="primitive" />
            </el-select>
          </div>
          <div class="summary-item">
            <span>液体色</span>
            <span class="swatch">
              <el-color-picker
                size="small"
                :model-value="liquid.color"
                @change="setLiquidColorFromPanel"
              />
              {{ liquid.color }}
            </span>
          </div>
        </div>
        <div v-if="liquid" class="ops effect-delete">
          <el-button type="danger" plain size="small" style="flex: 1" @click="removeLiquidFromPanel">
            删除液位
          </el-button>
        </div>
      </el-collapse-item>

      <el-collapse-item
        v-if="!isPanelOnly && !isTile"
        name="flow"
      >
        <template #title>
          <span class="collapse-title">
            4 · 流动
            <HelpTip :content="flowHelp" />
          </span>
        </template>
        <div class="ops">
          <el-button
            type="primary"
            size="small"
            style="flex: 1"
            @click="project.openFlowConfig()"
          >
            {{ flowLink ? '流动配置…' : '添加流动效果…' }}
          </el-button>
        </div>
        <div v-if="flowLink" class="summary-list summary-edit">
          <div class="summary-item">
            <span>变量</span>
            <el-select
              size="small"
              filterable
              placeholder="选择变量"
              popper-class="scada-select-dropdown"
              :model-value="flowLink.tagId || ''"
              @update:model-value="setFlowTagFromPanel"
            >
              <el-option
                v-for="item in tags.list"
                :key="item.meta.tagId"
                :label="formatTagOptionLabel(item.meta)"
                :value="item.meta.tagId"
              />
            </el-select>
          </div>
          <div class="summary-item">
            <span>基准速度</span>
            <div class="summary-speed">
              <el-input-number
                size="small"
                controls-position="right"
                :step="0.1"
                :model-value="flowLink.speed"
                @change="setFlowSpeedFromPanel"
              />
              <span class="unit">m/s</span>
            </div>
          </div>
          <div class="summary-item">
            <span>样式</span>
            <el-select
              size="small"
              popper-class="scada-select-dropdown"
              :model-value="flowStyleValue"
              @update:model-value="setFlowStyleFromPanel"
            >
              <el-option
                v-for="(label, key) in FLOW_STYLE_LABELS"
                :key="key"
                :label="label"
                :value="key"
              />
            </el-select>
          </div>
          <div class="summary-item">
            <span>颜色</span>
            <span class="swatch">
              <el-color-picker
                size="small"
                :model-value="flowLink.color || '#67e8f9'"
                @change="setFlowColorFromPanel"
              />
              {{ flowLink.color || '默认青' }}
            </span>
          </div>
        </div>
        <div v-if="flowLink" class="ops effect-delete">
          <el-button type="danger" plain size="small" style="flex: 1" @click="removeFlowFromPanel">
            删除流动效果
          </el-button>
        </div>
      </el-collapse-item>


      <el-collapse-item
        v-if="!isPanelOnly && !isTile"
        name="spin"
      >
        <template #title>
          <span class="collapse-title">
            5 · 持续旋转
            <HelpTip :content="spinHelp" />
          </span>
        </template>
        <div class="ops">
          <el-button
            type="primary"
            size="small"
            style="flex: 1"
            @click="project.openSpinConfig()"
          >
            {{ spinLink ? '持续旋转配置…' : '添加持续旋转…' }}
          </el-button>
        </div>
        <div v-if="spinLink" class="summary-list summary-edit">
          <div class="summary-item">
            <span>范围</span>
            <span>{{ spinLink.scope === 'parts' ? '零件自转' : '整模自转' }}</span>
          </div>
          <div class="summary-item">
            <span>轴</span>
            <span>{{ (spinLink.axis || 'y').toUpperCase() }}</span>
          </div>
          <div class="summary-item">
            <span>满速</span>
            <span>{{ spinLink.speed }} °/s</span>
          </div>
          <div v-if="spinLink.scope === 'parts'" class="summary-item">
            <span>零件</span>
            <span>{{ (spinLink.partNames || []).length ? (spinLink.partNames || []).join(', ') : '未选' }}</span>
          </div>
          <div
            v-for="(g, i) in spinExtraGroups"
            :key="g.id || 'sping' + i"
            class="summary-item"
          >
            <span>{{ '第 ' + (i + 2) + ' 组' }}</span>
            <span>
              {{ (g.axis || 'y').toUpperCase() }} · {{ g.speed }} °/s ·
              {{ (g.partNames || []).length ? (g.partNames || []).join(', ') : '未选' }}
            </span>
          </div>
        </div>
        <div v-if="spinLink" class="ops effect-delete">
          <el-button type="danger" plain size="small" style="flex: 1" @click="removeSpinFromPanel">
            删除持续旋转
          </el-button>
        </div>
      </el-collapse-item>
      <el-collapse-item name="animLink">
        <template #title>
          <span class="collapse-title">
            {{ isPanelOnly ? '6 · 动画连接' : '6 · 动画连接' }}
            <HelpTip content="位移、颜色、拖拽写、属性绑定、事件等均在此配置（与对话框为同一份数据）" />
          </span>
        </template>
        <div class="anim-summary">
          <el-button
            type="primary"
            size="small"
            style="width: 100%"
            @click="project.openAnimationConnection()"
          >
            动画连接…
          </el-button>
          <div v-if="animLinks.length" class="summary-list">
            <div v-for="l in animLinks" :key="l.id" class="summary-item">
              <span>{{ animationLinkTypeLabel(l.type, '3d') }}</span>
              <el-tag size="small" :type="l.enabled ? 'success' : 'info'">
                {{ l.enabled ? '已激活' : '未激活' }}
              </el-tag>
            </div>
          </div>
        </div>
      </el-collapse-item>
    </el-collapse>
  </div>
  <div v-else-if="multiCount > 0" class="empty">
    选中对象未找到，请再点一次模型
  </div>
  <div v-else class="prop3d scene-edit">
    <div class="panel-title">
      编辑场景
      <HelpTip content="未选中模型时，按分类编辑本页场景（随工程保存）" />
    </div>

    <el-collapse v-model="sceneCollapse" class="scene-collapse">
      <el-collapse-item name="env">
        <template #title>
          <span class="collapse-title">
            1 · 环境
            <HelpTip content="背景色与整体明暗" />
          </span>
        </template>
        <label class="row">
          <span>背景色</span>
          <el-color-picker
            size="small"
            :model-value="scenePres.background"
            @update:model-value="(v: string | null) => patchPresentation({ background: v || DEFAULT_PAGE3D_PRESENTATION.background })"
          />
        </label>
        <label class="row">
          <span>背景模式</span>
          <el-select
            size="small"
            :model-value="scenePres.backgroundMode"
            @update:model-value="(v: string) => patchPresentation({ backgroundMode: v === 'hemi' ? 'hemi' : 'color' })"
          >
            <el-option label="纯色" value="color" />
            <el-option label="天空感" value="hemi" />
          </el-select>
        </label>
        <label class="row">
          <span>环境亮度</span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="2"
            :step="0.05"
            :model-value="scenePres.environmentIntensity"
            @update:model-value="(v: number | number[]) => patchPresentation({ environmentIntensity: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="2"
            :step="0.05"
            controls-position="right"
            :model-value="scenePres.environmentIntensity"
            @update:model-value="(v: number | undefined) => patchPresentation({ environmentIntensity: Number(v) || 0 })"
          />
        </label>
        <label class="row">
          <span>环境光</span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="2"
            :step="0.05"
            :model-value="scenePres.ambientIntensity"
            @update:model-value="(v: number | number[]) => patchPresentation({ ambientIntensity: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="2"
            :step="0.05"
            controls-position="right"
            :model-value="scenePres.ambientIntensity"
            @update:model-value="(v: number | undefined) => patchPresentation({ ambientIntensity: Number(v) || 0 })"
          />
        </label>
      </el-collapse-item>

      <el-collapse-item name="ground">
        <template #title>
          <span class="collapse-title">
            2 · 地面
            <HelpTip content="页面级地面是一张平面加材质，不是模型，不计入模型加载进度。可用位置 X/Z 和旋转 Y 把整块地面对齐到设备；大地面不可点选，请用数值调节。" />
          </span>
        </template>
        <GroundSurfaceFields
          show-enabled
          show-size
          show-placement
          :enabled="page3d?.ground?.enabled === true"
          :model-value="page3d?.ground"
          :image-resources="imageResources"
          @update:enabled="(v: boolean) => project.updatePage3dGround({ enabled: v })"
          @update:model-value="patchPageGround"
          @upload="uploadPageGroundTexture"
        />
      </el-collapse-item>

      <el-collapse-item name="grid">
        <template #title>
          <span class="collapse-title">
            3 · 网格
            <HelpTip content="辅助网格叠在地面之上，不挡住点选设备。半透明阴影接收面在未开启地面时使用。" />
          </span>
        </template>
        <label class="row">
          <span>显示网格</span>
          <el-checkbox
            :model-value="scenePres.gridVisible"
            @update:model-value="(v: boolean | string | number) => patchPresentation({ gridVisible: Boolean(v) })"
          />
        </label>
        <label class="row">
          <span>
            网格范围
            <HelpTip content="边长，单位米。每格 1 米。加减改变地面铺多大。" />
          </span>
          <el-input-number
            size="small"
            :min="4"
            :max="400"
            :step="2"
            :disabled="!scenePres.gridVisible"
            controls-position="right"
            :model-value="scenePres.gridSize"
            @update:model-value="(v: number | undefined) => patchPresentation({ gridSize: Number(v) || 20 })"
          />
        </label>
        <div class="pair">
          <label>
            <span>主线颜色</span>
            <el-color-picker
              size="small"
              :disabled="!scenePres.gridVisible"
              :model-value="scenePres.gridColor"
              @update:model-value="(v: string | null) => patchPresentation({ gridColor: v || DEFAULT_PAGE3D_PRESENTATION.gridColor })"
            />
          </label>
          <label>
            <span>次线颜色</span>
            <el-color-picker
              size="small"
              :disabled="!scenePres.gridVisible"
              :model-value="scenePres.gridDivisionColor"
              @update:model-value="(v: string | null) => patchPresentation({ gridDivisionColor: v || DEFAULT_PAGE3D_PRESENTATION.gridDivisionColor })"
            />
          </label>
        </div>
        <label class="row">
          <span>
            地面不透明度
            <HelpTip content="未开启页面地面时，半透明阴影接收面的透明度。开启页面地面后由地面材质接收阴影，此项不生效。" />
          </span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="page3d?.ground?.enabled === true"
            :model-value="scenePres.groundOpacity"
            @update:model-value="(v: number | number[]) => patchPresentation({ groundOpacity: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="1"
            :step="0.01"
            :disabled="page3d?.ground?.enabled === true"
            controls-position="right"
            :model-value="scenePres.groundOpacity"
            @update:model-value="(v: number | undefined) => patchPresentation({ groundOpacity: Number(v) || 0 })"
          />
        </label>
      </el-collapse-item>

      <el-collapse-item name="sun">
        <template #title>
          <span class="collapse-title">
            4 · 阳光与阴影
            <HelpTip content="平行光方向、亮度与阴影质量" />
          </span>
        </template>
        <div class="flag-line">
          <el-checkbox
            :model-value="scenePres.sunEnabled"
            @update:model-value="(v: boolean | string | number) => patchPresentation({ sunEnabled: Boolean(v) })"
          >
            开启太阳光
          </el-checkbox>
          <el-checkbox
            :model-value="scenePres.shadowsEnabled"
            :disabled="!scenePres.sunEnabled"
            @update:model-value="(v: boolean | string | number) => patchPresentation({ shadowsEnabled: Boolean(v) })"
          >
            产生阴影
          </el-checkbox>
        </div>
        <label class="row">
          <span>阳光亮度</span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="3"
            :step="0.05"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunIntensity"
            @update:model-value="(v: number | number[]) => patchPresentation({ sunIntensity: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="3"
            :step="0.05"
            controls-position="right"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunIntensity"
            @update:model-value="(v: number | undefined) => patchPresentation({ sunIntensity: Number(v) || 0 })"
          />
        </label>
        <label class="row">
          <span>水平角 (°)</span>
          <el-slider
            class="scene-slider"
            :min="0"
            :max="360"
            :step="1"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunAzimuthDeg"
            @update:model-value="(v: number | number[]) => patchPresentation({ sunAzimuthDeg: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="0"
            :max="360"
            :step="1"
            controls-position="right"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunAzimuthDeg"
            @update:model-value="(v: number | undefined) => patchPresentation({ sunAzimuthDeg: Number(v) || 0 })"
          />
        </label>
        <label class="row">
          <span>高度角 (°)</span>
          <el-slider
            class="scene-slider"
            :min="1"
            :max="89"
            :step="1"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunElevationDeg"
            @update:model-value="(v: number | number[]) => patchPresentation({ sunElevationDeg: Number(v) })"
          />
          <el-input-number
            size="small"
            :min="1"
            :max="89"
            :step="1"
            controls-position="right"
            :disabled="!scenePres.sunEnabled"
            :model-value="scenePres.sunElevationDeg"
            @update:model-value="(v: number | undefined) => patchPresentation({ sunElevationDeg: Number(v) || 55 })"
          />
        </label>
        <div class="pair">
          <label>
            <span>阴影质量</span>
            <el-select
              size="small"
              :disabled="!scenePres.sunEnabled || !scenePres.shadowsEnabled"
              :model-value="scenePres.shadowMapSize"
              @update:model-value="(v: number) => patchPresentation({ shadowMapSize: v })"
            >
              <el-option label="低 (512)" :value="512" />
              <el-option label="中 (1024)" :value="1024" />
              <el-option label="高 (2048)" :value="2048" />
              <el-option label="极高 (4096)" :value="4096" />
            </el-select>
          </label>
          <label>
            <span>阴影偏移</span>
            <el-input-number
              size="small"
              :step="0.0001"
              :disabled="!scenePres.sunEnabled || !scenePres.shadowsEnabled"
              controls-position="right"
              :model-value="scenePres.shadowBias"
              @update:model-value="(v: number | undefined) => patchPresentation({ shadowBias: Number(v) || 0 })"
            />
          </label>
        </div>
      </el-collapse-item>

      <el-collapse-item name="camera">
        <template #title>
          <span class="collapse-title">
            5 · 相机
            <HelpTip content="默认视角与运行时操作限位" />
          </span>
        </template>
        <div class="cam-readout">
          <template v-if="page3d?.camera">
            <div>
              位置
              <code>
                {{ formatCam(page3d.camera.position[0]) }},
                {{ formatCam(page3d.camera.position[1]) }},
                {{ formatCam(page3d.camera.position[2]) }}
              </code>
            </div>
            <div>
              目标
              <code>
                {{ formatCam(page3d.camera.target[0]) }},
                {{ formatCam(page3d.camera.target[1]) }},
                {{ formatCam(page3d.camera.target[2]) }}
              </code>
            </div>
          </template>
          <p v-else class="scene-hint">尚未保存默认视角</p>
        </div>
        <div class="ops">
          <el-button size="small" type="primary" @click="captureDefaultCamera">设为默认视角</el-button>
          <el-button size="small" @click="applyDefaultCamera">恢复默认视角</el-button>
        </div>
        <div class="sub-label">距离限位</div>
        <div class="pair">
          <label>
            <span>最小</span>
            <el-input-number
              size="small"
              :min="0.05"
              :max="scenePres.cameraMaxDistance - 0.1"
              :step="0.1"
              controls-position="right"
              :model-value="scenePres.cameraMinDistance"
              @update:model-value="(v: number | undefined) => patchPresentation({ cameraMinDistance: Number(v) || 0.5 })"
            />
          </label>
          <label>
            <span>最大</span>
            <el-input-number
              size="small"
              :min="scenePres.cameraMinDistance + 0.1"
              :max="10000"
              :step="10"
              controls-position="right"
              :model-value="scenePres.cameraMaxDistance"
              @update:model-value="(v: number | undefined) => patchPresentation({ cameraMaxDistance: Number(v) || 500 })"
            />
          </label>
        </div>
        <div class="sub-label">
          俯仰限位
          <HelpTip content="0°=顶视，90°≈平视；上限建议 ≤89，避免钻到地面下。" />
        </div>
        <div class="pair">
          <label>
            <span>下限 (°)</span>
            <el-input-number
              size="small"
              :min="0"
              :max="178"
              :step="1"
              controls-position="right"
              :model-value="scenePres.cameraMinPolarDeg"
              @update:model-value="(v: number | undefined) => patchPresentation({ cameraMinPolarDeg: Number(v) ?? 5 })"
            />
          </label>
          <label>
            <span>上限 (°)</span>
            <el-input-number
              size="small"
              :min="1"
              :max="180"
              :step="1"
              controls-position="right"
              :model-value="scenePres.cameraMaxPolarDeg"
              @update:model-value="(v: number | undefined) => patchPresentation({ cameraMaxPolarDeg: Number(v) ?? 89 })"
            />
          </label>
        </div>
        <div class="sub-label">
          旋转
          <HelpTip content="1 为默认。越大，左键同样拖动转过的角度越大。" />
        </div>
        <label class="row">
          <span>灵敏度</span>
          <el-input-number
            size="small"
            :min="0.1"
            :max="5"
            :step="0.1"
            :precision="1"
            controls-position="right"
            :model-value="scenePres.cameraRotateSpeed"
            @change="(v: number | undefined) => patchPresentation({ cameraRotateSpeed: Number(v) || 1 })"
          />
        </label>
      </el-collapse-item>
    </el-collapse>

    <div class="ops">
      <el-button size="small" plain @click="resetPresentationDefaults">恢复全部观感默认值</el-button>
    </div>
  </div>
</template>

<style scoped>
.prop3d {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.panel-title {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--scada-muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.multi-hint {
  margin: 0;
  font-size: 11px;
  color: var(--scada-muted);
  line-height: 1.4;
}

.row {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

label {
  display: grid;
  grid-template-columns: 48px 1fr;
  gap: 8px;
  align-items: center;
  font-size: 12px;
  color: var(--scada-muted);
}

.xyz {
  display: grid;
  grid-template-columns: 1fr 1fr 1fr;
  gap: 6px;
}

.xyz.panel-size {
  grid-template-columns: 1fr 1fr;
}

.xyz.liquid-range {
  grid-template-columns: 1fr 1fr;
}

.xyz.panel-size > label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--scada-muted);
}

.xyz :deep(.el-input-number) {
  width: 100%;
}

.ops {
  display: flex;
  gap: 8px;
}

.effect-delete {
  margin-top: 8px;
}

.anim-summary {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 4px;
}

.summary-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.summary-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12px;
  padding: 6px 8px;
  border-radius: 4px;
  background: #12151c;
  border: 1px solid var(--scada-border);
}

.summary-item > span:last-child {
  color: var(--scada-text);
}

.summary-item .swatch {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.summary-edit .summary-item > span:first-child {
  flex: 0 0 auto;
  margin-right: 8px;
  color: var(--scada-muted);
}

.summary-edit .summary-item > :deep(.el-select) {
  flex: 1 1 auto;
  min-width: 0;
}

.summary-range,
.summary-speed {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
  justify-content: flex-end;
}

.summary-range :deep(.el-input-number),
.summary-speed :deep(.el-input-number) {
  flex: 1 1 0;
  min-width: 0;
  width: auto;
}

.summary-speed :deep(.el-input-number) {
  flex: 0 1 110px;
}

.summary-range .range-sep,
.summary-speed .unit {
  color: var(--scada-muted);
  flex: 0 0 auto;
}

.summary-item .swatch i {
  width: 12px;
  height: 12px;
  border-radius: 3px;
  border: 1px solid var(--scada-border);
  display: inline-block;
}

.empty {
  font-size: 12px;
  color: var(--scada-muted);
}

.scene-hint {
  margin: 0 0 4px;
  font-size: 11px;
  color: var(--scada-muted);
  line-height: 1.4;
}

.scene-slider {
  flex: 1;
  min-width: 0;
  margin: 0 8px;
}

.cam-readout {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--scada-muted);
}

.cam-readout code {
  color: #e2e8f0;
  font-size: 11px;
}

.scene-edit .row {
  gap: 8px;
}

.scene-edit .row > span:first-child {
  flex: 0 0 72px;
  width: 72px;
}

.scene-edit .row :deep(.el-input-number) {
  width: 96px;
  flex-shrink: 0;
}

.scene-edit .row :deep(.el-select) {
  width: 140px;
}

.scene-edit .pair {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}

.scene-edit .pair > label {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
}

.scene-edit .pair :deep(.el-input-number),
.scene-edit .pair :deep(.el-select) {
  width: 100%;
}

.scene-edit .flag-line,
.object-edit .flag-line {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  gap: 8px 12px;
}

.scene-edit .flag-line :deep(.el-checkbox),
.object-edit .flag-line :deep(.el-checkbox) {
  display: inline-flex;
  grid-template-columns: none;
  gap: 0;
  width: auto;
  margin-right: 0;
}

.object-edit .flag-line > label {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 6px;
  width: auto;
}

.scene-collapse {
  border: none;
  --el-collapse-header-height: 36px;
}

.scene-collapse :deep(.el-collapse-item__header) {
  background: transparent;
  color: var(--scada-text);
  font-size: 12px;
  font-weight: 600;
  border-bottom-color: var(--scada-border);
  letter-spacing: 0.02em;
}

.scene-collapse :deep(.el-collapse-item__wrap) {
  background: transparent;
  border-bottom-color: var(--scada-border);
}

.scene-collapse :deep(.el-collapse-item__content) {
  padding: 8px 0 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.section-hint {
  margin: 0 0 2px;
}

.collapse-title {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.sub-label {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--scada-muted);
  letter-spacing: 0.04em;
}

.scale-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.scale-lock {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--scada-muted);
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
}

.scale-lock-box {
  width: 12px;
  height: 12px;
  box-sizing: border-box;
  border: 1px solid var(--scada-border);
  border-radius: 2px;
  position: relative;
  flex: 0 0 12px;
}

.scale-lock.on {
  color: var(--scada-accent);
}

.scale-lock.on .scale-lock-box {
  border-color: var(--scada-accent);
  background: var(--scada-accent);
}

.scale-lock.on .scale-lock-box::after {
  content: '';
  position: absolute;
  left: 3px;
  top: 1px;
  width: 3px;
  height: 6px;
  border: solid #fff;
  border-width: 0 1.5px 1.5px 0;
  transform: rotate(45deg);
}

.scale-lock:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.object-edit .row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.object-edit .row > span:first-child {
  flex: 0 0 56px;
  width: 56px;
  font-size: 12px;
  color: var(--scada-muted);
}

.object-edit .row :deep(.el-input) {
  flex: 1;
  min-width: 0;
}

.hidden-file {
  display: none;
}
</style>
