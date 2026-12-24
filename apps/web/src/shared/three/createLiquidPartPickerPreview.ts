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
  /** 选中集合变化（点选切换后） */
  onSelectionChange?: (names: string[]) => void
  /** 选中高亮色，默认跟液位蓝 */
  selectedColor?: string
}

const SELECTED = '#38bdf8'
const DIM = '#64748b'

function disposeTree(root: Object3D) {
  disposeLoadedModelGraph(root)
}

function centerObject(root: Object3D) {
  root.updateMatrixWorld(true)
  const box = new Box3().setFromObject(root)
  if (box.isEmpty()) return
  const center = new Vector3()
  box.getCenter(center)
  root.position.sub(center)
  root.updateMatrixWorld(true)
}

function applyPivotPose(pivot: Object3D, node: Object3DNode) {
  const [rx, ry, rz] = node.transform.rotation
  const [sx, sy, sz] = node.transform.scale
  pivot.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
  pivot.scale.set(Math.max(1e-4, sx), Math.max(1e-4, sy), Math.max(1e-4, sz))
  pivot.position.set(0, 0, 0)
}

function fitCamera(camera: PerspectiveCamera, controls: OrbitControls, pivot: Object3D) {
  pivot.updateMatrixWorld(true)
  const box = new Box3().setFromObject(pivot)
  if (box.isEmpty()) return
  const size = new Vector3()
  box.getSize(size)
  const maxDim = Math.max(size.x, size.y, size.z, 0.5)
  const dist = maxDim * 2.4
  camera.near = Math.max(0.01, dist / 100)
  camera.far = dist * 40
  camera.position.set(dist * 0.9, dist * 0.7, dist)
  camera.lookAt(0, 0, 0)
  camera.updateProjectionMatrix()
  controls.target.set(0, 0, 0)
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

  const camera = new PerspectiveCamera(45, 1, 0.05, 500)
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

  scene.add(new AmbientLight(0xffffff, 0.85))
  scene.add(new HemisphereLight(0xffffff, 0x445566, 0.55))
  const key = new DirectionalLight(0xffffff, 1.25)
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

  const raycaster = new Raycaster()
  const pointer = new Vector2()
  let downX = 0
  let downY = 0
  let moved = false

  const resize = () => {
    if (disposed) return
    const w = Math.max(1, container.clientWidth)
    const h = Math.max(1, container.clientHeight)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    renderer.setSize(w, h, false)
  }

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
          std.opacity = 0.35
          std.transparent = true
        }
        std.depthWrite = std.opacity >= 1
        std.needsUpdate = true
      })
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
    fitCamera(camera, controls, pivot)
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
