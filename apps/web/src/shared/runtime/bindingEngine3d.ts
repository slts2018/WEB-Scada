import type {
  AnimationLink,
  AnimationLinkFlow,
  AnimationLinkSpin,
  Object3DNode,
  Page2D,
  Page3D,
  TagValue,
  Transform3D,
} from '@web-scada/core'
import { walkObject3dTree } from '@/shared/project/object3dTree'
import { clonePlain } from '@/shared/utils/clonePlain'
import { collectPageTagIds } from '@/shared/runtime/bindingEngine'
import { resolveLiquidLevelFraction } from '@web-scada/core'

/** 管道流动的运行态参数 */
export interface ResolvedFlow {
  /** 速度系数（变量量程映射结果；0 = 停流） */
  factor: number
  /** 满速速度（米/秒，带符号） */
  speed: number
  stripe?: number
  color?: string
  duty?: number
  axis: 'auto' | 'x' | 'y' | 'z'
  /** skin（默认）= 贴皮箭头（管壁两侧）；ribbon = 浮空平面；chevron = 发光斜箭；arrow = 锥形；stripe = 条纹 */
  style: 'skin' | 'ribbon' | 'chevron' | 'arrow' | 'stripe'
  /** 横向张开 0.3~1（1 = 整圈包裹） */
  width: number
  /** 斜箭粗细 0.06~0.5 */
  thick: number
  /** 浮空箭头长度（米，缺省自动） */
  size?: number
  /** 浮空箭头不透明度（缺省 0.85） */
  alpha?: number
  /** 光晕强度 0~1（缺省 0 = 纯色，不要光晕） */
  glow: number
}

/** 持续旋转的运行态参数 */
export interface ResolvedSpin {
  /** 速度系数（变量量程映射结果；0 = 停止） */
  factor: number
  /** 满速角速度（度/秒，带符号） */
  speed: number
  scope: 'object' | 'parts'
  axis: 'x' | 'y' | 'z'
  partNames: string[]
}

/** 解析持续旋转连接：变量 → 角速度系数（变量缺失/坏质量/值为 0 = 停止） */
export function resolveObject3DSpin(
  object: Pick<Object3DNode, 'animationLinks'>,
  getTag: (tagId: string) => TagValue | undefined,
): ResolvedSpin | null {
  const link = (object.animationLinks ?? []).find(
    (l): l is AnimationLinkSpin => l.type === 'spin' && l.enabled,
  )
  if (!link) return null
  return resolveSpinParams(link, getTag)
}

/** 单组参数（连接自身或附加组） → 运行态 */
function resolveSpinParams(
  link: {
    tagId: string
    inMin: number
    inMax: number
    outMin: number
    outMax: number
    speed: number
    axis?: 'x' | 'y' | 'z'
    scope?: 'object' | 'parts'
    partNames?: string[]
  },
  getTag: (tagId: string) => TagValue | undefined,
): ResolvedSpin {
  const tag = getTag(link.tagId)
  const n = tag ? asNumber(tag.value) : null
  const bad = !tag || tag.quality === 'Bad' || tag.quality === 'Offline'
  let factor = 0
  if (n !== null && !bad && n !== 0) {
    if (Number(link.outMin) < 0) {
      // 开正负控向：方向只看正负号；转速按 |变量| 相对量程尺度（|inMin|、|inMax| 中较大者）
      const scale = Math.max(Math.abs(Number(link.inMin) || 0), Math.abs(Number(link.inMax) || 0))
      const mag = scale > 0 ? Math.min(1, Math.abs(n) / scale) : 1
      factor = n < 0 ? -mag : mag
    } else if (n > 0) {
      // 未开正负控向：正值按量程比例；负值只停
      factor = mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
    }
  }
  const scope = link.scope === 'parts' ? 'parts' : 'object'
  const axis = link.axis === 'x' || link.axis === 'z' ? link.axis : 'y'
  const partNames = Array.isArray(link.partNames)
    ? link.partNames.map((p) => String(p || '').trim()).filter(Boolean)
    : []
  return {
    factor,
    speed: Number(link.speed) || 0,
    scope,
    axis,
    partNames,
  }
}

/**
 * 解析全部持续旋转组：第 1 组 = 连接自身（可为整模或零件），其后为 link.groups 里的零件组。
 * 无启用的 spin 连接时返回 null。
 */
export function resolveObject3DSpinGroups(
  object: Pick<Object3DNode, 'animationLinks'>,
  getTag: (tagId: string) => TagValue | undefined,
): ResolvedSpin[] | null {
  const link = (object.animationLinks ?? []).find(
    (l): l is AnimationLinkSpin => l.type === 'spin' && l.enabled,
  )
  if (!link) return null
  const out: ResolvedSpin[] = [resolveSpinParams(link, getTag)]
  if (Array.isArray(link.groups)) {
    for (const g of link.groups) {
      if (!g || g.enabled === false) continue
      out.push(resolveSpinParams({ ...g, scope: 'parts' }, getTag))
    }
  }
  return out
}

/** 解析流动连接：变量 → 速度系数（变量缺失/坏质量 = 停流） */
export function resolveObject3DFlow(
  object: Pick<Object3DNode, 'animationLinks'>,
  getTag: (tagId: string) => TagValue | undefined,
): ResolvedFlow | null {
  const link = (object.animationLinks ?? []).find(
    (l): l is AnimationLinkFlow => l.type === 'flow' && l.enabled,
  )
  if (!link) return null
  const tag = getTag(link.tagId)
  const n = tag ? asNumber(tag.value) : null
  const bad = !tag || tag.quality === 'Bad' || tag.quality === 'Offline'
  let factor = n === null || bad ? 0 : mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
  // 未开「用变量正负控制方向」时 outMin>=0：负值只表示停止，不把负输入线性映射成正向中间系数。
  // 值为 0 同样停流（输入量程跨过 0 时线性映射会把 0 算成中间值）。
  if (n !== null && (n === 0 || (Number(link.outMin) >= 0 && n < 0))) factor = 0
  return {
    factor,
    speed: Number(link.speed) || 0,
    stripe: link.stripe,
    color: link.color,
    duty: link.duty,
    axis: link.axis ?? 'auto',
    style:
      link.style === 'stripe'
        ? 'stripe'
        : link.style === 'arrow'
          ? 'arrow'
          : link.style === 'chevron'
            ? 'chevron'
            : link.style === 'ribbon'
              ? 'ribbon'
              : 'skin',
    width: Math.min(1, Math.max(0.3, Number(link.width) || 1)),
    thick: Math.min(0.5, Math.max(0.06, Number(link.thick) || 0.22)),
    size: link.size,
    alpha: link.alpha,
    glow: Math.min(1, Math.max(0, Number(link.glow) || 0)),
  }
}

export interface ResolvedObject3D {
  object: Object3DNode
  blink: boolean
  /** 使能连接结果：false 时禁止运行端点击交互 */
  interactive: boolean
  quality: TagValue['quality'] | 'Good'
  /** 0~1 液位（液位层专用；null = 变量缺失/质量差 → 隐藏液体） */
  liquidLevel: number | null
  /** 管道流动参数（无流动连接 = null） */
  flow: ResolvedFlow | null
  /** 持续旋转参数（无旋转连接 = null） */
  spin: ResolvedSpin | null
  /**
   * 动画/绑定/质量是否主动改了颜色。
   * GLTF 模型仅在此为 true 时才允许整模染色，否则保留原材质。
   */
  colorTinted: boolean
}

function asNumber(v: TagValue['value']): number | null {
  if (typeof v === 'number') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (typeof v === 'string' && v !== '' && !Number.isNaN(Number(v))) return Number(v)
  return null
}

function mapRange(
  value: number,
  inMin: number,
  inMax: number,
  outMin: number,
  outMax: number,
): number {
  const span = inMax - inMin
  const t = span === 0 ? 0 : (value - inMin) / span
  const clamped = Math.min(1, Math.max(0, t))
  return outMin + clamped * (outMax - outMin)
}

function matchColorRange(
  value: TagValue['value'],
  range: {
    min?: number
    max?: number
    equals?: number | boolean | string
    notEquals?: boolean
    minExclusive?: boolean
    maxExclusive?: boolean
    color: string
    blink?: boolean
  },
): boolean {
  if (range.equals !== undefined) {
    const eq = value === range.equals
    return range.notEquals ? !eq : eq
  }
  const num = asNumber(value)
  if (num === null) return false
  if (range.min !== undefined) {
    if (range.minExclusive ? num <= range.min : num < range.min) return false
  }
  if (range.max !== undefined) {
    if (range.maxExclusive ? num >= range.max : num > range.max) return false
  }
  return range.min !== undefined || range.max !== undefined
}

/** 3D 支持的动画连接。辅色、百分比填充、数值/文本显示不在此列。 */
export const OBJECT3D_LINK_TYPES = [
  'hide',
  'colorFill',
  'colorStroke',
  'moveH',
  'moveV',
  'moveZ',
  'height',
  'width',
  'scaleZ',
  'rotX',
  'rotY',
  'rotZ',
  'dragH',
  'dragV',
  'dragZ',
  'valueIn',
  'digitalIn',
  'textIn',
  'enable',
  'flow',
  'spin',
] as const
export type Object3DLinkType = (typeof OBJECT3D_LINK_TYPES)[number]

export function isObject3DLinkType(type: AnimationLink['type']): type is Object3DLinkType {
  return (OBJECT3D_LINK_TYPES as readonly string[]).includes(type)
}

export function object3dHasInteractiveLinks(object: Object3DNode): boolean {
  return (object.animationLinks ?? []).some(
    (l) =>
      l.enabled &&
      (l.type === 'valueIn' ||
        l.type === 'digitalIn' ||
        l.type === 'textIn' ||
        l.type === 'dragH' ||
        l.type === 'dragV' ||
        l.type === 'dragZ'),
  )
}

function setAxis(transform: Transform3D, axis: 'position' | 'rotation' | 'scale', index: 0 | 1 | 2, value: number) {
  const next = [...transform[axis]] as [number, number, number]
  next[index] = value
  transform[axis] = next
}


type CachedObject3DVisual = {
  visible?: boolean
  position?: [number, number, number]
  rotation?: [number, number, number]
  scale?: [number, number, number]
  color?: string
  emissive?: string
  opacity?: number
  colorTinted?: boolean
  interactive?: boolean
}

const lastGoodObjectVisual = new Map<string, CachedObject3DVisual>()

function objectVisualKey(objectId: string, kind: string, type: string, tagId: string): string {
  return `${objectId}|${kind}|${type}|${tagId}`
}

function rememberObjectVisual(_object: Object3DNode, key: string, patch: CachedObject3DVisual, flags?: { colorTinted?: boolean; interactive?: boolean }) {
  lastGoodObjectVisual.set(key, {
    ...patch,
    colorTinted: flags?.colorTinted,
    interactive: flags?.interactive,
  })
}

function restoreObjectVisual(
  object: Object3DNode,
  key: string,
  flags?: { colorTinted: boolean; interactive: boolean },
) {
  const snap = lastGoodObjectVisual.get(key)
  if (!snap) return
  if (snap.visible !== undefined) object.visible = snap.visible
  if (snap.position) object.transform = { ...object.transform, position: [...snap.position] as [number, number, number] }
  if (snap.rotation) object.transform = { ...object.transform, rotation: [...snap.rotation] as [number, number, number] }
  if (snap.scale) object.transform = { ...object.transform, scale: [...snap.scale] as [number, number, number] }
  if (snap.color !== undefined || snap.emissive !== undefined || snap.opacity !== undefined) {
    object.style = {
      ...object.style,
      ...(snap.color !== undefined ? { color: snap.color } : {}),
      ...(snap.emissive !== undefined ? { emissive: snap.emissive } : {}),
      ...(snap.opacity !== undefined ? { opacity: snap.opacity } : {}),
    }
  }
  if (flags) {
    if (snap.colorTinted) flags.colorTinted = true
    if (snap.interactive !== undefined) flags.interactive = snap.interactive
  }
}

function applyObject3DLink(
  object: Object3DNode,
  link: AnimationLink,
  tag: TagValue | undefined,
  flags: { blink: boolean; interactive: boolean; colorTinted: boolean },
) {
  if (!link.enabled || !tag) return
  const visualKey = objectVisualKey(object.id, 'link', link.type, tag.tagId)
  const qualityBad = tag.quality === 'Bad' || tag.quality === 'Offline'
  if (qualityBad) {
    if (lastGoodObjectVisual.has(visualKey)) {
      restoreObjectVisual(object, visualKey, flags)
      return
    }
  }

  if (link.type === 'hide') {
    const show = link.trueShow ? Boolean(tag.value) : !Boolean(tag.value)
    object.visible = show
    rememberObjectVisual(object, visualKey, { visible: show })
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'colorFill') {
    for (const range of link.ranges) {
      if (!matchColorRange(tag.value, range)) continue
      object.style = { ...object.style, color: range.color }
      flags.colorTinted = true
      if (range.blink) flags.blink = true
      rememberObjectVisual(object, visualKey, { color: range.color }, flags)
      break
    }
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'colorStroke') {
    for (const range of link.ranges) {
      if (!matchColorRange(tag.value, range)) continue
      object.style = { ...object.style, emissive: range.color }
      flags.colorTinted = true
      if (range.blink) flags.blink = true
      rememberObjectVisual(object, visualKey, { emissive: range.color }, flags)
      break
    }
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'moveH' || link.type === 'moveV' || link.type === 'moveZ') {
    const n = asNumber(tag.value)
    if (n === null) return
    const mapped = mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
    const axisIndex = link.type === 'moveH' ? 0 : link.type === 'moveV' ? 1 : 2
    setAxis(object.transform, 'position', axisIndex, mapped)
    rememberObjectVisual(object, visualKey, { position: [...object.transform.position] as [number, number, number] })
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'rotX' || link.type === 'rotY' || link.type === 'rotZ') {
    const n = asNumber(tag.value)
    if (n === null) return
    const mapped = mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
    const axisIndex = link.type === 'rotX' ? 0 : link.type === 'rotY' ? 1 : 2
    setAxis(object.transform, 'rotation', axisIndex, mapped)
    rememberObjectVisual(object, visualKey, { rotation: [...object.transform.rotation] as [number, number, number] })
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  // 宽高 / 长度：映射到非均匀缩放；拖拽连接不在此写外观
  if (link.type === 'width' || link.type === 'height' || link.type === 'scaleZ') {
    const n = asNumber(tag.value)
    if (n === null) return
    const mapped = mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
    const axisIndex = link.type === 'width' ? 0 : link.type === 'height' ? 1 : 2
    setAxis(object.transform, 'scale', axisIndex, Math.max(1e-4, mapped))
    rememberObjectVisual(object, visualKey, { scale: [...object.transform.scale] as [number, number, number] })
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'dragH' || link.type === 'dragV' || link.type === 'dragZ') {
    // 与位移连接一样按变量更新姿态；正在拖拽的对象由场景跳过 applyVisual，避免互相覆盖
    const n = asNumber(tag.value)
    if (n === null) return
    const mapped = mapRange(n, link.inMin, link.inMax, link.outMin, link.outMax)
    const axisIndex = link.type === 'dragH' ? 0 : link.type === 'dragV' ? 1 : 2
    setAxis(object.transform, 'position', axisIndex, mapped)
    rememberObjectVisual(object, visualKey, { position: [...object.transform.position] as [number, number, number] })
    if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
    return
  }

  if (link.type === 'valueIn' || link.type === 'digitalIn' || link.type === 'textIn') {
    return
  }

  // 流动/持续旋转不改姿态/颜色，由渲染层按变量算速度
  if (link.type === 'flow') return
  if (link.type === 'spin') return

  if (link.type === 'enable') {
    const truthy = Boolean(tag.value)
    flags.interactive = link.trueEnable ? truthy : !truthy
    rememberObjectVisual(object, visualKey, {}, flags)
  }
  if (qualityBad && !lastGoodObjectVisual.has(visualKey)) lastGoodObjectVisual.set(visualKey, {})
}

/** 解析 3D 对象运行态外观（动画连接子集 + 属性绑定 + 旧动画） */
export function resolveObject3DVisual(
  source: Object3DNode,
  getTag: (tagId: string) => TagValue | undefined,
): ResolvedObject3D {
  const object = clonePlain(source) as Object3DNode
  const flags = { blink: false, interactive: true, colorTinted: false }
  /** 管道流动：变量 → 速度系数（缺省 1，用于设计端预览） */
  const resolvedFlow = resolveObject3DFlow(object, getTag)
  // 挂到克隆对象：applyVisual / flowFromRawNode 才能用映射后的系数（含负系数换向）
  ;(object as Object3DNode & { flow?: ResolvedFlow | null }).flow = resolvedFlow
  const resolvedSpin = resolveObject3DSpin(object, getTag)
  ;(object as Object3DNode & { spin?: ResolvedSpin | null }).spin = resolvedSpin
  const resolvedSpins = resolveObject3DSpinGroups(object, getTag)
  ;(object as Object3DNode & { spins?: ResolvedSpin[] | null }).spins = resolvedSpins
  let quality: ResolvedObject3D['quality'] = 'Good'

  for (const link of object.animationLinks ?? []) {
    if (!isObject3DLinkType(link.type)) continue
    const tag = getTag(link.tagId)
    if (tag && (tag.quality === 'Bad' || tag.quality === 'Offline' || tag.quality === 'Uncertain')) {
      quality = tag.quality
    }
    applyObject3DLink(object, link, tag, flags)
  }

  for (const binding of object.bindings ?? []) {
    const tag = getTag(binding.tagId)
    if (!tag) continue
    if (tag.quality === 'Bad' || tag.quality === 'Offline' || tag.quality === 'Uncertain') {
      quality = tag.quality
    }
    const bindKey = objectVisualKey(object.id, 'bind', binding.prop, tag.tagId)
    if (tag.quality === 'Bad' || tag.quality === 'Offline') {
      if (lastGoodObjectVisual.has(bindKey)) {
        restoreObjectVisual(object, bindKey, flags)
        continue
      }
    }

    switch (binding.prop) {
      case 'visible':
        object.visible = Boolean(tag.value)
        rememberObjectVisual(object, bindKey, { visible: object.visible })
        break
      case 'color':
      case 'fill':
        if (typeof tag.value === 'string') {
          object.style = { ...object.style, color: tag.value }
          flags.colorTinted = true
          rememberObjectVisual(object, bindKey, { color: tag.value }, flags)
        } else if (typeof tag.value === 'boolean') {
          const color = tag.value ? '#22c55e' : '#334155'
          object.style = { ...object.style, color }
          flags.colorTinted = true
          rememberObjectVisual(object, bindKey, { color }, flags)
        }
        break
      case 'opacity': {
        const n = asNumber(tag.value)
        if (n !== null) {
          object.style = { ...object.style, opacity: Math.min(1, Math.max(0, n)) }
          rememberObjectVisual(object, bindKey, { opacity: object.style?.opacity })
        }
        break
      }
      case 'x': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'position', 0, n)
          rememberObjectVisual(object, bindKey, { position: [...object.transform.position] as [number, number, number] })
        }
        break
      }
      case 'y': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'position', 1, n)
          rememberObjectVisual(object, bindKey, { position: [...object.transform.position] as [number, number, number] })
        }
        break
      }
      case 'z': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'position', 2, n)
          rememberObjectVisual(object, bindKey, { position: [...object.transform.position] as [number, number, number] })
        }
        break
      }
      case 'rotX': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'rotation', 0, n)
          rememberObjectVisual(object, bindKey, { rotation: [...object.transform.rotation] as [number, number, number] })
        }
        break
      }
      case 'rotation':
      case 'rotY': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'rotation', 1, n)
          rememberObjectVisual(object, bindKey, { rotation: [...object.transform.rotation] as [number, number, number] })
        }
        break
      }
      case 'rotZ': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'rotation', 2, n)
          rememberObjectVisual(object, bindKey, { rotation: [...object.transform.rotation] as [number, number, number] })
        }
        break
      }
      case 'scaleX': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'scale', 0, n)
          rememberObjectVisual(object, bindKey, { scale: [...object.transform.scale] as [number, number, number] })
        }
        break
      }
      case 'scaleY': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'scale', 1, n)
          rememberObjectVisual(object, bindKey, { scale: [...object.transform.scale] as [number, number, number] })
        }
        break
      }
      case 'scaleZ': {
        const n = asNumber(tag.value)
        if (n !== null) {
          setAxis(object.transform, 'scale', 2, n)
          rememberObjectVisual(object, bindKey, { scale: [...object.transform.scale] as [number, number, number] })
        }
        break
      }
      default:
        break
    }
    if ((tag.quality === 'Bad' || tag.quality === 'Offline') && !lastGoodObjectVisual.has(bindKey)) {
      lastGoodObjectVisual.set(bindKey, {})
    }
  }

  for (const rule of object.animations ?? []) {
    const tag = getTag(rule.tagId)
    if (!tag) continue
    if (rule.kind === 'state') {
      for (const range of rule.ranges) {
        const match = range.equals !== undefined ? tag.value === range.equals : true
        if (!match) continue
        if (range.apply.fill) {
          object.style = { ...object.style, color: String(range.apply.fill) }
          flags.colorTinted = true
        }
        if (range.apply.visible !== undefined) object.visible = Boolean(range.apply.visible)
        if (range.apply.opacity !== undefined) {
          object.style = { ...object.style, opacity: Number(range.apply.opacity) }
        }
        break
      }
    }
  }

  // 液位层：解析 0~1 液位；形状模式由裁剪面使用，图元模式用来兜空液位
  let liquidLevel: number | null = null
  if (object.liquid) {
    liquidLevel = resolveLiquidLevelFraction(object.liquid, getTag(object.liquid.tagId))
    object.liquid = { ...object.liquid, level: liquidLevel }
    // 液体永远按液体色渲染（模型副本默认不整模刷色，这里显式打开）
    flags.colorTinted = true
    if (liquidLevel === null) quality = 'Uncertain'
  }

  if (quality === 'Bad' || quality === 'Offline') {
    object.style = {
      ...object.style,
      opacity: Math.min(object.style?.opacity ?? 1, 0.4),
      color: '#ef4444',
    }
    flags.colorTinted = true
  }

  return {
    object,
    blink: flags.blink,
    interactive: flags.interactive,
    quality,
    liquidLevel,
    colorTinted: flags.colorTinted,
    flow: resolvedFlow,
    spin: resolvedSpin,
  }
}

function collectWidgetTagIdsInto(ids: Set<string>, widgets: { type?: string; bindings?: { tagId?: string }[]; animations?: { tagId?: string }[]; animationLinks?: { tagId?: string }[]; events?: { actions?: { type: string; tagId?: string }[] }[] }[]) {
  for (const w of widgets) {
    if (w.type === 'scene3d') continue
    for (const b of w.bindings ?? []) {
      if (b.tagId) ids.add(b.tagId)
    }
    for (const a of w.animations ?? []) {
      if (a.tagId) ids.add(a.tagId)
    }
    for (const link of w.animationLinks ?? []) {
      if (link.tagId) ids.add(link.tagId)
    }
    for (const e of w.events ?? []) {
      for (const action of e.actions ?? []) {
        if (action.type === 'writeTag' && action.tagId) ids.add(action.tagId)
      }
    }
  }
}

export function collectPage3DTagIds(
  page: Page3D,
  resolvePage2d?: (page2dId: string) => Page2D | null | undefined,
): string[] {
  const ids = new Set<string>()
  walkObject3dTree(page.objects, (obj) => {
    for (const b of obj.bindings ?? []) ids.add(b.tagId)
    for (const a of obj.animations ?? []) ids.add(a.tagId)
    for (const link of obj.animationLinks ?? []) ids.add(link.tagId)
    for (const link of obj.animationLinks ?? []) {
      if (link.type !== 'spin') continue
      for (const g of (link as AnimationLinkSpin).groups ?? []) if (g?.tagId) ids.add(g.tagId)
    }
    // 液位挂在罐体 children 的 liquid 上，不走 bindings/animationLinks。
    // walkObject3dTree 已递归子节点。流动主数据在 animationLinks；若对象上另有 flow.tagId 一并纳入。
    if (obj.liquid?.tagId) ids.add(obj.liquid.tagId)
    const flowTagId = (obj as Object3DNode & { flow?: { tagId?: string } | null }).flow?.tagId
    if (flowTagId) ids.add(flowTagId)
    for (const e of obj.events ?? []) {
      for (const action of e.actions) {
        if (action.type === 'writeTag') ids.add(action.tagId)
      }
    }
    const page2dId = obj.panel?.page2dId?.trim()
    if (page2dId && resolvePage2d) {
      const page2d = resolvePage2d(page2dId)
      if (page2d) {
        for (const id of collectPageTagIds(page2d)) ids.add(id)
        return
      }
    }
    const panelWidgets = obj.panel?.widgets
    if (panelWidgets?.length) {
      collectWidgetTagIdsInto(ids, panelWidgets)
    } else {
      for (const item of obj.panel?.items ?? []) {
        if (item.tagId) ids.add(item.tagId)
      }
    }
  })
  return [...ids]
}
