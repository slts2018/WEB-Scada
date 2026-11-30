/**
 * 设计/运行共用：页面地面与可拼接板块的平面 + 材质。
 * 程序纹理不依赖工程文件；自定义贴图走工程资源 URL。
 */
import {
  CanvasTexture,
  Mesh,
  MeshPhysicalMaterial,
  NoColorSpace,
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
const proceduralCache = new Map<string, ProceduralMaps>()

type GroundMeshUserData = {
  scadaGround: true
  scadaGroundSkipPick?: boolean
  scadaGroundTextures?: Texture[]
  scadaGroundCancel?: () => void
  scadaGroundSig?: string
}

type ProceduralMaps = {
  map: Texture
  bumpMap?: Texture
  bumpScale?: number
  /** 贴图已含颜色时材质用白，避免 color×map 把细节压暗 */
  precolored: boolean
}

const TEX_SIZE = 1024

function fract(n: number) {
  return n - Math.floor(n)
}

function wrapInt(i: number, period: number) {
  return ((i % period) + period) % period
}

function hash2(ix: number, iy: number, seed = 0) {
  let n = Math.imul(ix + seed * 17, 374761393) + Math.imul(iy + seed * 31, 668265263)
  n = (n ^ (n >>> 13)) >>> 0
  n = Math.imul(n, 1274126177)
  return (n >>> 0) / 4294967296
}

function valueNoise(u: number, v: number, period: number, seed = 0) {
  const x = u * period
  const y = v * period
  const x0 = Math.floor(x)
  const y0 = Math.floor(y)
  const fx = x - x0
  const fy = y - y0
  const sx = fx * fx * (3 - 2 * fx)
  const sy = fy * fy * (3 - 2 * fy)
  const a = hash2(wrapInt(x0, period), wrapInt(y0, period), seed)
  const b = hash2(wrapInt(x0 + 1, period), wrapInt(y0, period), seed)
  const c = hash2(wrapInt(x0, period), wrapInt(y0 + 1, period), seed)
  const d = hash2(wrapInt(x0 + 1, period), wrapInt(y0 + 1, period), seed)
  return a * (1 - sx) * (1 - sy) + b * sx * (1 - sy) + c * (1 - sx) * sy + d * sx * sy
}

function fbmP(u: number, v: number, period: number, octaves = 4, seed = 0) {
  let a = 0
  let w = 0.5
  let p = period
  let sumw = 0
  for (let i = 0; i < octaves; i++) {
    a += w * valueNoise(u, v, p, seed + i * 19)
    sumw += w
    w *= 0.5
    p *= 2
  }
  return a / sumw
}

function hexToRgb(hex: string): [number, number, number] {
  const s = hex.replace('#', '').trim()
  const n = s.length === 3 ? s.split('').map((c) => c + c).join('') : s.padEnd(6, '0')
  const v = parseInt(n.slice(0, 6), 16)
  if (!Number.isFinite(v)) return [140, 141, 144]
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

function clampByte(n: number) {
  return Math.max(0, Math.min(255, n))
}

function mix3(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

function rgbCss(c: [number, number, number], a = 1) {
  return `rgba(${clampByte(c[0])},${clampByte(c[1])},${clampByte(c[2])},${a})`
}

function makeCanvas(size: number) {
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  return { canvas, ctx }
}

function toTexture(canvas: HTMLCanvasElement) {
  const tex = new CanvasTexture(canvas)
  tex.colorSpace = SRGBColorSpace
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.anisotropy = 8
  tex.needsUpdate = true
  return tex
}

function heightToBump(height: Float32Array, size: number) {
  const { canvas, ctx } = makeCanvas(size)
  if (!ctx) return toTexture(canvas)
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let i = 0; i < size * size; i++) {
    const h = Math.max(0, Math.min(255, height[i]! * 255))
    const j = i * 4
    data[j] = h
    data[j + 1] = h
    data[j + 2] = h
    data[j + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  const tex = toTexture(canvas)
  tex.colorSpace = NoColorSpace
  return tex
}

function strokeWrapped(
  ctx: CanvasRenderingContext2D,
  size: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  const offs = [0, -size, size]
  for (const ox of offs) {
    for (const oy of offs) {
      ctx.beginPath()
      ctx.moveTo(x0 + ox, y0 + oy)
      ctx.lineTo(x1 + ox, y1 + oy)
      ctx.stroke()
    }
  }
}

function fillCircleWrapped(
  ctx: CanvasRenderingContext2D,
  size: number,
  x: number,
  y: number,
  r: number,
) {
  const offs = [0, -size, size]
  for (const ox of offs) {
    for (const oy of offs) {
      ctx.beginPath()
      ctx.arc(x + ox, y + oy, r, 0, Math.PI * 2)
      ctx.fill()
    }
  }
}

function paintGrass(ctx: CanvasRenderingContext2D, size: number, color: string, height: Float32Array) {
  const [br, bg, bb] = hexToRgb(color)
  const base: [number, number, number] = [br, bg, bb]
  const dark = mix3(base, [28, 52, 22], 0.55)
  const lush = mix3(base, [92, 140, 48], 0.45)
  const dry = mix3(base, [150, 132, 52], 0.5)
  const soilA: [number, number, number] = [92, 72, 42]
  const soilB: [number, number, number] = [70, 58, 38]
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      const clump = fbmP(u, v, 8, 4, 1)
      const patch = fbmP(u + 0.2, v - 0.11, 16, 3, 2)
      const soil = clump < 0.32
      let rgb: [number, number, number]
      if (soil) {
        rgb = mix3(soilA, soilB, patch)
      } else {
        rgb = mix3(dark, lush, Math.max(0, Math.min(1, (clump - 0.32) / 0.5)))
        if (patch > 0.72) rgb = mix3(rgb, dry, 0.45)
      }
      const i = (y * size + x) * 4
      data[i] = clampByte(rgb[0])
      data[i + 1] = clampByte(rgb[1])
      data[i + 2] = clampByte(rgb[2])
      data[i + 3] = 255
      height[y * size + x] = soil ? 0.28 + patch * 0.08 : 0.42 + clump * 0.2
    }
  }
  ctx.putImageData(img, 0, 0)

  const tuftCells = 30
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let ty = 0; ty < tuftCells; ty++) {
    for (let tx = 0; tx < tuftCells; tx++) {
      const jx = hash2(tx, ty, 11)
      const jy = hash2(tx, ty, 12)
      const x = ((tx + 0.18 + jx * 0.64) / tuftCells) * size
      const y = ((ty + 0.18 + jy * 0.64) / tuftCells) * size
      const u = x / size
      const v = y / size
      const clump = fbmP(u, v, 8, 4, 1)
      if (clump < 0.3 && hash2(tx, ty, 13) > 0.28) continue
      const lean = -0.42 + hash2(tx, ty, 14) * 0.84
      const blades = 9 + Math.floor(hash2(tx, ty, 15) * 9)
      const dryTuft = hash2(tx, ty, 16) > 0.82
      for (let b = 0; b < blades; b++) {
        const bx = x + (hash2(tx, ty + b, 21) - 0.5) * 18
        const by = y + (hash2(tx, ty + b, 22) - 0.5) * 14
        const ang = lean + (hash2(tx, ty + b, 23) - 0.5) * 0.5
        const len = 36 + hash2(tx, ty + b, 24) * 56
        const x1 = bx + Math.sin(ang) * len
        const y1 = by - Math.cos(ang) * len
        let rgb: [number, number, number]
        if (dryTuft) rgb = mix3(dry, lush, hash2(tx, ty + b, 25) * 0.4)
        else if (clump < 0.36) rgb = mix3(soilA, dark, 0.35)
        else rgb = mix3(dark, lush, 0.25 + hash2(tx, ty + b, 25) * 0.75)
        // 叶片受光一侧略亮
        if (hash2(tx, ty + b, 26) > 0.55) rgb = mix3(rgb, [230, 230, 200], 0.12)
        ctx.strokeStyle = rgbCss(rgb)
        ctx.lineWidth = 1.4 + hash2(tx, ty + b, 27) * 2.2
        strokeWrapped(ctx, size, bx, by, x1, y1)
        const hx = Math.floor((((bx % size) + size) % size))
        const hy = Math.floor((((by % size) + size) % size))
        const hi = hy * size + hx
        height[hi] = Math.min(1, (height[hi] ?? 0.5) + 0.22)
      }
    }
  }
}

function paintConcrete(ctx: CanvasRenderingContext2D, size: number, color: string, height: Float32Array) {
  const [br, bg, bb] = hexToRgb(color)
  const base: [number, number, number] = [br, bg, bb]
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      const n = fbmP(u, v, 12, 5, 3)
      const form = Math.sin((u * 4 + fbmP(u, v, 8, 2, 4) * 0.08) * Math.PI * 2)
      const trowel = Math.sin((v * 18 + n * 1.4) * Math.PI * 2) * 4
      const t = (n - 0.5) * 28 + form * 5 + trowel
      const i = (y * size + x) * 4
      data[i] = clampByte(base[0] + t)
      data[i + 1] = clampByte(base[1] + t * 0.98)
      data[i + 2] = clampByte(base[2] + t * 0.9)
      data[i + 3] = 255
      height[y * size + x] = 0.48 + (n - 0.5) * 0.16
    }
  }
  ctx.putImageData(img, 0, 0)

  const pebbles = 4200
  for (let i = 0; i < pebbles; i++) {
    const x = hash2(i, 1, 40) * size
    const y = hash2(i, 2, 40) * size
    const r = 1.1 + hash2(i, 3, 40) * 3.8
    const kind = hash2(i, 4, 40)
    let rgb: [number, number, number]
    if (kind < 0.35) rgb = mix3(base, [62, 62, 60], 0.7)
    else if (kind < 0.7) rgb = mix3(base, [168, 160, 148], 0.65)
    else if (kind < 0.88) rgb = mix3(base, [210, 208, 200], 0.55)
    else rgb = mix3(base, [90, 86, 78], 0.5)
    ctx.fillStyle = rgbCss(rgb, 0.88)
    fillCircleWrapped(ctx, size, x, y, r)
    const hx = Math.floor(x) % size
    const hy = Math.floor(y) % size
    if (hx >= 0 && hy >= 0) {
      const hi = hy * size + hx
      height[hi] = Math.min(1, (height[hi] ?? 0.5) + 0.18)
    }
  }
}

function paintAsphalt(ctx: CanvasRenderingContext2D, size: number, color: string, height: Float32Array) {
  const [br, bg, bb] = hexToRgb(color)
  const base: [number, number, number] = [Math.min(br, 70), Math.min(bg, 70), Math.min(bb, 74)]
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      const n = fbmP(u, v, 20, 5, 7)
      const oil = fbmP(u + 0.4, v + 0.2, 6, 3, 8)
      const t = (n - 0.5) * 16
      let rgb: [number, number, number] = [base[0] + t, base[1] + t, base[2] + t * 0.95]
      if (oil < 0.28) {
        rgb = mix3(rgb, [18, 18, 20], (0.28 - oil) * 1.4)
      }
      const i = (y * size + x) * 4
      data[i] = clampByte(rgb[0])
      data[i + 1] = clampByte(rgb[1])
      data[i + 2] = clampByte(rgb[2])
      data[i + 3] = 255
      height[y * size + x] = 0.4 + n * 0.12
    }
  }
  ctx.putImageData(img, 0, 0)

  const chips = 14000
  for (let i = 0; i < chips; i++) {
    const x = hash2(i, 1, 50) * size
    const y = hash2(i, 2, 50) * size
    const r = 0.6 + hash2(i, 3, 50) * 1.6
    const kind = hash2(i, 4, 50)
    const rgb: [number, number, number] =
      kind < 0.55 ? [48 + kind * 30, 48 + kind * 28, 46 + kind * 24] : [150 + kind * 40, 148 + kind * 40, 142 + kind * 36]
    ctx.fillStyle = rgbCss(rgb, 0.7)
    fillCircleWrapped(ctx, size, x, y, r)
  }
}

function paintTiles(ctx: CanvasRenderingContext2D, size: number, color: string, height: Float32Array) {
  const [br, bg, bb] = hexToRgb(color)
  const base: [number, number, number] = [br, bg, bb]
  const tiles = 4
  const grout = 0.07
  const img = ctx.createImageData(size, size)
  const data = img.data
  const tilePx = size / tiles
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      const fx = fract(u * tiles)
      const fy = fract(v * tiles)
      const ix = wrapInt(Math.floor(u * tiles), tiles)
      const iy = wrapInt(Math.floor(v * tiles), tiles)
      const isGrout = fx < grout || fy < grout || fx > 1 - grout * 0.35 || fy > 1 - grout * 0.35
      const shade = (hash2(ix, iy, 60) - 0.5) * 28
      const grain = (valueNoise(u, v, 64, 61) - 0.5) * 14
      const edgeL = Math.max(0, grout * 2.2 - fx) / (grout * 2.2)
      const edgeT = Math.max(0, grout * 2.2 - fy) / (grout * 2.2)
      const edgeR = Math.max(0, fx - (1 - grout * 2.2)) / (grout * 2.2)
      const edgeB = Math.max(0, fy - (1 - grout * 2.2)) / (grout * 2.2)
      let rgb: [number, number, number]
      let h: number
      if (isGrout) {
        rgb = mix3(base, [72, 70, 66], 0.72)
        rgb = mix3(rgb, [40, 40, 38], valueNoise(u, v, 32, 62) * 0.25)
        h = 0.18
      } else {
        rgb = mix3(base, [base[0] + shade, base[1] + shade * 0.95, base[2] + shade * 0.85], 1)
        rgb = [rgb[0] + grain, rgb[1] + grain, rgb[2] + grain * 0.9]
        rgb = mix3(rgb, [255, 255, 245], Math.max(edgeL, edgeT) * 0.22)
        rgb = mix3(rgb, [40, 38, 34], Math.max(edgeR, edgeB) * 0.2)
        h = 0.62 + (hash2(ix, iy, 60) - 0.5) * 0.08
      }
      const i = (y * size + x) * 4
      data[i] = clampByte(rgb[0])
      data[i + 1] = clampByte(rgb[1])
      data[i + 2] = clampByte(rgb[2])
      data[i + 3] = 255
      height[y * size + x] = h
    }
  }
  ctx.putImageData(img, 0, 0)
  void tilePx
}

function paintEpoxy(ctx: CanvasRenderingContext2D, size: number, color: string, height: Float32Array) {
  const [br, bg, bb] = hexToRgb(color)
  const base: [number, number, number] = [br, bg, bb]
  const hi = mix3(base, [255, 255, 255], 0.18)
  const lo = mix3(base, [0, 0, 0], 0.16)
  const img = ctx.createImageData(size, size)
  const data = img.data
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size
      const v = y / size
      const warp = fbmP(u, v, 4, 3, 70)
      const swirl = fbmP(u + warp * 0.18, v - warp * 0.16, 3, 4, 71)
      const peel = fbmP(u, v, 32, 2, 72)
      const t = (swirl - 0.5) * 0.55 + (peel - 0.5) * 0.08
      const rgb = t >= 0 ? mix3(base, hi, t) : mix3(base, lo, -t)
      const i = (y * size + x) * 4
      data[i] = clampByte(rgb[0])
      data[i + 1] = clampByte(rgb[1])
      data[i + 2] = clampByte(rgb[2])
      data[i + 3] = 255
      height[y * size + x] = 0.5 + (peel - 0.5) * 0.03
    }
  }
  ctx.putImageData(img, 0, 0)
}

function createProceduralTexture(preset: ResolvedGroundSurface['preset'], color: string): ProceduralMaps {
  const key = `v3|${preset}|${color}`
  const hit = proceduralCache.get(key)
  if (hit) return hit

  const size = TEX_SIZE
  const { canvas, ctx } = makeCanvas(size)
  const height = new Float32Array(size * size)
  if (!ctx) {
    const empty = { map: toTexture(canvas), precolored: true }
    proceduralCache.set(key, empty)
    return empty
  }

  const paint = preset === 'custom' ? 'concrete' : preset
  if (paint === 'grass') paintGrass(ctx, size, color, height)
  else if (paint === 'concrete') paintConcrete(ctx, size, color, height)
  else if (paint === 'asphalt') paintAsphalt(ctx, size, color, height)
  else if (paint === 'tiles') paintTiles(ctx, size, color, height)
  else if (paint === 'epoxy') paintEpoxy(ctx, size, color, height)
  else paintConcrete(ctx, size, color, height)

  const bumpScale =
    paint === 'grass' ? 0.09 : paint === 'tiles' ? 0.14 : paint === 'concrete' ? 0.05 : paint === 'asphalt' ? 0.035 : 0.008
  const maps: ProceduralMaps = {
    map: toTexture(canvas),
    bumpMap: heightToBump(height, size),
    bumpScale,
    precolored: true,
  }
  proceduralCache.set(key, maps)
  return maps
}

function surfaceSig(cfg: ResolvedGroundSurface, width: number, depth: number, url?: string) {
  return [
    'v3',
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

function makeMaterial(cfg: ResolvedGroundSurface, maps?: Partial<ProceduralMaps> | null) {
  const map = maps?.map ?? null
  const precolored = Boolean(maps?.precolored && map)
  // 场景默认 environmentIntensity=0.55，环氧需提高材质倍数才能看出清漆反光，且只作用于地面材质
  const envMapIntensity = cfg.preset === 'epoxy' ? 3.6 : 0.5
  const mat = new MeshPhysicalMaterial({
    color: precolored ? '#ffffff' : cfg.color,
    map,
    bumpMap: maps?.bumpMap ?? null,
    bumpScale: maps?.bumpMap ? maps.bumpScale ?? 0 : 0,
    roughness: cfg.roughness,
    metalness: cfg.metalness,
    clearcoat: cfg.clearcoat,
    clearcoatRoughness: cfg.clearcoatRoughness,
    envMapIntensity,
  })
  return mat
}

function setRepeat(tex: Texture, cfg: ResolvedGroundSurface, width: number, depth: number) {
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.repeat.set(Math.max(0.01, width * cfg.repeat), Math.max(0.01, depth * cfg.repeat))
  tex.needsUpdate = true
}

function applyMaps(
  mesh: Mesh,
  cfg: ResolvedGroundSurface,
  width: number,
  depth: number,
  maps: Partial<ProceduralMaps>,
) {
  if (maps.map) setRepeat(maps.map, cfg, width, depth)
  if (maps.bumpMap) setRepeat(maps.bumpMap, cfg, width, depth)
  const prev = mesh.material as MeshPhysicalMaterial
  const next = makeMaterial(cfg, maps)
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
    applyMaps(mesh, { ...cfg, preset: 'concrete' }, width, depth, fallback)
    loader.load(
      url,
      (tex) => {
        if (cancelled) {
          tex.dispose()
          return
        }
        tex.colorSpace = SRGBColorSpace
        tex.anisotropy = 8
        applyMaps(mesh, cfg, width, depth, { map: tex, precolored: false })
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
  const maps = createProceduralTexture(preset, cfg.color)
  applyMaps(mesh, cfg, width, depth, maps)
  opts.onApplied?.()
}

export function disposeGroundMesh(mesh: Mesh) {
  disposeOwnedTextures(mesh)
  mesh.geometry.dispose()
  const mat = mesh.material as Material
  mat.dispose()
}

export { DESIGN_GRID_Y, PAGE_GROUND_Y }
