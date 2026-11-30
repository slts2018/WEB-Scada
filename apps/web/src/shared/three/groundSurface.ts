/**
 * 设计/运行共用：页面地面与可拼接板块的平面 + 材质。
 * 程序纹理不依赖工程文件；自定义贴图走工程资源 URL。
 */
import {
  CanvasTexture,
  Mesh,
  MeshPhysicalMaterial,
  PlaneGeometry,
  RepeatWrapping,
  SRGBColorSpace,
  Texture,
  TextureLoader,
  type Material,
} from 'three'
import type { GroundSurfaceConfig } from '@web-scada/core'
import {
  DEFAULT_GROUND_SIZE_M,
  DESIGN_GRID_Y,
  PAGE_GROUND_Y,
  resolveGroundSurface,
  type ResolvedGroundSurface,
} from '@web-scada/core'

const loader = new TextureLoader()
const proceduralCache = new Map<string, CanvasTexture>()

type GroundMeshUserData = {
  scadaGround: true
  scadaGroundSkipPick?: boolean
  scadaGroundTextures?: Texture[]
  scadaGroundCancel?: () => void
  scadaGroundSig?: string
}

function noise(x: number, y: number) {
  const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453
  return s - Math.floor(s)
}

function fbm(x: number, y: number) {
  return (
    noise(x, y) * 0.57 +
    noise(x * 2.13, y * 2.07) * 0.28 +
    noise(x * 4.21, y * 3.91) * 0.15
  )
}

function hexToRgb(hex: string): [number, number, number] {
  const s = hex.replace('#', '').trim()
  const n = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '0')
  const v = parseInt(n.slice(0, 6), 16)
  if (!Number.isFinite(v)) return [140, 141, 144]
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

function createProceduralTexture(preset: ResolvedGroundSurface['preset'], color: string): CanvasTexture {
  const key = `${preset}|${color}`
  const hit = proceduralCache.get(key)
  if (hit) return hit

  const size = 512
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    const tex = new CanvasTexture(canvas)
    return tex
  }
  const [br, bg, bb] = hexToRgb(color)
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      let r = br
      let g = bg
      let b = bb
      if (preset === 'grass') {
        const n = fbm(u * 18, v * 18)
        const clump = fbm(u * 6 + 3, v * 6 - 1)
        const t = (n - 0.5) * 54 + (clump - 0.5) * 28
        r = br + t * 0.45
        g = bg + t * 0.85
        b = bb + t * 0.25
      } else if (preset === 'concrete') {
        const n = fbm(u * 24, v * 24)
        const speck = noise(u * 90, v * 88)
        const t = (n - 0.5) * 36 + (speck > 0.92 ? -28 : speck < 0.06 ? 18 : 0)
        r = br + t
        g = bg + t
        b = bb + t * 0.95
      } else if (preset === 'epoxy') {
        const n = fbm(u * 4, v * 4)
        const t = (n - 0.5) * 10
        r = br + t
        g = bg + t
        b = bb + t
      } else if (preset === 'tiles') {
        const tiles = 8
        const grout = 0.06
        const fx = (u * tiles) % 1
        const fy = (v * tiles) % 1
        const isGrout = fx < grout || fy < grout || fx > 1 - grout * 0.3 || fy > 1 - grout * 0.3
        const ix = Math.floor(u * tiles)
        const iy = Math.floor(v * tiles)
        const shade = (noise(ix * 1.7, iy * 2.3) - 0.5) * 22
        if (isGrout) {
          r = br * 0.62
          g = bg * 0.62
          b = bb * 0.6
        } else {
          r = br + shade
          g = bg + shade
          b = bb + shade * 0.9
        }
      } else if (preset === 'asphalt') {
        const n = fbm(u * 30, v * 30)
        const stone = noise(u * 120, v * 118)
        const t = (n - 0.5) * 28 + (stone > 0.85 ? 22 : 0)
        r = br + t
        g = bg + t
        b = bb + t * 0.95
      } else {
        const n = fbm(u * 10, v * 10)
        const t = (n - 0.5) * 16
        r = br + t
        g = bg + t
        b = bb + t
      }
      const i = (y * size + x) * 4
      data[i] = Math.max(0, Math.min(255, r))
      data[i + 1] = Math.max(0, Math.min(255, g))
      data[i + 2] = Math.max(0, Math.min(255, b))
      data[i + 3] = 255
    }
  }
  ctx.putImageData(img, 0, 0)
  const tex = new CanvasTexture(canvas)
  tex.colorSpace = SRGBColorSpace
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.anisotropy = 8
  tex.needsUpdate = true
  proceduralCache.set(key, tex)
  return tex
}

function surfaceSig(cfg: ResolvedGroundSurface, width: number, depth: number, url?: string) {
  return [
    cfg.preset,
    cfg.color,
    cfg.repeat,
    cfg.roughness,
    cfg.metalness,
    cfg.clearcoat,
    cfg.clearcoatRoughness,
    cfg.receiveShadow ? 1 : 0,
    width.toFixed(3),
    depth.toFixed(3),
    url ?? cfg.textureResourceId ?? '',
  ].join('|')
}

function disposeOwnedTextures(mesh: Mesh) {
  const data = mesh.userData as GroundMeshUserData
  data.scadaGroundCancel?.()
  data.scadaGroundCancel = undefined
  // 程序纹理走缓存，不能随网格销毁
}

function makeMaterial(cfg: ResolvedGroundSurface, map?: Texture | null) {
  const mat = new MeshPhysicalMaterial({
    color: cfg.color,
    map: map ?? null,
    roughness: cfg.roughness,
    metalness: cfg.metalness,
    clearcoat: cfg.clearcoat,
    clearcoatRoughness: cfg.clearcoatRoughness,
    envMapIntensity: cfg.preset === 'epoxy' ? 1.25 : 0.7,
  })
  return mat
}

function setRepeat(tex: Texture, cfg: ResolvedGroundSurface, width: number, depth: number) {
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.repeat.set(Math.max(0.01, width * cfg.repeat), Math.max(0.01, depth * cfg.repeat))
  tex.needsUpdate = true
}

function applyMap(mesh: Mesh, cfg: ResolvedGroundSurface, width: number, depth: number, map: Texture) {
  setRepeat(map, cfg, width, depth)
  const prev = mesh.material as MeshPhysicalMaterial
  const next = makeMaterial(cfg, map)
  mesh.material = next
  prev.dispose()
}

export function createGroundPlaneMesh(opts?: { skipPick?: boolean }): Mesh {
  // 把水平旋转烘进几何，mesh.rotation 只承担绕 Y 的朝向。
  // 这样 scale=(宽, 1, 长) 与对象变换/手柄一致，不会变成一条细带或立起来。
  const geometry = new PlaneGeometry(1, 1)
  geometry.rotateX(-Math.PI / 2)
  const mesh = new Mesh(geometry, makeMaterial(resolveGroundSurface(null)))
  mesh.position.y = PAGE_GROUND_Y
  mesh.receiveShadow = true
  mesh.castShadow = false
  mesh.renderOrder = 0
  const data = mesh.userData as GroundMeshUserData
  data.scadaGround = true
  data.scadaGroundSkipPick = Boolean(opts?.skipPick)
  if (opts?.skipPick) {
    mesh.raycast = () => {}
  }
  return mesh
}

export function applyGroundSurfaceToMesh(
  mesh: Mesh,
  config: GroundSurfaceConfig | null | undefined,
  opts: {
    width: number
    depth: number
    y?: number
    resolveUrl?: (resourceId: string) => string | undefined
    onApplied?: () => void
    defaultSize?: number
    /** 页面地面写 scale；板块的 scale 由对象变换负责，这里只刷新材质/重复。 */
    setScale?: boolean
  },
) {
  const cfg = resolveGroundSurface(config, { defaultSize: opts.defaultSize ?? DEFAULT_GROUND_SIZE_M })
  const width = Math.max(0.2, opts.width)
  const depth = Math.max(0.2, opts.depth)
  const setScale = opts.setScale !== false
  const url =
    cfg.preset === 'custom' && cfg.textureResourceId && opts.resolveUrl
      ? opts.resolveUrl(cfg.textureResourceId)
      : undefined
  const sig = surfaceSig(cfg, width, depth, url)
  const data = mesh.userData as GroundMeshUserData
  if (data.scadaGroundSig === sig && mesh.visible) {
    if (setScale) mesh.scale.set(width, 1, depth)
    mesh.position.y = opts.y ?? mesh.position.y
    mesh.receiveShadow = cfg.receiveShadow
    return
  }

  data.scadaGroundCancel?.()
  data.scadaGroundCancel = undefined
  data.scadaGroundSig = sig

  if (setScale) mesh.scale.set(width, 1, depth)
  if (opts.y != null) mesh.position.y = opts.y
  mesh.receiveShadow = cfg.receiveShadow
  mesh.castShadow = false

  if (cfg.preset === 'custom' && url) {
    let cancelled = false
    data.scadaGroundCancel = () => {
      cancelled = true
    }
    const fallback = createProceduralTexture('concrete', cfg.color)
    applyMap(mesh, { ...cfg, preset: 'concrete' }, width, depth, fallback)
    loader.load(
      url,
      (tex) => {
        if (cancelled) {
          tex.dispose()
          return
        }
        tex.colorSpace = SRGBColorSpace
        tex.anisotropy = 8
        applyMap(mesh, cfg, width, depth, tex)
        const owned = (mesh.userData as GroundMeshUserData).scadaGroundTextures ?? []
        owned.forEach((t) => {
          if (t !== tex && !(t as CanvasTexture).isCanvasTexture) t.dispose()
        })
        ;(mesh.userData as GroundMeshUserData).scadaGroundTextures = [tex]
        opts.onApplied?.()
      },
      undefined,
      () => {
        if (!cancelled) opts.onApplied?.()
      },
    )
    return
  }

  const preset = cfg.preset === 'custom' ? 'concrete' : cfg.preset
  const tex = createProceduralTexture(preset, cfg.color)
  applyMap(mesh, cfg, width, depth, tex)
  opts.onApplied?.()
}

export function disposeGroundMesh(mesh: Mesh) {
  disposeOwnedTextures(mesh)
  mesh.geometry.dispose()
  const mat = mesh.material as Material
  mat.dispose()
}

export { DESIGN_GRID_Y, PAGE_GROUND_Y }
