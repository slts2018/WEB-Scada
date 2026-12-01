/**
 * 3D 面板的 WebGL 广告牌：Konva 画到 CanvasTexture，网格参与深度测试。
 * CSS2DRenderer 是 HTML 叠加，不会被柱/墙挡住；世界尺寸与跟镜头在这里用网格完成。
 */
import {
  CanvasTexture,
  FrontSide,
  Group,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Quaternion,
  SRGBColorSpace,
  Vector3,
  type Object3D,
  type PerspectiveCamera,
} from 'three'
import { getPanelKonvaRuntime } from '@/shared/three/object3dPanelUi'

/** 与历史 CSS2D 世界缩放一致：约默认相机距离时，面板为设计稿像素大小 */
export const PANEL_WORLD_REF_DIST = 10
/** 底边中心相对对象原点的本地高度（原 CSS2DObject.position.y） */
export const PANEL_ANCHOR_Y = 0.55

const _camQ = new Quaternion()
const _parentQ = new Quaternion()
const _camPos = new Vector3()
const _worldPos = new Vector3()
const _parentScale = new Vector3()

export type Object3dPanelBillboard = {
  objectId: string
  root: Group
  mesh: Mesh
  host: HTMLElement
  texture: CanvasTexture
  composite: HTMLCanvasElement
  syncTexture: () => void
  dispose: () => void
}

function layerSceneCanvas(layer: {
  getNativeCanvasElement?: () => HTMLCanvasElement
  getCanvas?: () => { _canvas?: HTMLCanvasElement }
}): HTMLCanvasElement | null {
  if (typeof layer.getNativeCanvasElement === 'function') {
    return layer.getNativeCanvasElement()
  }
  return layer.getCanvas?.()._canvas ?? null
}

function blitPanelCanvases(host: HTMLElement, composite: HTMLCanvasElement) {
  const runtime = getPanelKonvaRuntime(host)
  const stage = runtime?.bundle.stage
  const panelEl =
    (host.classList.contains('scada-3d-panel') ? host : host.querySelector('.scada-3d-panel')) as
      | HTMLElement
      | null
  const sourceW = Math.max(1, stage?.width() ?? panelEl?.offsetWidth ?? composite.width ?? 1)
  const sourceH = Math.max(1, stage?.height() ?? panelEl?.offsetHeight ?? composite.height ?? 1)
  let pixelRatio = 1
  if (stage) {
    const layer = stage.getLayers()[0]
    const canvas = layer && typeof layer.getCanvas === 'function' ? layer.getCanvas() : null
    const pr = canvas && typeof canvas.getPixelRatio === 'function' ? canvas.getPixelRatio() : 1
    if (Number.isFinite(pr) && pr > 0) pixelRatio = pr
  } else if (typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)) {
    pixelRatio = window.devicePixelRatio
  }
  const w = Math.max(1, Math.round(sourceW * pixelRatio))
  const h = Math.max(1, Math.round(sourceH * pixelRatio))
  if (composite.width !== w || composite.height !== h) {
    composite.width = w
    composite.height = h
  }
  const ctx = composite.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, w, h)

  const konvaEls = new Set<HTMLCanvasElement>()
  if (stage) {
    for (const layer of stage.getLayers()) {
      const el = layerSceneCanvas(layer)
      if (el) {
        konvaEls.add(el)
        ctx.drawImage(el, 0, 0, w, h)
      }
    }
  }

  // 趋势等原生 ECharts 画布叠在 Konva 之上，按相对位置一并拷进贴图
  if (panelEl) {
    const origin = panelEl.getBoundingClientRect()
    if (origin.width > 0 && origin.height > 0) {
      const sx = w / origin.width
      const sy = h / origin.height
      for (const canvas of panelEl.querySelectorAll('canvas')) {
        if (!(canvas instanceof HTMLCanvasElement) || konvaEls.has(canvas)) continue
        if (canvas.width < 2 || canvas.height < 2) continue
        const style = window.getComputedStyle(canvas)
        if (style.visibility === 'hidden' || style.display === 'none' || style.opacity === '0') continue
        const r = canvas.getBoundingClientRect()
        if (r.width < 1 || r.height < 1) continue
        ctx.drawImage(canvas, (r.left - origin.left) * sx, (r.top - origin.top) * sy, r.width * sx, r.height * sy)
      }
    }
  }
}

export function createObject3dPanelBillboard(opts: {
  objectId: string
  host: HTMLElement
  parent: Object3D
  onTextureUpdate?: () => void
}): Object3dPanelBillboard {
  const composite = document.createElement('canvas')
  const texture = new CanvasTexture(composite)
  texture.colorSpace = SRGBColorSpace
  texture.generateMipmaps = false
  texture.minFilter = LinearFilter
  texture.magFilter = LinearFilter
  texture.anisotropy = 4
  texture.premultiplyAlpha = true
  texture.needsUpdate = true

  const material = new MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthTest: true,
    // 半透明底板不写深度，避免后面物体被“挖洞”、透明排序花屏
    depthWrite: false,
    toneMapped: false,
    premultipliedAlpha: true,
    side: FrontSide,
    fog: false,
  })
  const mesh = new Mesh(new PlaneGeometry(1, 1), material)
  mesh.castShadow = false
  mesh.receiveShadow = false
  mesh.frustumCulled = true
  mesh.userData.scadaPanelBillboard = true

  const root = new Group()
  root.name = 'scada-panel-billboard'
  root.userData.scadaPanelBillboard = true
  root.position.set(0, PANEL_ANCHOR_Y, 0)
  root.add(mesh)
  opts.parent.add(root)

  const syncTexture = () => {
    blitPanelCanvases(opts.host, composite)
    texture.needsUpdate = true
    opts.onTextureUpdate?.()
  }
  syncTexture()

  const runtime = getPanelKonvaRuntime(opts.host)
  const onDraw = () => syncTexture()
  if (runtime?.bundle.stage) {
    for (const layer of runtime.bundle.stage.getLayers()) {
      layer.on('draw', onDraw)
    }
  }

  const dispose = () => {
    if (runtime?.bundle.stage) {
      for (const layer of runtime.bundle.stage.getLayers()) {
        layer.off('draw', onDraw)
      }
    }
    root.parent?.remove(root)
    mesh.geometry.dispose()
    material.dispose()
    texture.dispose()
  }

  return {
    objectId: opts.objectId,
    root,
    mesh,
    host: opts.host,
    texture,
    composite,
    syncTexture,
    dispose,
  }
}

export function panelWorldSizeFromLayout(
  layout: { width: number; height: number },
  camera: PerspectiveCamera,
  viewportHeight: number,
) {
  const vh = Math.max(1, viewportHeight)
  const fov = (camera.fov * Math.PI) / 180
  const worldPerPx = (2 * PANEL_WORLD_REF_DIST * Math.tan(fov / 2)) / vh
  return { width: layout.width * worldPerPx, height: layout.height * worldPerPx }
}

export function updateObject3dPanelBillboard(
  view: Object3dPanelBillboard,
  opts: {
    camera: PerspectiveCamera
    viewportWidth: number
    viewportHeight: number
    fixedScreenSize: boolean
    layout: { width: number; height: number } | null
  },
): number {
  const { camera, layout } = opts
  const parent = view.root.parent
  parent?.updateWorldMatrix(true, false)
  camera.updateMatrixWorld(true)
  camera.getWorldPosition(_camPos)
  view.root.getWorldPosition(_worldPos)
  const dist = Math.max(0.35, _worldPos.distanceTo(_camPos))

  // 跟镜头：屏幕对齐广告牌（与 CSS2D 始终正对屏幕一致）
  camera.getWorldQuaternion(_camQ)
  if (parent) {
    parent.getWorldQuaternion(_parentQ)
    view.root.quaternion.copy(_parentQ.invert()).multiply(_camQ)
  } else {
    view.root.quaternion.copy(_camQ)
  }

  // 固定屏幕大小：距离越远网格越大，投影像素不变；默认则保持世界尺寸（米），远近与模型同步。
  let worldScale = opts.fixedScreenSize ? dist / PANEL_WORLD_REF_DIST : 1
  if (!layout) {
    return opts.fixedScreenSize ? 1 : PANEL_WORLD_REF_DIST / dist
  }

  const size = panelWorldSizeFromLayout(layout, camera, opts.viewportHeight)
  const viewW = Math.max(2, opts.viewportWidth)
  const viewH = Math.max(2, opts.viewportHeight)
  const margin = 8
  const maxH = Math.max(viewH - margin * 2, 32)
  const maxW = Math.max(viewW - margin * 2, 32)
  const fov = (camera.fov * Math.PI) / 180
  const visibleH = 2 * dist * Math.tan(fov / 2)
  let applyW = size.width * worldScale
  let applyH = size.height * worldScale
  const projH = (applyH * viewH) / visibleH
  const projW = (applyW * viewH) / visibleH
  let clamp = 1
  if (projH > maxH) clamp = Math.min(clamp, maxH / projH)
  if (projW > maxW) clamp = Math.min(clamp, maxW / projW)
  applyW *= clamp
  applyH *= clamp

  if (parent) parent.getWorldScale(_parentScale)
  else _parentScale.set(1, 1, 1)
  const sx = Math.max(1e-4, Math.abs(_parentScale.x))
  const sy = Math.max(1e-4, Math.abs(_parentScale.y))
  view.mesh.scale.set(applyW / sx, applyH / sy, 1)
  // 底边中心对齐 group 原点（原 CSS2D center 0.5/1）
  view.mesh.position.set(0, applyH / 2 / sy, 0)

  const apparent = (applyH * viewH) / visibleH / Math.max(1, layout.height)
  return Math.max(0.05, apparent)
}