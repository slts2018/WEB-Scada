import type { GroundPreset, GroundSurfaceConfig, Page3DGround } from '../types/project'
import type { Object3DNode } from '../types/project'

export const GROUND_PRESET_OPTIONS: Array<{ value: GroundPreset; label: string }> = [
  { value: 'grass', label: '草地' },
  { value: 'concrete', label: '水泥地面' },
  { value: 'epoxy', label: '环氧地坪' },
  { value: 'tiles', label: '地砖' },
  { value: 'asphalt', label: '沥青' },
  { value: 'custom', label: '自定义贴图' },
]

/** 页面地面默认关闭，避免旧工程或新空页突然铺上一大块地面。 */
export const DEFAULT_PAGE_GROUND_ENABLED = false

/** 与现有阴影接收面默认 40 米一致，作为打开地面时的合理车间尺度。 */
export const DEFAULT_GROUND_SIZE_M = 40

/** 可拼接板块默认 4×4 米，便于靠齐拼铺。 */
export const DEFAULT_GROUND_TILE_SIZE_M = 4

/** 板块略高于页面地面，重叠时仍能看见板块，高度差可忽略。 */
export const PAGE_GROUND_Y = 0
export const GROUND_TILE_Y = 0.001
/** 设计网格叠在地面之上，避免与地面 z-fighting。 */
export const DESIGN_GRID_Y = 0.012

export const GROUND_PRESET_DEFAULTS: Record<
  Exclude<GroundPreset, 'custom'>,
  { color: string; repeat: number; roughness: number; metalness: number; clearcoat: number; clearcoatRoughness: number }
> = {
  grass: {
    color: '#4d7a3e',
    // 一张程序贴图约覆盖 2 米：40 m 地面约 20 次重复，4 m 板块约 2 次，能看出草丛
    repeat: 0.5,
    roughness: 0.95,
    metalness: 0,
    clearcoat: 0,
    clearcoatRoughness: 1,
  },
  concrete: {
    color: '#9a9b98',
    // 一张约 2.2 米，骨料在 4 m 板块和 40 m 地面上都清晰
    repeat: 0.45,
    roughness: 0.86,
    metalness: 0.02,
    clearcoat: 0,
    clearcoatRoughness: 1,
  },
  // 环氧：可调颜色 + 明显清漆反光，这是「像不像」的关键
  epoxy: {
    color: '#3d6b86',
    // 大尺度轻微色晕，避免看成水泥噪点
    repeat: 0.12,
    roughness: 0.1,
    metalness: 0.06,
    clearcoat: 1,
    clearcoatRoughness: 0.05,
  },
  tiles: {
    color: '#c5c0b5',
    // 贴图内 4×4 块、每块约 0.6 m，缝线在 4 m 板块上也很明显
    repeat: 0.4,
    roughness: 0.48,
    metalness: 0.02,
    clearcoat: 0.18,
    clearcoatRoughness: 0.28,
  },
  asphalt: {
    color: '#2c2d30',
    repeat: 0.55,
    roughness: 0.92,
    metalness: 0,
    clearcoat: 0,
    clearcoatRoughness: 1,
  },
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, n))
}

function finiteOr(n: number | undefined, fallback: number) {
  return n != null && Number.isFinite(n) ? n : fallback
}

export function isGroundPreset(v: unknown): v is GroundPreset {
  return (
    v === 'grass' ||
    v === 'concrete' ||
    v === 'epoxy' ||
    v === 'tiles' ||
    v === 'asphalt' ||
    v === 'custom'
  )
}

export function resolveGroundPreset(v?: string | null): GroundPreset {
  return isGroundPreset(v) ? v : 'concrete'
}

/** 对象是否为可拼接地面板块（非模型）。 */
export function isGroundTile(node: Pick<Object3DNode, 'ground' | 'modelResourceId'> | null | undefined): boolean {
  return Boolean(node?.ground) && !node?.modelResourceId
}

export type ResolvedGroundSurface = {
  preset: GroundPreset
  sizeX: number
  sizeZ: number
  repeat: number
  color: string
  roughness: number
  metalness: number
  clearcoat: number
  clearcoatRoughness: number
  textureResourceId?: string
  receiveShadow: boolean
}

export function resolveGroundSurface(
  partial?: GroundSurfaceConfig | null,
  opts?: { defaultSize?: number },
): ResolvedGroundSurface {
  const preset = resolveGroundPreset(partial?.preset)
  const builtIn = preset === 'custom' ? GROUND_PRESET_DEFAULTS.concrete : GROUND_PRESET_DEFAULTS[preset]
  const defaultSize = opts?.defaultSize ?? DEFAULT_GROUND_SIZE_M
  const sizeX = clamp(finiteOr(partial?.sizeX, defaultSize), 0.2, 2000)
  const sizeZ = clamp(finiteOr(partial?.sizeZ, defaultSize), 0.2, 2000)
  const color = partial?.color?.trim() || builtIn.color
  return {
    preset,
    sizeX,
    sizeZ,
    repeat: clamp(finiteOr(partial?.repeat, builtIn.repeat), 0.01, 20),
    color,
    roughness: clamp(finiteOr(partial?.roughness, builtIn.roughness), 0, 1),
    metalness: clamp(finiteOr(partial?.metalness, builtIn.metalness), 0, 1),
    clearcoat: clamp(finiteOr(partial?.clearcoat, builtIn.clearcoat), 0, 1),
    clearcoatRoughness: clamp(finiteOr(partial?.clearcoatRoughness, builtIn.clearcoatRoughness), 0, 1),
    textureResourceId: partial?.textureResourceId?.trim() || undefined,
    receiveShadow: partial?.receiveShadow !== false,
  }
}

export type ResolvedPage3DGround = ResolvedGroundSurface & {
  enabled: boolean
  positionX: number
  positionZ: number
  rotationY: number
}

/** 旧工程没有 ground 字段，或 enabled 不为 true，都不显示页面地面。位置缺省视为原点、不旋转。 */
export function resolvePage3DGround(partial?: Page3DGround | null): ResolvedPage3DGround {
  const surface = resolveGroundSurface(partial, { defaultSize: DEFAULT_GROUND_SIZE_M })
  return {
    ...surface,
    enabled: partial?.enabled === true,
    positionX: clamp(finiteOr(partial?.positionX, 0), -5000, 5000),
    positionZ: clamp(finiteOr(partial?.positionZ, 0), -5000, 5000),
    rotationY: clamp(finiteOr(partial?.rotationY, 0), -3600, 3600),
  }
}

export function defaultGroundTileConfig(): GroundSurfaceConfig {
  return {
    preset: 'concrete',
    sizeX: DEFAULT_GROUND_TILE_SIZE_M,
    sizeZ: DEFAULT_GROUND_TILE_SIZE_M,
    receiveShadow: true,
  }
}

/** 将板块变换限制为贴地：Y 固定、保持水平（只允许绕 Y 旋转）。 */
export function pinGroundTileTransform(transform: {
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
}): {
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
} {
  const sx = Math.max(0.001, Math.abs(transform.scale[0] || 1))
  const sz = Math.max(0.001, Math.abs(transform.scale[2] || 1))
  return {
    position: [transform.position[0], GROUND_TILE_Y, transform.position[2]],
    rotation: [0, transform.rotation[1], 0],
    scale: [sx, 1, sz],
  }
}
