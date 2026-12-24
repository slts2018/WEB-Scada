/**
 * 液位配置对话框左侧：罐体模型预览 + 鼠标点选零件（可多选，再点取消）。
 * 拖拽旋转 / 滚轮缩放；短点击才切换选中，避免和 OrbitControls 抢手势。
 */
import {
  AmbientLight,
  Box3,
  Color,
  DirectionalLight,
  Group,
  HemisphereLight,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Sphere,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  type Object3D,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import type { Object3DNode } from '@web-scada/core'
import { disposeLoadedModelGraph, loadModelObject } from '@/shared/three/modelLoader'
import { assignLiquidPartIds } from '@/shared/three/liquidPartIds'

export interface LiquidPartPickerPreview {
  setObject: (
    node: Object3DNode,
    resolveUrl: (resourceId: string) => string | undefined,
  ) => Promise<void>
  setSelectedParts: (names: string[]) => void
  getSelectedParts: () => string[]
  resize: () => void
  dispose: () => void
}

export interface LiquidPartPickerOptions {
  onSelectionChange?: (names: string[]) => void
  selectedColor?: string
}

const SELECTED = '#38bdf8'
const DIM = '#64748b'

function disposeTree(root: Object3D) {
  disposeLoadedModelGraph(root)
}

/** 只用有几何的 mesh 算包围盒，避免空节点/辅助体把框撑得过大 */
function boundsFromMeshes(root: Object3D): Box3 {
  const box = new Box3()
  root.updateMatrixWorld(true)
  root.traverse((obj) => {
    const mesh = obj as Mesh
    if (!mesh.isMesh || !mesh.geometry) return
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox()
    const gb = mesh.geometry.boundingBox
    if (!gb || gb.isEmpty()) return
    box.union(gb.clone().applyMatrix4(mesh.matrixWorld))
  })
  return box
}

function centerObject(root: Object3D) {
  const box = boundsFromMeshes(root)
  if (box.isEmpty()) return
  const center = new Vector3()
  box.getCenter(center)
  root.position.sub(center)
  root.updateMatrixWorld(true)
}

function applyPivotPose(pivot: Object3D, node: Object3DNode) {
  const [rx, ry, rz] = node.transform.rotation
  // 预览只看零件形状，不用场景里的位移；缩放保留以便和场景比例一致
  const [sx, sy, sz] = node.transform.scale
  pivot.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
  pivot.scale.set(Math.max(1e-4, sx), Math.max(1e-4, sy), Math.max(1e-4, sz))
  pivot.position.set(0, 0, 0)
}

/**
 * 按包围球 + FOV 把模型装进画布（旧实现 dist=maxDim*2.4 再斜放，
 * 实际视距约 1.5 倍，模型只占视口约 1/3）。
 */
function fitCamera(camera: PerspectiveCamera, controls: OrbitControls, pivot: Object3D) {
  const box = boundsFromMeshes(pivot)
  if (box.isEmpty()) return
  const sphere = new Sphere()
  box.getBoundingSphere(sphere)
  if (!Number.isFinite(sphere.radius) || sphere.radius < 1e-6) return
  const vFov = (camera.fov * Math.PI) / 180
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * Math.max(0.2, camera.aspect))
  const distV = sphere.radius / Math.sin(vFov / 2)
  const distH = sphere.radius / Math.sin(hFov / 2)
  const dist = Math.max(distV, distH) * 1.12
  camera.near = Math.max(0.01, dist / 100)
  camera.far = Math.max(dist * 40, sphere.radius * 100)
  const dir = new Vector3(0.85, 0.55, 1).normalize()
  camera.position.copy(dir.multiplyScalar(dist).add(sphere.center))
  camera.lookAt(sphere.center)
  camera.updateProjectionMatrix()
  controls.target.copy(sphere.center)
  controls.minDistance = Math.max(0.05, sphere.radius * 0.4)
  controls.maxDistance = Math.max(dist * 8, sphere.radius * 20)
  controls.update()
}

function cloneStdMats(mesh: Mesh) {
  const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
  const next = list.map((m) => {
    const std = m as MeshStandardMaterial
    if (std?.isMeshStandardMaterial) return std.clone()
    return new MeshStandardMaterial({ color: 0x94a3b8 })
  })
  mesh.material = next.length === 1 ? next[0] : next
  mesh.userData.scadaPartBaseColor = next.map((m) => {
    const std = m as MeshStandardMaterial
    return {
      color: std.color.clone(),
      emissive: std.emissive.clone(),
      emissiveIntensity: std.emissiveIntensity ?? 1,
      opacity: std.opacity,
      transparent: std.transparent,
    }
  })
}

export function createLiquidPartPickerPreview(
  container: HTMLElement,
  options: LiquidPartPickerOptions = {},
): LiquidPartPickerPreview {
  const selectedColor = options.selectedColor || SELECTED
  const scene = new Scene()
  scene.background = new Color(0x0b1220)

  const camera = new PerspectiveCamera(40, 1, 0.05, 500)
  camera.position.set(2.2, 1.6, 2.6)

  const renderer = new WebGLRenderer({ antialias: true, alpha: false })
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.outputColorSpace = SRGBColorSpace
  renderer.domElement.style.width = '100%'
  renderer.domElement.style.height = '100%'
  renderer.domElement.style.display = 'block'
  renderer.domElement.style.touchAction = 'none'
  container.appendChild(renderer.domElement)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.08
  controls.target.set(0, 0, 0)

  scene.add(new AmbientLight(0xffffff, 0.9))
  scene.add(new HemisphereLight(0xffffff, 0x445566, 0.6))
  const key = new DirectionalLight(0xffffff, 1.3)
  key.position.set(4, 8, 5)
  scene.add(key)
  const fill = new DirectionalLight(0x88aaff, 0.55)
  fill.position.set(-4, 2, -3)
  scene.add(fill)

  const pivot = new Group()
  scene.add(pivot)

  let meshRoot: Object3D | null = null
  let partIds = new Map<Mesh, string>()
  let selected = new Set<string>()
  let loadToken = 0
  let disposed = false
  let raf = 0
  let loadedKey = ''
  let lastFitW = 0
  let lastFitH = 0

  const raycaster = new Raycaster()
  const pointer = new Vector2()
  let downX = 0
  let downY = 0
  let moved = false

  const paintSelection = () => {
    if (!meshRoot) return
    const any = selected.size > 0
    for (const [mesh, id] of partIds) {
      const on = selected.has(id)
      const bases = mesh.userData.scadaPartBaseColor as
        | Array<{
            color: Color
            emissive: Color
            emissiveIntensity: number
            opacity: number
            transparent: boolean
          }>
        | undefined
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      mats.forEach((m, i) => {
        const std = m as MeshStandardMaterial
        if (!std?.isMeshStandardMaterial) return
        const base = bases?.[i]
        if (!any) {
          if (base) {
            std.color.copy(base.color)
            std.emissive.copy(base.emissive)
            std.emissiveIntensity = base.emissiveIntensity
            std.opacity = base.opacity
            std.transparent = base.transparent
          }
        } else if (on) {
          std.color = new Color(selectedColor)
          std.emissive = new Color(selectedColor)
          std.emissiveIntensity = 0.55
          std.opacity = 1
          std.transparent = false
        } else {
          std.color = new Color(DIM)
          std.emissive = new Color(0x000000)
          std.emissiveIntensity = 0
          std.opacity = 0.28
          std.transparent = true
        }
        std.depthWrite = std.opacity >= 1
        std.needsUpdate = true
      })
    }
  }

  const doFit = () => {
    if (!meshRoot || disposed) return
    fitCamera(camera, controls, pivot)
    lastFitW = container.clientWidth
    lastFitH = container.clientHeight
  }

  const resize = () => {
    if (disposed) return
    const w = Math.max(1, container.clientWidth)
    const h = Math.max(1, container.clientHeight)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    renderer.setSize(w, h, false)
    // 对话框刚打开时常见：先 0/1px 再变大；变大后必须重新适配
    if (meshRoot && (Math.abs(w - lastFitW) > 8 || Math.abs(h - lastFitH) > 8 || lastFitW < 32)) {
      doFit()
    }
  }

  const tick = () => {
    if (disposed) return
    raf = requestAnimationFrame(tick)
    controls.update()
    renderer.render(scene, camera)
  }

  const clearMesh = () => {
    if (meshRoot) {
      pivot.remove(meshRoot)
      disposeTree(meshRoot)
      meshRoot = null
    }
    partIds = new Map()
  }

  const setSelectedParts = (names: string[]) => {
    selected = new Set((names || []).filter(Boolean))
    paintSelection()
  }

  const togglePartAt = (clientX: number, clientY: number) => {
    if (!meshRoot) return
    const rect = renderer.domElement.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1
    raycaster.setFromCamera(pointer, camera)
    const meshes = [...partIds.keys()]
    const hits = raycaster.intersectObjects(meshes, false)
    if (!hits.length) return
    const mesh = hits[0].object as Mesh
    const id = partIds.get(mesh)
    if (!id) return
    if (selected.has(id)) selected.delete(id)
    else selected.add(id)
    paintSelection()
    options.onSelectionChange?.([...selected])
  }

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return
    downX = e.clientX
    downY = e.clientY
    moved = false
  }
  const onPointerMove = (e: PointerEvent) => {
    if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) moved = true
  }
  const onPointerUp = (e: PointerEvent) => {
    if (e.button !== 0 || moved) return
    togglePartAt(e.clientX, e.clientY)
  }

  renderer.domElement.addEventListener('pointerdown', onPointerDown)
  renderer.domElement.addEventListener('pointermove', onPointerMove)
  renderer.domElement.addEventListener('pointerup', onPointerUp)

  const setObject = async (
    node: Object3DNode,
    resolveUrl: (resourceId: string) => string | undefined,
  ) => {
    if (disposed) return
    const nextKey = `${node.id}|${node.modelResourceId || node.primitive || 'box'}`
    if (meshRoot && loadedKey === nextKey) {
      applyPivotPose(pivot, node)
      paintSelection()
      resize()
      doFit()
      return
    }

    const token = ++loadToken
    clearMesh()
    loadedKey = nextKey

    let root: Object3D
    if (node.modelResourceId) {
      const url = resolveUrl(node.modelResourceId)
      if (url) {
        try {
          root = await loadModelObject(url)
        } catch {
          root = new Group()
        }
      } else {
        root = new Group()
      }
    } else {
      root = new Group()
    }

    if (disposed || token !== loadToken) {
      disposeTree(root)
      return
    }

    root.traverse((child) => {
      const mesh = child as Mesh
      if (mesh.isMesh) cloneStdMats(mesh)
    })

    centerObject(root)
    meshRoot = root
    partIds = assignLiquidPartIds(root)
    pivot.add(root)
    applyPivotPose(pivot, node)
    paintSelection()
    resize()
    doFit()
    // 对话框动画后再适配一次，避免首帧尺寸偏小
    requestAnimationFrame(() => {
      resize()
      doFit()
    })
  }

  resize()
  raf = requestAnimationFrame(tick)
  const ro = new ResizeObserver(() => resize())
  ro.observe(container)

  return {
    setObject,
    setSelectedParts,
    getSelectedParts: () => [...selected],
    resize,
    dispose: () => {
      disposed = true
      cancelAnimationFrame(raf)
      ro.disconnect()
      renderer.domElement.removeEventListener('pointerdown', onPointerDown)
      renderer.domElement.removeEventListener('pointermove', onPointerMove)
      renderer.domElement.removeEventListener('pointerup', onPointerUp)
      clearMesh()
      controls.dispose()
      renderer.dispose()
      renderer.domElement.remove()
    },
  }
}
