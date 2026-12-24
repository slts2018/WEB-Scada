/**
 * Three.js 3D 场景：设计/运行共用底座。
 *
 * 设计端交互原则（尽量原生）：
 * - OrbitControls：左键旋转，中键平移，滚轮缩放；右键默认不绑定（设计端手掌模式下右键旋转视角、不选中）
 * - TransformControls：官方 connect + attach + 拖拽（不 disconnect、不自研轴拖）
 * - 点选：Raycaster；Shift/Ctrl+空白：框选（SelectionBox）
 * - 标注：官方 CSS2DRenderer
 * - 多选跟拖：在官方 objectChange 上做增量（业务薄封装）
 * - 渲染：按需 RAF（脏标记）；continuousRender 回退复用同一 tick
 */
import {
  AmbientLight,
  Box3,
  BoxGeometry,
  BoxHelper,
  Color,
  ConeGeometry,
  CylinderGeometry,
  DirectionalLight,
  DoubleSide,
  GridHelper,
  Group,
  MathUtils,
  Matrix3,
  Mesh,
  MeshStandardMaterial,
  MOUSE,
  Plane,
  PerspectiveCamera,
  Quaternion,
  PlaneGeometry,
  Raycaster,
  Scene,
  ShadowMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
  WebGLRenderer,
  type LOD,
  type Material,
  type Object3D,
  type Side,
} from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { SelectionBox } from 'three/examples/jsm/interactive/SelectionBox.js'
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js'
import type { Object3DNode, Page3D, Page3DPresentation, Transform3D } from '@web-scada/core'
import {
  DESIGN_GRID_Y,
  GROUND_TILE_Y,
  PAGE_GROUND_Y,
  isGroundTile,
  pinGroundTileTransform,
  resolvePage3DGround,
  resolvePage3DPresentation,
  resolvePanelContentSize,
  resolveSourceSize,
  resolveFlowAxisLocal,
  resolveFlowRibbon,
  resolveFlowSideBasis,
  resolveFlowStripe,
  sizeMetersFromObject3d,
} from '@web-scada/core'
import { isAdditivePointer, installPointerModifierTracker } from '@/shared/designer/designerHotkeys'
import { closestEulerDegrees, roundDeg } from '@/shared/three/eulerDegrees'
import { fitCameraToBox, unionObjectBoxes } from '@/shared/three/modelFit'
import { assignLiquidPartIds } from '@/shared/three/liquidPartIds'
import {
  advanceSpin,
  clearSpinPose,
  makeSpinHandle,
  spinGroupsFromLinks,
  spinGroupsFromRawNode,
  type SpinHandle,
} from '@/shared/three/createScene3DSpin'
import { classifyRuntimeTap } from '@/shared/three/runtimeTapGate'
import { disposeLoadedModelGraph, loadModelObject } from '@/shared/three/modelLoader'
import { applyScenePresentation } from '@/shared/three/scenePresentation'
import {
  installWebglContextRecovery,
  isWebGlContextLost,
  yieldToMain,
} from '@/shared/three/webglContextRecovery'
import { applyGroundSurfaceToMesh, createGroundPlaneMesh, disposeGroundMesh } from '@/shared/three/groundSurface'
import {
  buildObject3dPanelElement,
  disposePanelKonvaRuntime,
  getPanelKonvaRuntime,
  panelRuntimeIsInteractive,
  ensureObject3dPanelStyles,
  refreshPanelKonvaVisuals,
  setObject3dPanelValues,
  type Object3dPanelDomHandlers,
  type PanelWidgetRuntimeState,
} from '@/shared/three/object3dPanelUi'
import {
  createObject3dPanelBillboard,
  updateObject3dPanelBillboard,
  type Object3dPanelBillboard,
} from '@/shared/three/object3dPanelBillboard'
import {
  applyObject3DMaterial,
  clearObject3DMaterialMaps,
} from '@/shared/three/object3dMaterialApply'
import type {
  AnimationLinkFlow,
  EventBinding,
  EventTrigger,
  Page2D,
  TagValue,
  Widget2D,
} from '@web-scada/core'
import {
  ensureFlowOnObject,
  FLOW_DEFAULT_COLOR,
  FLOW_DEFAULT_DUTY,
  type FlowHandle,
} from '@/shared/three/flowMaterial'
import {
  ensureFlowRibbon,
  hideFlowRibbon,
  updateFlowRibbon,
} from '@/shared/three/flowRibbon'
import type { ResolvedFlow } from '@/shared/runtime/bindingEngine3d'

export type TransformGizmoMode = 'translate' | 'rotate' | 'scale'

/** 运行端交互诊断信息（?diag3d=1 面板 / 排障用） */
export interface RuntimeInteractInfo {
  phase: 'down' | 'up'
  hitId: string | null
  /** 命中的对象是否有单击/双击事件或输入连接 */
  clickable: boolean
  /** 命中的对象是否有拖拽写值连接 */
  dragLinks: boolean
  pointerType?: string
  travelPx?: number
  orbitDeg?: number
  targetShiftRatio?: number
  verdict?: 'tap' | 'rotate' | 'none'
  fired?: boolean
  reason?: string
}

export interface Scene3DHandlers {
  onSelect?: (
    objectId: string | null,
    meta?: { additive?: boolean; ids?: string[]; leafId?: string },
  ) => void
  onEmptyPointerDown?: (e: PointerEvent) => void
  onObjectClick?: (objectId: string) => void
  onObjectDblClick?: (objectId: string) => void
  /** 运行端：对象是否有单击/写值等交互（用于轻点候选，不改变 Orbit 键位） */
  isObjectClickable?: (objectId: string) => boolean
  /** 运行端交互诊断（轻点 / 旋转判定过程） */
  onRuntimeInteract?: (info: RuntimeInteractInfo) => void
  onTransformCommit?: (objectId: string, transform: Transform3D) => void
  onTransformsCommit?: (patches: Record<string, Transform3D>) => void
  resolveDragLinks?: (objectId: string) => {
    h?: { tagId: string; inMin: number; inMax: number; outMin: number; outMax: number }
    v?: { tagId: string; inMin: number; inMax: number; outMin: number; outMax: number }
    d?: { tagId: string; inMin: number; inMax: number; outMin: number; outMax: number }
  } | null
  onDragWrite?: (
    objectId: string,
    axis: 'h' | 'v' | 'd',
    tagId: string,
    value: number,
  ) => void
  /** 运行端：面板按钮（兼容） */
  onPanelButton?: (objectId: string, widget: Widget2D) => void
  /** 运行端：面板 Konva 图元事件（与 2D runtime 对齐） */
  onPanelWidgetEvent?: (
    objectId: string,
    widgetId: string,
    trigger: EventTrigger,
    events: EventBinding[],
  ) => void
  onPanelAnimationInput?: (objectId: string, widgetId: string) => void
  onPanelDragWrite?: (
    objectId: string,
    widgetId: string,
    axis: 'h' | 'v',
    tagId: string,
    value: number,
  ) => void
  /** 设计端：双击面板打开编辑器 */
  onPanelEdit?: (objectId: string) => void
  /** 解析面板绑定的 2D 页 */
  resolvePage2d?: (page2dId: string) => Page2D | null | undefined
  /** 设计端：同步当前轨道焦点（新增物体落点） */
  onSpawnHint?: (hint: { x: number; y: number; z: number }) => void
}

export interface Scene3DOptions {
  enableGizmo?: boolean
  /** 设计端 CSS2D 对象名；默认不显示，可用「名」按钮打开 */
  enableLabels?: boolean
  /**
   * 地面网格。默认与 enableGizmo 一致：设计端开、运行端关。
   */
  showGrid?: boolean
  /**
   * 选中时是否发光（emissive 高亮）。
   * 默认与 enableGizmo 一致：设计端开、运行端关。
   */
  selectionHighlight?: boolean
  /**
   * 回退：空闲也持续 RAF。默认 false（设计/运行都按需）。
   * 与按需共用同一 tick，只把续帧条件视为恒 true，不另开循环。
   */
  continuousRender?: boolean
  /**
   * 是否播放管道流动。默认：运行端开、设计端关。
   * 设计端仅在「实时预览」时打开，避免空闲 60fps。
   */
  enableFlow?: boolean
}

export interface Scene3DBundle {
  scene: Scene
  camera: PerspectiveCamera
  renderer: WebGLRenderer
  controls: OrbitControls
  setPage: (
    page: Page3D,
    resolveModelUrl: (resourceId: string) => string | undefined,
    onProgress?: (event: SceneObjectLoadEvent) => void,
  ) => Promise<void>
  /** 增量挂载（粘贴/新增），不清场景、不改相机 */
  mountObject: (
    node: Object3DNode,
    resolveModelUrl: (resourceId: string) => string | undefined,
    parentId?: string | null,
    onProgress?: (event: SceneObjectLoadEvent) => void,
  ) => Promise<void>
  /** 增量卸载（删除），含子树 */
  unmountObjects: (objectIds: string[]) => void
  /** 清掉同 id 重复挂载的残影（粘贴竞态等） */
  pruneDuplicateRoots: (keepIds?: Set<string>) => void
  /** 调整父子（组合/解组），对象已在场景中时用 */
  reparentObject: (objectId: string, parentId: string | null) => void
  selectObject: (objectId: string | null, opts?: { gizmo?: boolean }) => void
  selectObjects: (objectIds: string[], opts?: { gizmo?: boolean }) => void
  applyVisual: (
    objectId: string,
    visual: Object3DNode,
    opts?: { applyModelColor?: boolean },
  ) => void
  setGizmoMode: (mode: TransformGizmoMode) => void
  /** 手掌：卸下手柄。左键点选/框选仍可用；右键只旋转视角、不选中 */
  setHandMode: (on: boolean) => void
  getGizmoMode: () => TransformGizmoMode
  getObjectIds: () => string[]
  getSelectedObjectIds: () => string[]
  raycastAt: (clientX: number, clientY: number) => string | null
  /** 屏幕像素矩形（相对 canvas）→ 官方 SelectionBox */
  pickIdsInScreenRect: (rect: { x: number; y: number; width: number; height: number }) => string[]
  isGizmoDragging: () => boolean
  fitView: (objectIds?: string[]) => boolean
  /** 新增对象落点参考：当前轨道焦点在地面附近的 xz */
  getSpawnHint: () => { x: number; y: number; z: number }
  getObject3D: (objectId: string) => Object3D | undefined
  /** 应用页内相机默认视角 */
  applyPageCamera: (page: Page3D) => void
  /** 应用场景观感（环境/阳光/阴影） */
  applyPresentation: (pres?: Page3D['presentation']) => void
  /** 应用页面级地面（平面+材质，不计模型进度） */
  applyPageGround: (ground?: Page3D['ground']) => void
  setLabelsVisible: (visible: boolean) => void
  getLabelsVisible: () => boolean
  /** 重建单个对象的跟镜头面板 DOM（属性变更后） */
  syncPanel: (node: Object3DNode) => void
  /** 刷新面板内数值显示（旧 DOM）；Konva 请用 refreshPanel */
  setPanelValues: (
    objectId: string,
    values: Record<string, string | PanelWidgetRuntimeState>,
  ) => void
  /** 用 Tag 刷新面板 Konva 绑定视觉 */
  refreshPanel: (objectId: string, getTag: (id: string) => TagValue | undefined) => void
  /** 设计端实时预览 / 运行端：播放管道流动；关闭后停止持续 RAF */
  setFlowPlayback: (on: boolean) => void
  getFlowPlayback: () => boolean
  getFlowObjectCount: () => number
  /** 面板 CSS zoom / Konva setWorldScale 写入统计（确认量化后跳过冗余布局） */
  getPanelScaleStats: () => { writes: number; skips: number }
  /**
   * 请求下一帧绘制。绕过工厂改 scene 时必须手动调。
   * 多次调用合并到下一帧（最终一致，非每变必渲）。
   */
  invalidate: () => void
  getGizmoStatus: () => {
    enabled: boolean
    attached: boolean
    helperVisible: boolean
    helperInScene: boolean
    selectedId: string | null
    wanted: boolean
    mapHasSelected: boolean
    mapSize: number
    error: string | null
    lastPickId: string | null
    lastPointerNote: string
    pointerDownCount: number
    selectedPrimitive: string | null
  }
  dispose: () => void
}

const USER_DATA_ID = 'scadaObjectId'
const USER_DATA_ORIG_MAT = 'scadaOrigMat'
/** 工程里的角度（度）。平移松手时写回这个，不再从弧度反算 */
const USER_DATA_ROT_DEG = 'scadaRotationDeg'

type OrigMatSnapshot = {
  color: Color
  opacity: number
  transparent: boolean
  emissive: Color
  metalness: number
  roughness: number
  side: Side
} | null

function cacheOriginalMaterials(root: Object3D) {
  root.traverse((child) => {
    const mesh = child as Mesh
    if (!mesh.isMesh || mesh.userData[USER_DATA_ORIG_MAT]) return
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    mesh.userData[USER_DATA_ORIG_MAT] = mats.map((m) => {
      const std = m as MeshStandardMaterial
      if (!std?.isMeshStandardMaterial) return null
      return {
        color: std.color.clone(),
        opacity: std.opacity,
        transparent: std.transparent,
        emissive: std.emissive.clone(),
        metalness: std.metalness,
        roughness: std.roughness,
        side: std.side,
      } satisfies NonNullable<OrigMatSnapshot>
    }) as OrigMatSnapshot[]
  })
}

function disposeObject3DResources(root: Object3D) {
  clearObject3DMaterialMaps(root)
  disposeLoadedModelGraph(root)
}

function restoreOriginalMaterials(root: Object3D) {
  clearObject3DMaterialMaps(root)
  forEachOwnMesh(root, (mesh) => {
    const cached = mesh.userData[USER_DATA_ORIG_MAT] as OrigMatSnapshot[] | undefined
    if (!cached) return
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    mats.forEach((m, i) => {
      const std = m as MeshStandardMaterial
      const snap = cached[i]
      if (!std?.isMeshStandardMaterial || !snap) return
      std.color.copy(snap.color)
      std.opacity = snap.opacity
      std.transparent = snap.transparent
      std.emissive.copy(snap.emissive)
      std.metalness = snap.metalness
      std.roughness = snap.roughness
      std.side = snap.side
      std.map = null
      std.emissiveMap = null
      std.metalnessMap = null
      std.bumpMap = null
      std.needsUpdate = true
    })
  })
}

function applyNodeShadowFlags(root: Object3D, node: Object3DNode) {
  const cast = node.castShadow !== false
  const receive = node.receiveShadow !== false
  forEachOwnMesh(root, (mesh) => {
    mesh.castShadow = cast
    mesh.receiveShadow = receive
  })
}

function rememberRotation(obj: Object3D, rotation: [number, number, number]) {
  obj.userData[USER_DATA_ROT_DEG] = [rotation[0], rotation[1], rotation[2]]
}

function rememberedRotation(obj: Object3D): [number, number, number] {
  const saved = obj.userData[USER_DATA_ROT_DEG]
  if (
    Array.isArray(saved) &&
    saved.length >= 3 &&
    saved.every((n) => typeof n === 'number' && Number.isFinite(n))
  ) {
    return [saved[0], saved[1], saved[2]]
  }
  return [
    roundDeg(MathUtils.radToDeg(obj.rotation.x)),
    roundDeg(MathUtils.radToDeg(obj.rotation.y)),
    roundDeg(MathUtils.radToDeg(obj.rotation.z)),
  ]
}

function applyTransform(obj: Object3D, node: Object3DNode) {
  const t = isGroundTile(node) ? pinGroundTileTransform(node.transform) : node.transform
  const [px, py, pz] = t.position
  const [rx, ry, rz] = t.rotation
  const [sx, sy, sz] = t.scale
  obj.position.set(px, py, pz)
  // 工程模型存度；Three.js Euler 用弧度
  obj.rotation.set(MathUtils.degToRad(rx), MathUtils.degToRad(ry), MathUtils.degToRad(rz))
  rememberRotation(obj, [rx, ry, rz])
  obj.scale.set(sx, sy, sz)
  obj.visible = node.visible !== false
}

function readTransform(obj: Object3D, mode: TransformGizmoMode): Transform3D {
  const prev = rememberedRotation(obj)
  // 平移和缩放不改朝向。弧度再换回度会把 90 变成 90.000…，这里沿用工程里的度数。
  const rotation: [number, number, number] =
    mode === 'rotate'
      ? closestEulerDegrees(
          [
            MathUtils.radToDeg(obj.rotation.x),
            MathUtils.radToDeg(obj.rotation.y),
            MathUtils.radToDeg(obj.rotation.z),
          ],
          prev,
        )
      : [roundDeg(prev[0]), roundDeg(prev[1]), roundDeg(prev[2])]
  rememberRotation(obj, rotation)
  return {
    position: [obj.position.x, obj.position.y, obj.position.z],
    rotation,
    scale: [obj.scale.x, obj.scale.y, obj.scale.z],
  }
}

/**
 * 只走过本对象自己的网格。
 * 组合后子模型挂在父节点下，若整棵 traverse，父节点 opacity=0 会把子模型一起刷没。
 */
function forEachOwnMesh(root: Object3D, visit: (mesh: Mesh) => void) {
  const walk = (obj: Object3D, isRoot: boolean) => {
    if (!isRoot && obj.userData[USER_DATA_ID]) return
    if (obj.userData.scadaPanelBillboard) return
    const mesh = obj as Mesh
    if (mesh.isMesh) visit(mesh)
    for (const child of obj.children) walk(child, false)
  }
  walk(root, true)
}

/** 组合父节点：没有模型、opacity≈0，方块只是变换锚点 */
function isInvisibleGroupAnchor(node: Object3DNode | undefined): boolean {
  if (!node || node.panel || node.modelResourceId) return false
  return (node.children?.length ?? 0) > 0 && (node.style?.opacity ?? 1) <= 0.01
}

/**
 * 组合锚点是 1m 透明方块。BoxHelper / setFromObject 会把它算进包围盒，
 * 两个小模型组合后黄框就变成 1 米见方。空包围盒表示这块几何不参与测量，只量子模型。
 */
function ignoreGroupAnchorBounds(root: Object3D) {
  forEachOwnMesh(root, (mesh) => {
    if (mesh.geometry) mesh.geometry.boundingBox = new Box3()
  })
}

function setMeshColor(root: Object3D, color: string, opacity = 1) {
  forEachOwnMesh(root, (mesh) => {
    const mat = mesh.material
    const apply = (m: MeshStandardMaterial) => {
      m.color = new Color(color)
      m.transparent = opacity < 1
      m.opacity = opacity
      m.needsUpdate = true
    }
    if (Array.isArray(mat)) {
      for (const item of mat) {
        if ((item as MeshStandardMaterial).isMeshStandardMaterial) apply(item as MeshStandardMaterial)
      }
    } else if ((mat as MeshStandardMaterial)?.isMeshStandardMaterial) {
      apply(mat as MeshStandardMaterial)
    }
  })
}

/** 只改透明度，不碰顶点色/贴图色（GLTF 闪烁用） */
function setMeshOpacity(root: Object3D, opacity: number) {
  const o = Math.min(1, Math.max(0, opacity))
  forEachOwnMesh(root, (mesh) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const m of mats) {
      const std = m as MeshStandardMaterial
      if (!std?.isMeshStandardMaterial) continue
      std.transparent = o < 1
      std.opacity = o
      std.needsUpdate = true
    }
  })
}

function setMeshEmissive(root: Object3D, emissive: string | null) {
  const color = emissive ? new Color(emissive) : new Color(0x000000)
  forEachOwnMesh(root, (mesh) => {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const m of mats) {
      const std = m as MeshStandardMaterial
      if (std.isMeshStandardMaterial) {
        std.emissive = color.clone()
      }
    }
  })
}

function createPrimitiveMesh(node: Object3DNode): Object3D {
  // 纯面板 / 组合父节点：方块只作射线/手柄锚点，默认不画出来
  const panelAnchorOnly = Boolean(node.panel) && !node.modelResourceId
  const groupAnchorOnly =
    !node.modelResourceId && (node.children?.length ?? 0) > 0 && (node.style?.opacity ?? 1) <= 0.01
  const anchorOnly = panelAnchorOnly || groupAnchorOnly
  const color = node.style?.color || '#3d8bfd'
  const opacity = anchorOnly ? 0 : (node.style?.opacity ?? 1)
  const material = new MeshStandardMaterial({
    color: new Color(color),
    transparent: opacity < 1 || anchorOnly,
    opacity,
    depthWrite: opacity >= 1 && !anchorOnly,
  })

  if (node.primitive === 'arrow' && !anchorOnly) {
    // 杆 + 锥：本地 +Y 为尖端；工程默认 rotation.x=180° 时尖端朝下
    const group = new Group()
    const shaft = new Mesh(new CylinderGeometry(0.08, 0.08, 0.7, 12), material)
    shaft.position.y = -0.15
    const tip = new Mesh(new ConeGeometry(0.22, 0.45, 16), material.clone())
    tip.position.y = 0.42
    group.add(shaft, tip)
    group.userData.scadaArrow = true
    return group
  }

  let geometry
  switch (node.primitive) {
    case 'sphere':
      geometry = new SphereGeometry(0.6, 32, 16)
      break
    case 'cylinder':
      geometry = new CylinderGeometry(0.45, 0.45, 1.2, 24)
      break
    case 'box':
    default:
      geometry = new BoxGeometry(1, 1, 1)
      break
  }
  const mesh = new Mesh(geometry, material)
  if (panelAnchorOnly) mesh.userData.scadaPanelAnchor = true
  // 组合锚点是 1m 透明方块，留着射线会把模型之间的空白点击吃掉，轨道旋转跟着失效
  if (groupAnchorOnly) {
    mesh.raycast = () => {}
    ignoreGroupAnchorBounds(mesh)
  }
  return mesh
}

/** 设计端加载三维对象时逐条回调。运行端不传则无行为变化。 */
export interface SceneObjectLoadEvent {
  phase: 'start' | 'done'
  index: number
  total: number
  id: string
  name: string
  kind: string
  ok: boolean
  /** 本页需要用到的模型种数（去重后的 modelResourceId） */
  uniqueTotal?: number
  /** 本轮加载中已遇到的模型种数 */
  uniqueParsed?: number
}

interface SceneLoadCursor {
  total: number
  next: number
  uniqueTotal: number
  uniqueSeen: Set<string>
  report?: (event: SceneObjectLoadEvent) => void
}

function objectLoadKind(node: Object3DNode): string {
  if (isGroundTile(node)) return '地面板块'
  if (node.liquid) return '液位'
  if (node.modelResourceId) return '模型'
  if (node.panel && !node.primitive) return '面板'
  if (node.primitive === 'sphere') return '球体'
  if (node.primitive === 'cylinder') return '圆柱'
  if (node.primitive === 'arrow') return '箭头'
  if (node.primitive === 'box') return '立方体'
  return '对象'
}

function countObject3dNodes(nodes: Object3DNode[]): number {
  let total = 0
  const walk = (list: Object3DNode[]) => {
    for (const node of list) {
      total += 1
      if (node.children?.length) walk(node.children)
    }
  }
  walk(nodes)
  return total
}

/** 加载进度分母：地面板块不是重模型，不计入「种模型」或对象就位进度。 */
function countProgressObject3dNodes(nodes: Object3DNode[]): number {
  let total = 0
  const walk = (list: Object3DNode[]) => {
    for (const node of list) {
      if (!isGroundTile(node)) total += 1
      if (node.children?.length) walk(node.children)
    }
  }
  walk(nodes)
  return total
}

function countUniqueModelResourceIds(nodes: Object3DNode[]): number {
  const ids = new Set<string>()
  const walk = (list: Object3DNode[]) => {
    for (const node of list) {
      const id = node.modelResourceId?.trim()
      if (id) ids.add(id)
      if (node.children?.length) walk(node.children)
    }
  }
  walk(nodes)
  return ids.size
}

/**
 * Official TransformControls pickers are much fatter than the visible handles
 * (translate/scale: CylinderGeometry(0.2, 0, 0.6) vs shaft 0.0075 / arrow 0.04;
 * rotate: TorusGeometry tube 0.1 vs visible 0.0075, plus SphereGeometry(0.25) for XYZE).
 * Mutate picker geometries in-place so the hit area hugs the visible gizmo.
 * Call once after constructing the controls; mode switches / re-attach reuse the same meshes.
 */
function shrinkTransformControlPickers(controls: TransformControls) {
  const gizmo = (controls as unknown as { _gizmo?: { picker?: Record<string, Object3D> } })._gizmo
  const pickerMap = gizmo?.picker
  if (!pickerMap) return

  const scratch = new Vector3()
  const size = new Vector3()
  const center = new Vector3()
  const normal = new Vector3()
  const planar = new Vector3()
  const ringPoint = new Vector3()
  const offset = new Vector3()

  type PickerGeom = {
    type?: string
    parameters?: {
      radiusTop?: number
      radiusBottom?: number
      radius?: number
      tube?: number
      width?: number
      height?: number
      depth?: number
    }
    attributes: {
      position?: {
        count: number
        getX: (i: number) => number
        getY: (i: number) => number
        getZ: (i: number) => number
        setXYZ: (i: number, x: number, y: number, z: number) => void
        needsUpdate: boolean
      }
    }
    boundingBox: { getSize: (t: Vector3) => Vector3; getCenter: (t: Vector3) => Vector3 } | null
    computeBoundingBox: () => void
    computeBoundingSphere: () => void
  }

  const finish = (geometry: PickerGeom, mesh: Object3D) => {
    if (geometry.attributes.position) geometry.attributes.position.needsUpdate = true
    geometry.computeBoundingBox()
    geometry.computeBoundingSphere()
    mesh.userData.scadaPickerShrunk = true
  }

  const shrinkTowardLongAxis = (geometry: PickerGeom, radiusScale: number) => {
    const pos = geometry.attributes.position
    if (!pos) return
    geometry.computeBoundingBox()
    const box = geometry.boundingBox
    if (!box) return
    box.getSize(size)
    box.getCenter(center)
    let axis: 'x' | 'y' | 'z' = 'x'
    if (size.y >= size.x && size.y >= size.z) axis = 'y'
    else if (size.z >= size.x && size.z >= size.y) axis = 'z'
    for (let i = 0; i < pos.count; i++) {
      let x = pos.getX(i)
      let y = pos.getY(i)
      let z = pos.getZ(i)
      if (axis !== 'x') x = center.x + (x - center.x) * radiusScale
      if (axis !== 'y') y = center.y + (y - center.y) * radiusScale
      if (axis !== 'z') z = center.z + (z - center.z) * radiusScale
      pos.setXYZ(i, x, y, z)
    }
  }

  const scaleFromPoint = (geometry: PickerGeom, origin: Vector3, factor: number) => {
    const pos = geometry.attributes.position
    if (!pos) return
    for (let i = 0; i < pos.count; i++) {
      pos.setXYZ(
        i,
        origin.x + (pos.getX(i) - origin.x) * factor,
        origin.y + (pos.getY(i) - origin.y) * factor,
        origin.z + (pos.getZ(i) - origin.z) * factor,
      )
    }
  }

  const shrinkTorusTube = (geometry: PickerGeom, newTube: number) => {
    const oldTube = geometry.parameters?.tube
    const ringR = geometry.parameters?.radius
    const pos = geometry.attributes.position
    if (!oldTube || oldTube <= 0 || !ringR || !pos) return
    const factor = newTube / oldTube
    geometry.computeBoundingBox()
    const box = geometry.boundingBox
    if (!box) return
    box.getSize(size)
    if (size.x <= size.y && size.x <= size.z) normal.set(1, 0, 0)
    else if (size.y <= size.x && size.y <= size.z) normal.set(0, 1, 0)
    else normal.set(0, 0, 1)
    for (let i = 0; i < pos.count; i++) {
      scratch.set(pos.getX(i), pos.getY(i), pos.getZ(i))
      const along = scratch.dot(normal)
      planar.copy(scratch).addScaledVector(normal, -along)
      if (planar.lengthSq() < 1e-12) continue
      ringPoint.copy(planar).setLength(ringR)
      offset.copy(scratch).sub(ringPoint).multiplyScalar(factor)
      scratch.copy(ringPoint).add(offset)
      pos.setXYZ(i, scratch.x, scratch.y, scratch.z)
    }
  }

  // Picker vs visible (Three r172): cylinder radius 0.2 vs shaft 0.0075 / arrow 0.04;
  // torus tube 0.1 vs 0.0075; XYZE sphere 0.25 (no solid visible); XYZ octahedron 0.2 vs 0.1;
  // scale cube 0.2 vs 0.1; plane box 0.2 vs 0.15.
  const CYLINDER_RADIUS_SCALE = 0.06 / 0.2
  const TORUS_TUBE = 0.03
  const XYZ_OCTA_SCALE = 0.12 / 0.2
  const XYZE_SPHERE_SCALE = 0.12 / 0.25
  const SCALE_CUBE_SCALE = 0.12 / 0.2
  const PLANE_SCALE = 0.16 / 0.2

  for (const mode of ['translate', 'rotate', 'scale'] as const) {
    const group = pickerMap[mode]
    if (!group) continue
    group.traverse((obj) => {
      const mesh = obj as Mesh
      const geometry = mesh.geometry as PickerGeom | undefined
      if (!geometry?.attributes?.position || mesh.userData.scadaPickerShrunk) return
      const typ = geometry.type || ''
      const params = geometry.parameters || {}
      if (typ === 'CylinderGeometry' || params.radiusTop !== undefined || params.radiusBottom !== undefined) {
        shrinkTowardLongAxis(geometry, CYLINDER_RADIUS_SCALE)
      } else if (typ === 'TorusGeometry' || params.tube !== undefined) {
        shrinkTorusTube(geometry, TORUS_TUBE)
      } else if (typ === 'SphereGeometry') {
        scaleFromPoint(geometry, center.set(0, 0, 0), XYZE_SPHERE_SCALE)
      } else if (typ === 'OctahedronGeometry') {
        scaleFromPoint(geometry, center.set(0, 0, 0), XYZ_OCTA_SCALE)
      } else if (params.width !== undefined && params.height !== undefined && params.depth !== undefined) {
        const thin = Math.min(params.width, params.height, params.depth)
        const thick = Math.max(params.width, params.height, params.depth)
        if (thin < thick * 0.2) {
          geometry.computeBoundingBox()
          const box = geometry.boundingBox
          if (!box) return
          box.getCenter(center)
          box.getSize(size)
          let thinAxis: 'x' | 'y' | 'z' = 'z'
          if (size.x <= size.y && size.x <= size.z) thinAxis = 'x'
          else if (size.y <= size.x && size.y <= size.z) thinAxis = 'y'
          const pos = geometry.attributes.position
          for (let i = 0; i < pos.count; i++) {
            let x = pos.getX(i)
            let y = pos.getY(i)
            let z = pos.getZ(i)
            if (thinAxis !== 'x') x = center.x + (x - center.x) * PLANE_SCALE
            if (thinAxis !== 'y') y = center.y + (y - center.y) * PLANE_SCALE
            if (thinAxis !== 'z') z = center.z + (z - center.z) * PLANE_SCALE
            pos.setXYZ(i, x, y, z)
          }
        } else {
          scaleFromPoint(geometry, center.set(0, 0, 0), SCALE_CUBE_SCALE)
        }
      } else {
        return
      }
      finish(geometry, mesh)
    })
  }
}

function markSceneGpuDirty(root: Object3D) {
  root.traverse((obj) => {
    const mesh = obj as Mesh
    if (!mesh.isMesh) return
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
    for (const mat of mats) {
      if (!mat) continue
      mat.needsUpdate = true
      const rec = mat as unknown as Record<string, { isTexture?: boolean; needsUpdate?: boolean }>
      for (const key of Object.keys(rec)) {
        const value = rec[key]
        if (value && value.isTexture) value.needsUpdate = true
      }
    }
  })
}

export function createScene3D(
  container: HTMLElement,
  handlers: Scene3DHandlers = {},
  options: Scene3DOptions = {},
): Scene3DBundle {
  const width = container.clientWidth || 640
  const height = container.clientHeight || 360
  const enableGizmo = options.enableGizmo === true
  if (enableGizmo) installPointerModifierTracker()
  const continuousRender = options.continuousRender === true
  const selectionHighlight = options.selectionHighlight ?? enableGizmo
  let labelsVisible = Boolean(options.enableLabels) && enableGizmo
  // 运行端默认播放；设计端默认关闭，由 Canvas3DBoard 在实时预览时打开
  let flowPlayback = options.enableFlow ?? !enableGizmo

  const scene = new Scene()
  scene.background = new Color(0x12151c)

  const camera = new PerspectiveCamera(50, width / height, 0.1, 10000)
  camera.position.set(6, 5, 8)

  const renderer = new WebGLRenderer({ antialias: true })
  // 液位层用材质级裁剪面（世界水平面）切液面，必须开局部裁剪
  renderer.localClippingEnabled = true
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
  renderer.setSize(width, height, false)
  container.style.position = 'relative'
  container.style.width = '100%'
  container.style.height = '100%'
  container.style.overflow = 'hidden'
  renderer.domElement.style.display = 'block'
  renderer.domElement.style.position = 'absolute'
  renderer.domElement.style.left = '0'
  renderer.domElement.style.top = '0'
  renderer.domElement.style.width = '100%'
  renderer.domElement.style.height = '100%'
  container.appendChild(renderer.domElement)

  // 官方 CSS2D：对象名标注层（必须透明，且不可盖住布局）
  const labelRenderer = new CSS2DRenderer()
  labelRenderer.setSize(width, height)
  const labelEl = labelRenderer.domElement
  labelEl.style.position = 'absolute'
  labelEl.style.left = '0'
  labelEl.style.top = '0'
  labelEl.style.width = '100%'
  labelEl.style.height = '100%'
  labelEl.style.margin = '0'
  labelEl.style.padding = '0'
  labelEl.style.border = '0'
  labelEl.style.background = 'transparent'
  labelEl.style.pointerEvents = 'none'
  labelEl.style.overflow = 'hidden'
  labelEl.style.zIndex = '1'
  container.appendChild(labelEl)
  const labelMap = new Map<string, CSS2DObject>()
  const panelMap = new Map<string, Object3dPanelBillboard>()
  /** Konva 源 DOM 放在画布外，只给贴图采样，不作为 CSS2D 叠加层 */
  const panelHostLayer = document.createElement('div')
  panelHostLayer.className = 'scada-3d-panel-offscreen'
  panelHostLayer.style.cssText =
    'position:absolute;left:-10000px;top:0;width:auto;height:auto;overflow:visible;pointer-events:none;opacity:1;'
  container.appendChild(panelHostLayer)
  /** 已应用到面板的量化 zoom；未变化则跳过 style.zoom / setWorldScale */
  const lastPanelZoom = new Map<string, number>()
  let panelScaleWrites = 0
  let panelScaleSkips = 0
  /** setPage / mountObject 写入，供面板图片解析 */
  let resolveResourceUrlFn: ((resourceId: string) => string | undefined) | undefined
  /** 材质贴图异步加载取消 */
  const materialApplyCancel = new Map<string, () => void>()

  /** 管道流动：按物体 id 记录材质句柄，tick 里推进时间并保持出帧 */
  const flowObjects = new Map<string, FlowHandle>()
  /** 持续旋转：按对象累计角度，每帧推进 */
  const spinObjects = new Map<string, SpinHandle[]>()
  let lastSpinNow = 0
  /** 算"管壁朝向相机那一面"的绕管角用的临时量（每帧复用，避免 GC） */
  const flowFaceDir = new Vector3()
  const flowFacePerp = new Vector3()
  /**
   * 贴皮箭头贴在"管壁朝向相机的那一点"上。
   * 这一圈角度是每帧随相机变的，所以必须放在 tick 里算：
   * 固定在某个角度上时，只要相机转到那个角的侧面，箭头就会跑到管子轮廓线上，
   * 正面看只剩一条亮线（用户反馈的"箭头是贴皮，看着却是一条线 / 有光晕"）。
   */
  const updateFlowFaceAngles = () => {
    for (const [id, handle] of flowObjects) {
      const obj = objectMap.get(id)
      if (!obj) continue
      const u = handle.uniforms
      if (u.uFlowEnabled.value <= 0.5) continue
      flowFaceDir.subVectors(camera.position, u.uFlowCenter.value)
      const along = flowFaceDir.dot(u.uFlowAxis.value)
      flowFacePerp.copy(flowFaceDir).addScaledVector(u.uFlowAxis.value, -along)
      if (flowFacePerp.lengthSq() < 1e-8) {
        // 相机基本落在管子轴线上：这一帧没有"看得见的一面"，保持上一帧的角
        continue
      }
      u.uFlowFaceAng.value =
        Math.atan2(flowFacePerp.dot(u.uFlowB2.value), flowFacePerp.dot(u.uFlowB1.value)) /
        Math.PI
    }
  }

  let handMode = false
  const controls = new OrbitControls(camera, renderer.domElement)
  // 组态操作要跟手：松手即停，不要惯性滑动
  controls.enableDamping = false
  controls.target.set(0, 0.5, 0)
  /**
   * 视角键位（设计端 / 运行端相同，不改键位）：
   * - 左键：旋转（运行端在松手且位移小时再判单击，不抢 Orbit）
   * - 中键：平移
   * - 滚轮：远近
   * - 右键：默认不绑定（设计端菜单）；手掌模式下改为旋转视角，不选中模型
   */
  type OrbitInternal = OrbitControls & {
    _onPointerDown: (ev: PointerEvent) => void
    disconnect: () => void
    connect: () => void
  }
  const orbit = controls as OrbitInternal
  orbit.disconnect()
  const orbitNativePointerDown = orbit._onPointerDown.bind(orbit)
  const orbitRightIsRotate = () => enableGizmo && handMode
  const applyOrbitMouseButtons = () => {
    controls.mouseButtons = {
      LEFT: MOUSE.ROTATE,
      MIDDLE: MOUSE.PAN,
      RIGHT: orbitRightIsRotate() ? MOUSE.ROTATE : (-1 as unknown as null),
    }
  }
  orbit._onPointerDown = (ev: PointerEvent) => {
    if (ev.button === 2 && !orbitRightIsRotate()) {
      ev.preventDefault()
      return
    }
    orbitNativePointerDown(ev)
  }
  orbit.connect()
  applyOrbitMouseButtons()

  const onBlockRightButton = (e: Event) => {
    if ((e as PointerEvent).button !== 2) return
    if (orbitRightIsRotate()) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  for (const el of [renderer.domElement, container] as HTMLElement[]) {
    el.addEventListener('pointerdown', onBlockRightButton, true)
    el.addEventListener('mousedown', onBlockRightButton, true)
  }
  console.info('[scada-3d] orbit: 左键旋转 | 中键平移 | 滚轮远近 | 右键菜单（手掌模式右键旋转）')

  // 必须在 Orbit change 监听之前声明：presentation/限位若触发 update 会同步派发 change
  let dirty = false
  let lodDirty = false
  let orbitPointer = false

  const onOrbitStart = () => {
    orbitPointer = true
    invalidate()
  }
  const onOrbitEnd = () => {
    orbitPointer = false
    invalidate()
  }
  const onOrbitChange = () => {
    lodDirty = true
    invalidate()
  }
  controls.addEventListener('start', onOrbitStart)
  controls.addEventListener('end', onOrbitEnd)
  controls.addEventListener('change', onOrbitChange)

  // 定期把视角焦点同步给 store（新增物体落点），不 dirty 工程
  let spawnHintTimer: ReturnType<typeof setInterval> | null = null
  if (enableGizmo) {
    spawnHintTimer = setInterval(() => {
      handlers.onSpawnHint?.({
        x: controls.target.x,
        y: controls.target.y,
        z: controls.target.z,
      })
    }, 400)
  }

  const ambient = new AmbientLight(0xffffff, 0.45)
  scene.add(ambient)
  const dir = new DirectionalLight(0xffffff, 1.05)
  dir.position.set(8, 14, 6)
  scene.add(dir)

  // 阴影接收面（网格下方）。边长由网格范围决定，默认与原来的 40 米一致
  const shadowFloor = new Mesh(new PlaneGeometry(40, 40), new ShadowMaterial({ opacity: 0.32 }))
  shadowFloor.rotation.x = -Math.PI / 2
  shadowFloor.position.y = -0.002
  shadowFloor.receiveShadow = true
  shadowFloor.userData.floorSize = 40
  scene.add(shadowFloor)

  /** 地面网格：颜色或范围变更时重建；显隐由 presentation / options.showGrid 共同决定 */
  let gridHelper: GridHelper | null = null
  let gridSig = ''
  const syncGrid = (pres?: Page3DPresentation | null) => {
    const p = resolvePage3DPresentation(pres)
    const visible = options.showGrid ?? p.gridVisible
    const size = p.gridSize
    const nextSig = `${p.gridColor}|${p.gridDivisionColor}|${size}`
    if (!gridHelper || gridSig !== nextSig) {
      if (gridHelper) {
        scene.remove(gridHelper)
        gridHelper.geometry.dispose()
        const gmat = gridHelper.material
        if (Array.isArray(gmat)) gmat.forEach((m) => m.dispose())
        else gmat.dispose()
        gridHelper = null
      }
      gridHelper = new GridHelper(size, size, p.gridColor, p.gridDivisionColor)
      gridHelper.name = 'scada-grid'
      gridHelper.position.y = DESIGN_GRID_Y
      gridHelper.renderOrder = 2
      scene.add(gridHelper)
      gridSig = nextSig
    }
    gridHelper.position.y = DESIGN_GRID_Y
    gridHelper.visible = visible
    const floorSize = size * 2
    if (shadowFloor.userData.floorSize !== floorSize) {
      shadowFloor.geometry.dispose()
      shadowFloor.geometry = new PlaneGeometry(floorSize, floorSize)
      shadowFloor.userData.floorSize = floorSize
    }
  }
  syncGrid(null)

  const presentation = applyScenePresentation(renderer, scene, dir, ambient, {
    shadowFloor,
    controls,
  })

  const pageGround = createGroundPlaneMesh({ skipPick: true })
  pageGround.name = 'scada-page-ground'
  pageGround.visible = false
  scene.add(pageGround)
  let currentPageGround: Page3D['ground'] | undefined
  let lastAppliedPresentation: Page3D['presentation'] | undefined

  const syncPageGround = (ground?: Page3D['ground']) => {
    currentPageGround = ground
    const resolved = resolvePage3DGround(ground)
    if (!resolved.enabled) {
      pageGround.visible = false
      // 关闭页面地面时，把半透明阴影接收面按当前观感还原
      presentation.apply(lastAppliedPresentation)
      return
    }
    pageGround.visible = true
    shadowFloor.visible = false
    applyGroundSurfaceToMesh(pageGround, ground, {
      width: resolved.sizeX,
      depth: resolved.sizeZ,
      y: PAGE_GROUND_Y,
      resolveUrl: (id) => resolveResourceUrlFn?.(id),
      onApplied: () => invalidate(),
    })
    pageGround.position.set(resolved.positionX, PAGE_GROUND_Y, resolved.positionZ)
    pageGround.rotation.set(0, MathUtils.degToRad(resolved.rotationY), 0)
    // 覆盖平移后的地面范围，避免出阴影相机就没影子
    const cam = dir.shadow.camera
    const halfX = resolved.sizeX / 2
    const halfZ = resolved.sizeZ / 2
    const need =
      Math.max(
        Math.abs(resolved.positionX - halfX),
        Math.abs(resolved.positionX + halfX),
        Math.abs(resolved.positionZ - halfZ),
        Math.abs(resolved.positionZ + halfZ),
      ) + 4
    if (need > Math.abs(cam.right)) {
      cam.left = -need
      cam.right = need
      cam.top = need
      cam.bottom = -need
      cam.far = Math.max(cam.far, need * 2)
      cam.updateProjectionMatrix()
    }
  }

  const root = new Group()
  root.name = 'scada-objects'
  scene.add(root)

  // 官方框选：只扫业务对象根，避开网格/灯光/手柄（API 类型写 Scene，运行只需 Object3D 树）
  const selectionBox = new SelectionBox(camera, root as unknown as Scene)

  const raycaster = new Raycaster()
  const pointer = new Vector2()
  const nodeMap = new Map<string, Object3DNode>()
  const objectMap = new Map<string, Object3D>()
  /** 需每帧 lod.update(camera) */
  const lodList: LOD[] = []
  /** 防止 paste + sync 并发对同一 id 挂两份（移动/删除后会留下残影） */
  const mountingIds = new Set<string>()
  let selectedId: string | null = null
  let selectedIds: string[] = []
  let gizmoMode: TransformGizmoMode = 'translate'
  let raf = 0
  let disposed = false
  /** 离开页面或重新 setPage 时中止未完成的模型请求，并丢弃旧一轮挂载 */
  let loadAbort = new AbortController()
  let loadGeneration = 0

  const beginModelLoadCycle = () => {
    try {
      loadAbort.abort()
    } catch {
      /* ignore */
    }
    loadAbort = new AbortController()
    return ++loadGeneration
  }

  const isLoadCancelled = (gen?: number, signal?: AbortSignal) =>
    disposed || signal?.aborted === true || (gen != null && gen !== loadGeneration)
  let suppressTimer: ReturnType<typeof setTimeout> | null = null
  let gizmoDragging = false
  let gizmoWanted = false
  let attachedObjectId: string | null = null
  let attachError: string | null = null
  let multiDragStarts: Map<
    string,
    { position: Vector3; rotation: Vector3; quaternion: Quaternion; scale: Vector3 }
  > | null = null
  let primaryDragStart: {
    position: Vector3
    rotation: Vector3
    quaternion: Quaternion
    scale: Vector3
  } | null = null

  let transformControls: TransformControls | null = null
  let gizmoHelper: Object3D | null = null
  /** 多选时手柄挂在选区中心（参考 Unity 等） */
  const selectionPivot = new Group()
  selectionPivot.name = '__scadaSelectionPivot'
  selectionPivot.userData.scadaInternal = true
  scene.add(selectionPivot)
  let pivotDragStart: {
    position: Vector3
    rotation: Vector3
    scale: Vector3
  } | null = null
  let multiWorldStarts: Map<string, Vector3> | null = null


  const stripSpinBeforeCapture = (obj: Object3D) => {
    const id = obj.userData[USER_DATA_ID] as string | undefined
    if (!id) return
    const handles = spinObjects.get(id)
    if (!handles) return
    for (const handle of handles) clearSpinPose(obj, handle)
  }

  const snapshotLocal = (obj: Object3D) => {
    stripSpinBeforeCapture(obj)
    return {
      position: obj.position.clone(),
      rotation: new Vector3(obj.rotation.x, obj.rotation.y, obj.rotation.z),
      quaternion: obj.quaternion.clone(),
      scale: obj.scale.clone(),
    }
  }

  /**
   * 超过这个数量就不逐个画选中黄框、也不给每根管子叠自发光。
   * 管网批量常见 100+（本页管道约 376、法兰可达 1000+），全量高亮会卡死后续操作。
   */
  const SELECTION_BOX_LIMIT = 24

  const selectionWorldCenter = (ids: string[]) => {
    const box = new Box3()
    let any = false
    // 大批量多选：用世界坐标重心即可，避免对每根管子 setFromObject 遍历网格
    const useBounds = ids.length <= SELECTION_BOX_LIMIT
    for (const id of ids) {
      const obj = objectMap.get(id)
      if (!obj) continue
      if (useBounds) {
        obj.updateMatrixWorld(true)
        const b = new Box3().setFromObject(obj)
        if (!b.isEmpty()) {
          box.union(b)
          any = true
          continue
        }
      }
      const p = new Vector3()
      obj.getWorldPosition(p)
      box.expandByPoint(p)
      any = true
    }
    if (!any || box.isEmpty()) return new Vector3()
    return box.getCenter(new Vector3())
  }

  const placeSelectionPivot = () => {
    const center = selectionWorldCenter(selectedIds)
    selectionPivot.position.copy(center)
    selectionPivot.rotation.set(0, 0, 0)
    selectionPivot.scale.set(1, 1, 1)
    selectionPivot.updateMatrixWorld(true)
  }

  if (enableGizmo) {
    // 官方用法：connect 保持开启，由 TC 自己处理手柄拖拽
    transformControls = new TransformControls(camera, renderer.domElement)
    transformControls.setMode('translate')
    // Default is 1; 1.25 made visible handles and (especially) hidden pickers oversized.
    transformControls.setSize(1)
    shrinkTransformControlPickers(transformControls)
    // 未选中时禁用，避免每次 pointerdown 都 setPointerCapture 干扰点选
    transformControls.enabled = false
    gizmoHelper = transformControls.getHelper()
    scene.add(gizmoHelper)

    transformControls.addEventListener('change', () => {
      updateSelectionHelpers()
      invalidate()
    })
    transformControls.addEventListener('dragging-changed', (event) => {
      const dragging = Boolean((event as { value?: boolean }).value)
      gizmoDragging = dragging
      controls.enabled = !dragging
      lodDirty = true
      updateSelectionHelpers()
      invalidate()
      if (dragging && selectedIds.length) {
        multiDragStarts = new Map()
        multiWorldStarts = new Map()
        for (const id of selectedIds) {
          const o = objectMap.get(id)
          if (!o) continue
          multiDragStarts.set(id, snapshotLocal(o))
          const wp = new Vector3()
          o.getWorldPosition(wp)
          multiWorldStarts.set(id, wp)
        }
        if (selectedIds.length > 1) {
          pivotDragStart = snapshotLocal(selectionPivot)
          primaryDragStart = null
        } else if (selectedId) {
          pivotDragStart = null
          const primary = objectMap.get(selectedId)
          primaryDragStart = primary ? snapshotLocal(primary) : null
        }
        lastPointerNote = `drag:${transformControls?.axis ?? '?'}`
      } else if (!dragging && selectedIds.length) {
        const patches: Record<string, Transform3D> = {}
        for (const id of selectedIds) {
          const o = objectMap.get(id)
          if (o) patches[id] = readTransform(o, gizmoMode)
        }
        if (handlers.onTransformsCommit && Object.keys(patches).length) {
          handlers.onTransformsCommit(patches)
        } else if (selectedId) {
          const obj = objectMap.get(selectedId)
          if (obj) handlers.onTransformCommit?.(selectedId, readTransform(obj, gizmoMode))
        }
        // 松手后把手柄重新钉到选区中心
        if (selectedIds.length > 1) placeSelectionPivot()
        multiDragStarts = null
        multiWorldStarts = null
        primaryDragStart = null
        pivotDragStart = null
        lastPointerNote = `idle`
        updateSelectionHelpers()
        invalidate()
      }
    })

    // 多选：手柄在中心枢轴；单选：原生拖主物体
    const pinSelectedGroundTiles = () => {
      for (const id of selectedIds) {
        const node = nodeMap.get(id)
        const o = objectMap.get(id)
        if (!o || !isGroundTile(node)) continue
        o.position.y = GROUND_TILE_Y
        o.rotation.x = 0
        o.rotation.z = 0
        o.scale.y = 1
      }
    }
    transformControls.addEventListener('objectChange', () => {
      lodDirty = true
      if (gizmoDragging) pinSelectedGroundTiles()
      updateSelectionHelpers()
      invalidate()
      if (!gizmoDragging || !multiDragStarts) return

      if (selectedIds.length > 1 && pivotDragStart) {
        const dPos = selectionPivot.position.clone().sub(pivotDragStart.position)
        const sx = selectionPivot.scale.x / Math.max(1e-6, pivotDragStart.scale.x)
        const sy = selectionPivot.scale.y / Math.max(1e-6, pivotDragStart.scale.y)
        const sz = selectionPivot.scale.z / Math.max(1e-6, pivotDragStart.scale.z)
        const center = pivotDragStart.position.clone()
        // 枢轴从 0 转起，四元数就是世界增量。分量相加会在 ±90° 跳成另一组欧拉角。
        const qDelta = selectionPivot.quaternion

        for (const id of selectedIds) {
          const o = objectMap.get(id)
          const start = multiDragStarts.get(id)
          const startWorld = multiWorldStarts?.get(id)
          if (!o || !start) continue

          if (gizmoMode === 'translate') {
            // 枢轴与多数对象同属场景根，局部位移可直接叠加
            o.position.copy(start.position).add(dPos)
          } else if (gizmoMode === 'rotate') {
            if (startWorld) {
              const offset = startWorld.clone().sub(center).applyQuaternion(qDelta)
              o.position.copy(center.clone().add(offset))
            }
            o.quaternion.copy(qDelta).multiply(start.quaternion)
          } else {
            o.scale.set(
              Math.max(1e-4, start.scale.x * sx),
              Math.max(1e-4, start.scale.y * sy),
              Math.max(1e-4, start.scale.z * sz),
            )
            if (startWorld) {
              const offset = startWorld.clone().sub(center)
              offset.x *= sx
              offset.y *= sy
              offset.z *= sz
              o.position.copy(center.clone().add(offset))
            }
          }
        }
        if (gizmoDragging) pinSelectedGroundTiles()
        return
      }

      if (!selectedId || !primaryDragStart || selectedIds.length <= 1) return
      const primary = objectMap.get(selectedId)
      if (!primary) return
      const dPos = primary.position.clone().sub(primaryDragStart.position)
      const qDelta = primary.quaternion.clone().multiply(primaryDragStart.quaternion.clone().invert())
      const dScale = new Vector3(
        primary.scale.x / Math.max(1e-6, primaryDragStart.scale.x),
        primary.scale.y / Math.max(1e-6, primaryDragStart.scale.y),
        primary.scale.z / Math.max(1e-6, primaryDragStart.scale.z),
      )
      for (const id of selectedIds) {
        if (id === selectedId) continue
        const o = objectMap.get(id)
        const start = multiDragStarts.get(id)
        if (!o || !start) continue
        if (gizmoMode === 'translate') {
          o.position.copy(start.position).add(dPos)
        } else if (gizmoMode === 'rotate') {
          o.quaternion.copy(qDelta).multiply(start.quaternion)
        } else {
          o.scale.set(
            Math.max(1e-4, start.scale.x * dScale.x),
            Math.max(1e-4, start.scale.y * dScale.y),
            Math.max(1e-4, start.scale.z * dScale.z),
          )
        }
      }
      if (gizmoDragging) pinSelectedGroundTiles()
    })
  }

  let lastPickId: string | null = null
  let lastPointerNote = 'idle'
  let pointerDownCount = 0
  let suppressOrbitUntil = 0
  /** fitView 期间关掉阻尼，结束后再恢复 */
  let restoreDampingAfterSuppress = false
  let selectionHelpers: BoxHelper[] = []
  /** 当前已叠了选中自发光的对象（增量更新，避免每次扫描整页） */
  let highlightedIds = new Set<string>()

  const clearSelectionHelpers = () => {
    for (const h of selectionHelpers) {
      scene.remove(h)
      h.geometry.dispose()
      ;(h.material as Material).dispose()
    }
    selectionHelpers = []
  }

  const updateSelectionHelpers = () => {
    for (const h of selectionHelpers) h.update()
  }

  const syncSelectionHelpers = (ids: string[]) => {
    clearSelectionHelpers()
    // 运行端无选中框：仅设计端（selectionHighlight）显示黄框
    if (!selectionHighlight || !ids.length) {
      invalidate()
      return
    }
    // 多选很多时不铺一屋子黄框：管网批量会选中 100+ 根管子，逐个画黄框会糊成一大片，
    // 看上去像"模型外壳突然变大"。这种情况下只框主选对象，数量看状态栏 / 属性栏。
    const drawIds = ids.length > SELECTION_BOX_LIMIT ? ids.slice(0, 1) : ids
    for (const id of drawIds) {
      const obj = objectMap.get(id)
      if (!obj) continue
      const h = new BoxHelper(obj, 0xffcc33)
      scene.add(h)
      selectionHelpers.push(h)
    }
    invalidate()
  }

  const setRayFromEvent = (clientX: number, clientY: number) => {
    const rect = renderer.domElement.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1
    camera.updateMatrixWorld()
    raycaster.setFromCamera(pointer, camera)
    return true
  }

  /** 点选：仅 Raycaster（Three 基础能力） */
  const pickObjectAtClient = (
    clientX: number,
    clientY: number,
  ): { id: string; leafId: string; distance: number } | null => {
    if (!setRayFromEvent(clientX, clientY)) {
      lastPickId = null
      return null
    }
    root.updateMatrixWorld(true)
    const targets = [...objectMap.values()]
    const hits = targets.length ? raycaster.intersectObjects(targets, true) : []
    for (const hit of hits) {
      let cur: Object3D | null = hit.object
      while (cur && !cur.userData[USER_DATA_ID]) cur = cur.parent
      const rawId = cur?.userData[USER_DATA_ID] as string | undefined
      if (!rawId || nodeMap.get(rawId)?.visible === false) continue
      const id = outermostGroupId(rawId)
      if (nodeMap.get(id)?.visible === false) continue
      // 运行端：纯展示面板保持穿透（与原先 CSS 底板 pointer-events:none 一致）
      if (
        !enableGizmo &&
        (hit.object.userData.scadaPanelBillboard || hit.object.parent?.userData.scadaPanelBillboard)
      ) {
        const pan = panelMap.get(rawId) ?? panelMap.get(id)
        if (!pan || !panelRuntimeIsInteractive(pan.host)) continue
      }
      lastPickId = id
      return { id, leafId: rawId, distance: hit.distance }
    }
    lastPickId = null
    return null
  }

  const clearLabels = () => {
    for (const lab of labelMap.values()) {
      lab.parent?.remove(lab)
      lab.element.remove()
    }
    labelMap.clear()
  }

  const clearPanels = () => {
    for (const pan of panelMap.values()) {
      disposePanelKonvaRuntime(pan.host)
      pan.dispose()
      pan.host.remove()
    }
    panelMap.clear()
    lastPanelZoom.clear()
  }

  const removePanel = (objectId: string) => {
    const pan = panelMap.get(objectId)
    if (!pan) return
    disposePanelKonvaRuntime(pan.host)
    pan.dispose()
    pan.host.remove()
    panelMap.delete(objectId)
    lastPanelZoom.delete(objectId)
  }

  const panelDomHandlers = (): Object3dPanelDomHandlers => ({
    designerMode: enableGizmo,
    resolveResourceUrl: (resourceId) => resolveResourceUrlFn?.(resourceId),
    resolvePage2d: (page2dId) => handlers.resolvePage2d?.(page2dId),
    onSelect: (objectId) => {
      handlers.onSelect?.(objectId)
    },
    onEdit: (objectId) => {
      handlers.onPanelEdit?.(objectId)
    },
    onButton: (objectId, item) => {
      handlers.onPanelButton?.(objectId, item)
    },
    onWidgetEvent: (objectId, widgetId, trigger, events) => {
      handlers.onPanelWidgetEvent?.(objectId, widgetId, trigger, events)
    },
    onAnimationInput: (objectId, widgetId) => {
      handlers.onPanelAnimationInput?.(objectId, widgetId)
    },
    onDragWrite: (objectId, widgetId, axis, tagId, value) => {
      handlers.onPanelDragWrite?.(objectId, widgetId, axis, tagId, value)
    },
  })

  const syncPanelGizmoPass = () => {
    if (!enableGizmo) return
    ensureObject3dPanelStyles()
    // 手柄开启时所有面板内容穿透（大面板会盖住轴手柄）；标题仍可点选
    const pass = gizmoWanted
    for (const [, pan] of panelMap) {
      const el = pan.host
      if (!(el instanceof HTMLElement)) continue
      const panelEl =
        el.classList.contains('scada-3d-panel')
          ? el
          : el.querySelector('.scada-3d-panel')
      if (panelEl instanceof HTMLElement) {
        panelEl.classList.toggle('scada-3d-panel--pass-gizmo', pass)
      }
    }
  }

  /** 「看选中」时面板锚点盒子很小，把包围盒抬到这个尺寸，避免镜头贴到锚点上把面板放大出画面 */
  const PANEL_FOCUS_MIN_M = 4
  /** 设计稿像素尺寸（离屏 Konva 主机，用设计稿或 offset 宽高）。 */
  const panelLayoutSize = (host: HTMLElement, objectId?: string) => {
    const node = objectId ? nodeMap.get(objectId) : undefined
    if (node?.panel) {
      const size = resolvePanelContentSize(node.panel.width, node.panel.height)
      if (size.width >= 1 && size.height >= 1) return { width: size.width, height: size.height }
    }
    const panelEl =
      host.classList.contains('scada-3d-panel')
        ? host
        : host.querySelector('.scada-3d-panel')
    if (panelEl instanceof HTMLElement) {
      const width = panelEl.offsetWidth
      const height = panelEl.offsetHeight
      if (width >= 1 && height >= 1) return { width, height }
    }
    return null
  }

  /**
   * 视口封顶在 updateObject3dPanelBillboard 内完成（避免镜头贴到锚点时撑满屏幕）。
   */

  /**
   * 默认按世界尺寸钉在场景中：WebGL 广告牌网格有固定米制大小，拉近拉远与模型同步，并始终朝向镜头。
   * 仅当 panel.fixedScreenSize 为 true 时随距离缩放，保持屏幕像素大小不变。
   * Konva 提高 pixelRatio 抵近处糊边；量化后再 setWorldScale，避免 Orbit 每一帧都重建画布。
   * 极近时若超过整个视口才封顶，不用「贴边就缩小」把远处面板撑大。
   */
  const PANEL_ZOOM_STEP = 0.005
  const quantizePanelZoom = (s: number) => {
    if (!Number.isFinite(s) || s <= 0) return 1
    if (Math.abs(s - 1) < 0.001) return 1
    return Math.round(s / PANEL_ZOOM_STEP) * PANEL_ZOOM_STEP
  }
  let panelScaleLayoutRetries = 0
  const updatePanelWorldScales = () => {
    if (panelMap.size === 0) return
    camera.updateMatrixWorld(true)
    const viewW = container.clientWidth || renderer.domElement.clientWidth
    const viewH = container.clientHeight || renderer.domElement.clientHeight
    let needRelayout = false
    for (const [objectId, pan] of panelMap) {
      const layout = panelLayoutSize(pan.host, objectId)
      if (!layout) needRelayout = true
      const fixedScreenSize = nodeMap.get(objectId)?.panel?.fixedScreenSize === true
      const apparent = updateObject3dPanelBillboard(pan, {
        camera,
        viewportWidth: viewW,
        viewportHeight: viewH,
        fixedScreenSize,
        layout,
      })
      const q = quantizePanelZoom(apparent)
      if (lastPanelZoom.get(objectId) === q) {
        panelScaleSkips += 1
        continue
      }
      lastPanelZoom.set(objectId, q)
      panelScaleWrites += 1
      getPanelKonvaRuntime(pan.host)?.setWorldScale(q)
    }
    if (needRelayout) {
      if (panelScaleLayoutRetries < 4) {
        panelScaleLayoutRetries += 1
        invalidate()
      }
    } else {
      panelScaleLayoutRetries = 0
    }
  }

  /**
   * 运行端：没有可点控件的「纯展示面板」整块穿透。
   * 面板内容区是 Konva 画布（pointer-events:auto），不透传时会挡住模型单击与左键旋转，
   * 表现为「面板盖住的那块区域点了没反应、也转不了视角」。
   */
  const applyRuntimePanelPassthrough = (host: HTMLElement) => {
    if (enableGizmo) return
    if (panelRuntimeIsInteractive(host)) return
    const targets: HTMLElement[] = []
    if (host instanceof HTMLElement) targets.push(host)
    for (const sel of ['.scada-3d-panel', '.scada-3d-panel__title', '.scada-3d-panel__stage']) {
      const found = host.querySelector(sel)
      if (found instanceof HTMLElement) targets.push(found)
    }
    for (const el of targets) el.style.pointerEvents = 'none'
  }

  const attachPanel = (node: Object3DNode, obj: Object3D) => {
    removePanel(node.id)
    // 跟镜头面板仅挂在纯面板对象上，不挂在带模型的图元上
    if (!node.panel || node.modelResourceId || node.visible === false) return
    try {
      const el = buildObject3dPanelElement(node, panelDomHandlers())
      applyRuntimePanelPassthrough(el)
      panelHostLayer.appendChild(el)
      const pan = createObject3dPanelBillboard({
        objectId: node.id,
        host: el,
        parent: obj,
        onTextureUpdate: () => invalidate(),
      })
      pan.syncTexture()
      panelMap.set(node.id, pan)
      syncPanelGizmoPass()
      updatePanelWorldScales()
    } catch (err) {
      console.error('[createScene3D] attachPanel failed', node.id, err)
    }
  }

  const syncPanel = (node: Object3DNode) => {
    nodeMap.set(node.id, node)
    const obj = objectMap.get(node.id)
    if (!obj) return
    attachPanel(node, obj)
    invalidate()
  }

  const setPanelValues = (
    objectId: string,
    values: Record<string, string | PanelWidgetRuntimeState>,
  ) => {
    const pan = panelMap.get(objectId)
    if (!pan) return
    setObject3dPanelValues(pan.host, values)
    pan.syncTexture()
    invalidate()
  }

  const refreshPanel = (
    objectId: string,
    getTag: (id: string) => TagValue | undefined,
  ) => {
    const pan = panelMap.get(objectId)
    if (!pan) return
    refreshPanelKonvaVisuals(pan.host, getTag)
    pan.syncTexture()
    invalidate()
  }

  const rebuildLabels = () => {
    clearLabels()
    if (!labelsVisible) return
    try {
      for (const [id, obj] of objectMap) {
        const node = nodeMap.get(id)
        if (node?.visible === false) continue
        // 有面板时用面板标题，不再叠一层对象名
        if (node?.panel) continue
        const el = document.createElement('div')
        el.className = 'scada-3d-label'
        el.textContent = node?.name?.trim() || id.slice(-6)
        const lab = new CSS2DObject(el)
        obj.updateMatrixWorld(true)
        const box = new Box3().setFromObject(obj)
        if (!box.isEmpty()) {
          const center = new Vector3()
          const size = new Vector3()
          box.getCenter(center)
          box.getSize(size)
          const world = center.clone()
          world.y += size.y * 0.5 + 0.12
          obj.worldToLocal(world)
          if ([world.x, world.y, world.z].every(Number.isFinite)) {
            lab.position.copy(world)
          } else {
            lab.position.set(0, 0.8, 0)
          }
        } else {
          lab.position.set(0, 0.8, 0)
        }
        obj.add(lab)
        labelMap.set(id, lab)
      }
    } catch (err) {
      console.error('[createScene3D] rebuildLabels failed', err)
      clearLabels()
    }
  }

  const setLabelsVisible = (visible: boolean) => {
    labelsVisible = visible
    rebuildLabels()
    invalidate()
  }

  const clearObjects = () => {
    transformControls?.detach()
    attachedObjectId = null
    attachError = null
    clearSelectionHelpers()
    highlightedIds = new Set()
    clearLabels()
    clearPanels()
    lodList.length = 0
    for (const cancel of materialApplyCancel.values()) cancel()
    materialApplyCancel.clear()
    while (root.children.length) {
      const child = root.children[0]
      root.remove(child)
      disposeObject3DResources(child)
    }
    objectMap.clear()
    nodeMap.clear()
  }

  /** 点到组内成员时，选中整组，而不是把组拆成单个子物体 */
  const outermostGroupId = (id: string): string => {
    let cur = objectMap.get(id)
    let top = id
    while (cur?.parent) {
      const pid = cur.parent.userData[USER_DATA_ID] as string | undefined
      if (!pid) break
      if (isInvisibleGroupAnchor(nodeMap.get(pid))) top = pid
      cur = cur.parent
    }
    return top
  }

  const expandHighlightIds = (ids: string[]) => {
    const set = new Set(ids)
    for (const id of ids) {
      objectMap.get(id)?.traverse((child) => {
        const cid = child.userData[USER_DATA_ID] as string | undefined
        if (cid) set.add(cid)
      })
    }
    return set
  }

  const setObjectHighlight = (oid: string, on: boolean) => {
    const obj = objectMap.get(oid)
    if (!obj) return
    const node = nodeMap.get(oid)
    // 面板 / 不可见组合锚点不发光；成员由展开集合点亮
    if (node?.panel && !node.modelResourceId) return
    if (isInvisibleGroupAnchor(node)) return
    const base = node?.style?.emissive
    const color = on ? new Color(0x886622) : base ? new Color(base) : new Color(0x000000)
    forEachOwnMesh(obj, (mesh) => {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      for (const m of mats) {
        const std = m as MeshStandardMaterial
        if (std.isMeshStandardMaterial) {
          std.emissive = color.clone()
          std.emissiveIntensity = on ? 0.85 : 1
        }
      }
    })
  }

  const highlight = (ids: string[]) => {
    if (!selectionHighlight) {
      if (highlightedIds.size) {
        for (const id of highlightedIds) setObjectHighlight(id, false)
        highlightedIds = new Set()
        invalidate()
      }
      return
    }
    // 大批量多选只点亮主选对象（与黄框上限一致），避免扫整页材质、后续 applyVisual 再全量重跑
    const drawIds = ids.length > SELECTION_BOX_LIMIT ? ids.slice(0, 1) : ids
    const next = expandHighlightIds(drawIds)
    for (const id of highlightedIds) {
      if (!next.has(id)) setObjectHighlight(id, false)
    }
    for (const id of next) {
      if (!highlightedIds.has(id)) setObjectHighlight(id, true)
    }
    highlightedIds = next
    invalidate()
  }

  const selectionIsPanelOnly = () => {
    if (!selectedIds.length) return false
    return selectedIds.every((id) => {
      const n = nodeMap.get(id)
      return Boolean(n?.panel) && !n?.modelResourceId
    })
  }

  /** 面板对象仅允许平移手柄（跟镜头/世界尺寸由广告牌维护，旋转缩放手柄无意义） */
  const clampGizmoModeForSelection = (mode: TransformGizmoMode): TransformGizmoMode => {
    if ((mode === 'rotate' || mode === 'scale') && selectionIsPanelOnly()) {
      return 'translate'
    }
    return mode
  }

  const attachGizmo = (objectId: string | null) => {
    try {
      if (!transformControls || !gizmoHelper) {
        attachedObjectId = null
        attachError = 'no-controls'
        return
      }
      transformControls.detach()
      attachedObjectId = null

      if (!objectId || !selectedIds.length) {
        // 未挂对象时必须禁用：否则 TC 每次 pointerdown 都会 setPointerCapture，干扰点选
        transformControls.enabled = false
        attachError = null
        return
      }

      gizmoMode = clampGizmoModeForSelection(gizmoMode)

      if (gizmoHelper.parent !== scene) scene.add(gizmoHelper)
      transformControls.enabled = true
      transformControls.setMode(gizmoMode)
      // 多选枢轴用世界空间，便于手柄停在几何中心
      transformControls.setSpace(
        selectedIds.length > 1 || gizmoMode !== 'scale' ? 'world' : 'local',
      )

      if (selectedIds.length > 1) {
        placeSelectionPivot()
        transformControls.attach(selectionPivot)
        if (transformControls.object !== selectionPivot) {
          attachedObjectId = null
          transformControls.enabled = false
          attachError = 'tc.pivot未生效'
          return
        }
        attachedObjectId = objectId
        attachError = null
        return
      }

      const obj = objectMap.get(objectId)
      if (!obj) {
        transformControls.enabled = false
        attachError = `map无此id(size=${objectMap.size})`
        return
      }
      if (!obj.parent) root.add(obj)
      transformControls.setSpace(gizmoMode === 'scale' ? 'local' : 'world')
      obj.updateMatrixWorld(true)
      transformControls.attach(obj)

      if (transformControls.object !== obj) {
        attachedObjectId = null
        transformControls.enabled = false
        attachError = 'tc.object未生效'
        return
      }
      attachedObjectId = objectId
      attachError = null
    } finally {
      syncPanelGizmoPass()
    }
  }

  const applyPageCamera = (page: Page3D) => {
    const cam = page.camera
    if (!cam) return
    const [px, py, pz] = cam.position
    const [tx, ty, tz] = cam.target
    if (![px, py, pz, tx, ty, tz].every(Number.isFinite)) return
    camera.position.set(px, py, pz)
    controls.target.set(tx, ty, tz)
    controls.update()
  }

  const mountNode = async (
    node: Object3DNode,
    resolveModelUrl: (resourceId: string) => string | undefined,
    parent: Object3D = root,
    cursor?: SceneLoadCursor,
    signal?: AbortSignal,
  ) => {
    if (isLoadCancelled(undefined, signal) || objectMap.has(node.id)) return
    const skipProgress = isGroundTile(node)
    const loadIndex = cursor && !skipProgress ? ++cursor.next : 0
    let loadOk = true
    let reportDone = Boolean(cursor?.report) && !skipProgress
    const reportLoad = (phase: 'start' | 'done') => {
      const modelId = node.modelResourceId?.trim()
      if (modelId && cursor) cursor.uniqueSeen.add(modelId)
      cursor?.report?.({
        phase,
        index: loadIndex,
        total: cursor?.total ?? 0,
        id: node.id,
        name: node.name?.trim() || '未命名',
        kind: objectLoadKind(node),
        ok: loadOk,
        uniqueTotal: cursor?.uniqueTotal,
        uniqueParsed: cursor?.uniqueSeen.size,
      })
    }
    if (!skipProgress) reportLoad('start')
    try {
    nodeMap.set(node.id, node)
    let obj: Object3D
    if (node.modelResourceId) {
      const url = resolveModelUrl(node.modelResourceId)
      if (url) {
        try {
          const detail = await loadModelObject(url, { signal })
          // await 期间可能已离开页面 / 重新 setPage / 另一路已挂上同 id
          if (isLoadCancelled(undefined, signal) || objectMap.has(node.id)) {
            disposeObject3DResources(detail)
            reportDone = false
            return
          }
          // 设计/运行均不用距离 LOD：拉远变代理盒会影响组态观感（管道变成大方块）。
          // 仍须包一层 Group：prepareModelRoot 的居中写在 detail.position 上，
          // 若直接 applyTransform(detail) 会冲掉居中，CAD 管道会跑到远处看起来像「不显示」
          const wrap = new Group()
          wrap.userData.focusRoot = detail
          wrap.add(detail)
          obj = wrap
        } catch (err) {
          if (isLoadCancelled(undefined, signal) || (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError')) {
            reportDone = false
            return
          }
          loadOk = false
          obj = createPrimitiveMesh({ ...node, primitive: 'box' })
        }
      } else {
        loadOk = false
        obj = createPrimitiveMesh({ ...node, primitive: node.primitive ?? 'box' })
      }
    } else if (isGroundTile(node)) {
      obj = createGroundPlaneMesh()
      obj.position.y = GROUND_TILE_Y
    } else {
      obj = createPrimitiveMesh(node)
    }
    if (isLoadCancelled(undefined, signal) || objectMap.has(node.id)) {
      disposeObject3DResources(obj)
      reportDone = false
      return
    }
    obj.userData[USER_DATA_ID] = node.id
    applyTransform(obj, node)
    if (isGroundTile(node) && (obj as Mesh).isMesh) {
      const size = sizeMetersFromObject3d(node)
      applyGroundSurfaceToMesh(obj as Mesh, node.ground, {
        width: Math.max(0.2, size[0]),
        depth: Math.max(0.2, size[2]),
        y: GROUND_TILE_Y,
        resolveUrl: (id) => resolveModelUrl(id) ?? resolveResourceUrlFn?.(id),
        onApplied: () => invalidate(),
        defaultSize: 4,
        setScale: false,
      })
    }
    // 外购模型保持 frustumCulled=false（包围球不准时整模会被裁掉）
    const keepFrustumOff = Boolean(node.modelResourceId)
    obj.traverse((child) => {
      const mesh = child as Mesh
      if (mesh.isMesh) mesh.frustumCulled = !keepFrustumOff
    })
    applyNodeShadowFlags(obj, node)
    parent.add(obj)
    objectMap.set(node.id, obj)
    if (node.modelResourceId) cacheOriginalMaterials(obj)

    if (node.panel && !node.modelResourceId) {
      // 已有工程里面板锚点可能仍是半透明；强制隐藏外观
      setMeshOpacity(obj, 0)
    } else if (node.material?.override) {
      // 同签名重复应用不会取消进行中的贴图加载（内部处理）
      const cancel = applyObject3DMaterial(
        obj,
        node.material,
        (id) => resolveModelUrl(id) ?? resolveResourceUrlFn?.(id),
        () => invalidate(),
      )
      materialApplyCancel.set(node.id, cancel)
    } else if (node.style?.color && !node.modelResourceId) {
      setMeshColor(obj, node.style.color, node.style.opacity ?? 1)
    }
    attachPanel(node, obj)
    // 液位层：挂载时先按设计态半满预览出一版，避免「只有壳没有液」（实时预览会在之后覆盖真实液位）
    if (node.liquid) applyLiquidVisual(obj, node)
    // 流动：挂载时先按满速预览出一版（有实时预览/运行时会按变量速度覆盖）
    if (flowFromRawNode(node)) applyFlowVisual(obj, node)
    if (spinGroupsFromRawNode(node) || spinGroupsFromLinks(node)) applySpinVisual(obj, node)
    // 按需渲染：挂上对象后必须刷一帧，否则要等拖拽/滚轮才看得见（远程慢加载时像黑屏）
    invalidate()
    if (reportDone) {
      reportDone = false
      reportLoad('done')
    }
    for (const child of node.children ?? []) {
      if (isLoadCancelled(undefined, signal)) return
      await mountNode(child, resolveModelUrl, obj, cursor, signal)
    }
    } catch (err) {
      loadOk = false
      if (reportDone) reportLoad('done')
      throw err
    }
  }

  const selectObjects = (objectIds: string[], opts?: { gizmo?: boolean }) => {
    selectedIds = [...objectIds]
    selectedId = objectIds[0] ?? null
    highlight(selectedIds)
    controls.enabled = !gizmoDragging
    gizmoMode = clampGizmoModeForSelection(gizmoMode)
    const nodeLocked = selectedId ? Boolean(nodeMap.get(selectedId)?.locked) : false
    gizmoWanted =
      enableGizmo && !handMode && Boolean(selectedId) && opts?.gizmo !== false && !nodeLocked
    if (gizmoWanted) attachGizmo(selectedId)
    else attachGizmo(null)
    syncPanelGizmoPass()
    // 少量多选逐个画黄框；超过上限只框主选（数量看状态栏）
    syncSelectionHelpers(selectedIds)
    invalidate()
  }

  const setPage = async (
    page: Page3D,
    resolveModelUrl: (resourceId: string) => string | undefined,
    onProgress?: (event: SceneObjectLoadEvent) => void,
  ) => {
    if (disposed) return
    const gen = beginModelLoadCycle()
    const signal = loadAbort.signal
    const resumeFlow = flowPlayback
    flowPlayback = false
    resolveResourceUrlFn = resolveModelUrl
    clearObjects()
    selectedId = null
    selectedIds = []
    gizmoWanted = false
    lastAppliedPresentation = page.presentation
    presentation.apply(page.presentation)
    syncGrid(page.presentation)
    applyPageCamera(page)
    syncPageGround(page.ground)
    const cursor: SceneLoadCursor = {
      total: countProgressObject3dNodes(page.objects),
      next: 0,
      uniqueTotal: countUniqueModelResourceIds(page.objects),
      uniqueSeen: new Set<string>(),
      report: onProgress,
    }
    const restoreFlowFlag = () => {
      if (!disposed) flowPlayback = resumeFlow
    }
    for (const node of page.objects) {
      if (isLoadCancelled(gen, signal)) {
        restoreFlowFlag()
        return
      }
      try {
        await mountNode(node, resolveModelUrl, root, cursor, signal)
      } catch (err) {
        if (isLoadCancelled(gen, signal)) {
          restoreFlowFlag()
          return
        }
        console.error('[createScene3D] mountNode failed', node.id, err)
        // 单对象失败不拖垮整页：落一个占位盒子
        try {
          const fallback = createPrimitiveMesh({ ...node, primitive: 'box', modelResourceId: undefined })
          fallback.userData[USER_DATA_ID] = node.id
          applyTransform(fallback, node)
          root.add(fallback)
          objectMap.set(node.id, fallback)
          nodeMap.set(node.id, node)
          invalidate()
        } catch {
          /* ignore */
        }
      }
    }
    if (isLoadCancelled(gen, signal)) {
      restoreFlowFlag()
      return
    }
    highlight([])
    rebuildLabels()
    lodDirty = true
    if (resumeFlow) setFlowPlayback(true)
    invalidate()
    // 布局/资源晚到时再刷一帧，避免首屏一直黑到用户交互才画
    requestAnimationFrame(() => {
      if (disposed) return
      invalidate()
    })
  }

  const mountObject = async (
    node: Object3DNode,
    resolveModelUrl: (resourceId: string) => string | undefined,
    parentId?: string | null,
    onProgress?: (event: SceneObjectLoadEvent) => void,
  ) => {
    resolveResourceUrlFn = resolveModelUrl
    if (disposed || objectMap.has(node.id) || mountingIds.has(node.id)) return
    mountingIds.add(node.id)
    try {
      if (objectMap.has(node.id)) return
      const parent =
        parentId == null || parentId === ''
          ? root
          : objectMap.get(parentId)
      if (parentId && !parent) {
        console.warn('[createScene3D] mountObject parent missing', parentId, node.id)
        return
      }
      const cursor: SceneLoadCursor = {
        total: countObject3dNodes([node]),
        next: 0,
        uniqueTotal: countUniqueModelResourceIds([node]),
        uniqueSeen: new Set<string>(),
        report: onProgress,
      }
      try {
        await mountNode(node, resolveModelUrl, parent ?? root, cursor, loadAbort.signal)
      } catch (err) {
        console.error('[createScene3D] mountObject failed', node.id, err)
        return
      }
      rebuildLabels()
      lodDirty = true
      invalidate()
    } finally {
      mountingIds.delete(node.id)
    }
  }

  /** 清掉同 id 重复挂到 root 的残影（objectMap 只记最后一份时会发生） */
  const pruneDuplicateRoots = (keepIds?: Set<string>) => {
    const removeList: Object3D[] = []
    for (const child of [...root.children]) {
      const id = child.userData?.[USER_DATA_ID] as string | undefined
      if (!id) continue
      if (keepIds && !keepIds.has(id)) {
        removeList.push(child)
        continue
      }
      const canonical = objectMap.get(id)
      if (canonical && canonical !== child) removeList.push(child)
    }
    if (!removeList.length) return
    for (const obj of removeList) {
      const id = obj.userData?.[USER_DATA_ID] as string | undefined
      obj.parent?.remove(obj)
      disposeObject3DResources(obj)
      if (id && objectMap.get(id) === obj) {
        const lodIdx = lodList.indexOf(obj as LOD)
        if (lodIdx >= 0) lodList.splice(lodIdx, 1)
        removePanel(id)
        const lab = labelMap.get(id)
        if (lab) {
          lab.parent?.remove(lab)
          lab.element.remove()
          labelMap.delete(id)
        }
        objectMap.delete(id)
        nodeMap.delete(id)
      }
    }
    invalidate()
  }

  const unmountObjects = (objectIds: string[]) => {
    if (disposed || !objectIds.length) return
    const idSet = new Set(objectIds)
    const topIds: string[] = []
    for (const id of idSet) {
      const obj = objectMap.get(id)
      if (!obj) continue
      let covered = false
      let p: Object3D | null = obj.parent
      while (p) {
        const pid = p.userData?.[USER_DATA_ID] as string | undefined
        if (pid && idSet.has(pid)) {
          covered = true
          break
        }
        p = p.parent
      }
      if (!covered) topIds.push(id)
    }

    for (const id of topIds) {
      const obj = objectMap.get(id)
      if (!obj) continue
      const clearIds: string[] = []
      obj.traverse((o) => {
        const sid = o.userData?.[USER_DATA_ID] as string | undefined
        if (sid) clearIds.push(sid)
      })
      obj.parent?.remove(obj)
      disposeObject3DResources(obj)
      for (const sid of clearIds) {
        materialApplyCancel.get(sid)?.()
        materialApplyCancel.delete(sid)
        const mapped = objectMap.get(sid)
        if (mapped) {
          const lodIdx = lodList.indexOf(mapped as LOD)
          if (lodIdx >= 0) lodList.splice(lodIdx, 1)
        }
        removePanel(sid)
        const lab = labelMap.get(sid)
        if (lab) {
          lab.parent?.remove(lab)
          lab.element.remove()
          labelMap.delete(sid)
        }
        objectMap.delete(sid)
        nodeMap.delete(sid)
      }
    }

    // 删掉 canonical 后，同 id 的重复挂载残影也清掉
    pruneDuplicateRoots()

    if (selectedId && !objectMap.has(selectedId)) {
      selectedId = null
      selectedIds = selectedIds.filter((sid) => objectMap.has(sid))
      attachGizmo(null)
    }
    rebuildLabels()
    lodDirty = true
    invalidate()
  }

  const reparentObject = (objectId: string, parentId: string | null) => {
    const obj = objectMap.get(objectId)
    if (!obj) return
    const parent = parentId ? objectMap.get(parentId) : root
    if (parentId && !parent) return
    if (obj.parent === parent) return
    parent!.add(obj)
    invalidate()
  }

  const selectObject = (objectId: string | null, opts?: { gizmo?: boolean }) => {
    selectObjects(objectId ? [objectId] : [], opts)
    handlers.onSelect?.(objectId)
  }

  /** 液位层裁剪用的世界水平面（保留 y <= 液面 的一侧） */
  const LIQUID_PLANE_KEY = 'scadaLiquidPlane'
  const LIQUID_MAT_KEY = 'scadaLiquidMatReady'
  /**
   * 液面法线：three 的裁剪保留 `法线·点 + 常数 >= 0` 的一侧，
   * 液位保留「液面以下」，所以法线朝下（-Y），常数 = 液面世界高度。
   */
  const LIQUID_DOWN = new Vector3(0, -1, 0)
  /**
   * 液位层外观：
   * - primitive：普通图元（位置/高度已由「位移 Y + 缩放 Y」两条连接算好）
   * - shape：几何是罐体副本，用世界水平裁剪面切出液面 → **任意罐形自动贴合，无需逐罐调尺寸**
   */
  const applyLiquidVisual = (obj: Object3D, visual: Object3DNode) => {
    const liquid = visual.liquid
    if (!liquid) return
    const color = visual.style?.color ?? '#38bdf8'
    const opacity = Math.min(1, Math.max(0.05, visual.style?.opacity ?? 1))
    /**
     * level 三种情况：
     * - number：运行态/实时预览解析出的液位
     * - null  ：已解析但变量缺失/质量差 → 隐藏液体（不能拿假液位骗人）
     * - undefined：未走解析（设计端关掉「实时预览」）→ 用半满做设计态预览
     */
    const DESIGN_PREVIEW_LEVEL = 0.5
    const level =
      typeof liquid.level === 'number'
        ? Math.min(1, Math.max(0, liquid.level))
        : liquid.level === null
          ? null
          : DESIGN_PREVIEW_LEVEL
    const visible = visual.visible !== false

    if ((liquid.mode ?? 'primitive') !== 'shape') {
      obj.visible = visible
      applyNodeShadowFlags(obj, visual)
      setMeshColor(obj, color, opacity)
    } else if (level === null) {
      // 变量缺失/质量差：整层隐藏，避免留下上一帧的液面
      obj.visible = false
      setMeshEmissive(obj, null)
      return
    } else {
      obj.visible = visible
      // 父级刚改过变换时矩阵可能还没刷新；算零件包围盒需要子节点世界矩阵
      obj.updateWorldMatrix(true, true)
      const partIds = assignLiquidPartIds(obj)
      const selected =
        Array.isArray(liquid.partNames) && liquid.partNames.length > 0
          ? new Set(liquid.partNames)
          : null
      const box = new Box3()
      let matched = 0
      for (const [mesh, id] of partIds) {
        const use = !selected || selected.has(id)
        mesh.visible = use
        if (!use) continue
        matched += 1
        const geo = mesh.geometry
        if (!geo) continue
        if (!geo.boundingBox) geo.computeBoundingBox()
        const gb = geo.boundingBox
        if (!gb || gb.isEmpty()) continue
        const b = gb.clone()
        b.applyMatrix4(mesh.matrixWorld)
        box.union(b)
      }
      // 勾选名对不上（模型改过）时退回整模，避免液体消失
      let partFilter: Set<string> | null = selected
      if (selected && (matched === 0 || box.isEmpty())) {
        for (const [mesh] of partIds) mesh.visible = true
        box.makeEmpty()
        for (const [mesh] of partIds) {
          const geo = mesh.geometry
          if (!geo) continue
          if (!geo.boundingBox) geo.computeBoundingBox()
          const gb = geo.boundingBox
          if (!gb || gb.isEmpty()) continue
          box.union(gb.clone().applyMatrix4(mesh.matrixWorld))
        }
        partFilter = null
      }
      if (box.isEmpty()) return
      const planeY = box.min.y + (box.max.y - box.min.y) * level
      let plane = obj.userData[LIQUID_PLANE_KEY] as Plane | undefined
      if (!plane) {
        plane = new Plane()
        obj.userData[LIQUID_PLANE_KEY] = plane
      }
      // 保留 y <= 液面（法线朝下 → -y + planeY >= 0）
      plane.set(LIQUID_DOWN, planeY)
      const firstSetup = obj.userData[LIQUID_MAT_KEY] !== true
      for (const [mesh, id] of partIds) {
        if (partFilter && !partFilter.has(id)) continue
        if (!mesh.visible) continue
        // 裁剪后的几何与实际体积不符，投影会露馅 → 液体不投影
        mesh.castShadow = false
        mesh.receiveShadow = true
        const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
        for (const mat of list) {
          const std = mat as MeshStandardMaterial
          if (!std || !std.isMeshStandardMaterial) continue
          std.clippingPlanes = [plane!]
          std.clipIntersection = false
          std.side = DoubleSide
          std.color = new Color(color)
          std.opacity = opacity
          std.transparent = opacity < 1
          std.depthWrite = true
          if (firstSetup) std.needsUpdate = true
        }
      }
      obj.userData[LIQUID_MAT_KEY] = true
    }

    if (!selectionHighlight || !highlightedIds.has(visual.id)) {
      setMeshEmissive(obj, visual.style?.emissive ?? null)
    } else {
      setObjectHighlight(visual.id, true)
    }
  }

  /** 只读 animationLinks，按满速给出设计态流动（忽略已解析的 .flow） */
  const flowFromLinks = (visual: Object3DNode): ResolvedFlow | null => {
    const link = (visual.animationLinks ?? []).find(
      (l): l is AnimationLinkFlow => l.type === 'flow' && l.enabled,
    )
    if (!link) return null
    return {
      factor: 1,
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

  /** 实时预览/运行：优先用已解析的 .flow（含变量系数）；否则退回满速设计态 */
  const flowFromRawNode = (visual: Object3DNode): ResolvedFlow | null => {
    const resolved = (visual as Object3DNode & { flow?: ResolvedFlow | null }).flow
    if (resolved !== undefined) return resolved
    return flowFromLinks(visual)
  }

  /**
   * 管道流动：条纹沿「流向轴」按米间隔滚动。
   * - 缺 UV 也能用：世界坐标 × 世界流向轴做伪 UV（同轴多段管相位连续）
   * - 速度 = 基准速度 × 变量映射出的系数；系数 0 → 停流并隐藏条纹
   */
  const applyFlowVisual = (obj: Object3D, visual: Object3DNode) => {
    // 预览关闭时仍画出配置好的箭头（满速设计态，不进持续 RAF）；打开预览才跟变量走
    const flow = flowPlayback ? flowFromRawNode(visual) : flowFromLinks(visual)
    if (!flow) {
      const stale =
        flowObjects.get(visual.id) ??
        (obj.userData.scadaFlowHandle as { uniforms: { uFlowEnabled: { value: number } } } | undefined)
      if (stale) stale.uniforms.uFlowEnabled.value = 0
      flowObjects.delete(visual.id)
      hideFlowRibbon(obj)
      return
    }
    const handle = ensureFlowOnObject(obj)
    if (flowPlayback) flowObjects.set(visual.id, handle)
    else flowObjects.delete(visual.id)
    const size = resolveSourceSize(visual)
    const localAxis = resolveFlowAxisLocal(flow.axis, size)
    obj.updateWorldMatrix(true, false)
    handle.uniforms.uFlowAxis.value
      .set(localAxis[0], localAxis[1], localAxis[2])
      .applyMatrix3(new Matrix3().setFromMatrix4(obj.matrixWorld))
      .normalize()
    // 绕轴基：箭头样式用"绕管一圈的角度"包裹整圈，任何视角都能看到
    const axisWorld = handle.uniforms.uFlowAxis.value
    const basis = resolveFlowSideBasis([axisWorld.x, axisWorld.y, axisWorld.z])
    handle.uniforms.uFlowB1.value.set(basis.b1[0], basis.b1[1], basis.b1[2])
    handle.uniforms.uFlowB2.value.set(basis.b2[0], basis.b2[1], basis.b2[2])
    obj.getWorldPosition(handle.uniforms.uFlowCenter.value)
    // 浮空平面箭头（ribbon）：管子表面不画，改在管子上方浮一块平面
    if (flow.style === 'ribbon') {
      handle.uniforms.uFlowEnabled.value = 0
      const placement = resolveFlowRibbon(size, { stripe: flow.stripe, size: flow.size })
      const axisScaled = new Vector3(localAxis[0], localAxis[1], localAxis[2]).applyMatrix3(
        new Matrix3().setFromMatrix4(obj.matrixWorld),
      )
      const maxLocalDim = Math.max(size[0], size[1], size[2])
      ensureFlowRibbon(obj, handle.uniforms.uFlowTime)
      updateFlowRibbon(obj, {
        center: obj.getWorldPosition(new Vector3()),
        axisWorld: handle.uniforms.uFlowAxis.value.clone().normalize(),
        worldLength: Math.max(0.05, maxLocalDim * axisScaled.length()),
        width: placement.width,
        lift: placement.lift,
        sideOffset: placement.sideOffset,
        headRatio: placement.headRatio,
        period: placement.period,
        color: new Color(flow.color ?? FLOW_DEFAULT_COLOR),
        alpha: Math.min(1, Math.max(0.15, flow.alpha ?? 0.85)),
        glow: Math.min(1, Math.max(0, flow.glow)),
        phaseSpeed: (flow.speed * flow.factor) / placement.period,
      })
      schedule()
      return
    }
    // 其余样式画在管子表面：先收掉浮空箭头
    hideFlowRibbon(obj)
    // 0 = 贴皮箭头，1 = 发光斜箭，2 = 锥形箭头，3 = 条纹
    const isSkin =
      flow.style !== 'stripe' && flow.style !== 'arrow' && flow.style !== 'chevron'
    handle.uniforms.uFlowStyle.value =
      flow.style === 'stripe'
        ? 3
        : flow.style === 'arrow'
          ? 2
          : flow.style === 'chevron'
            ? 1
            : 0
    // 贴皮模式的"宽度"是两侧贴皮占管壁的角度半宽（0.1~0.5），其余样式是整圈包裹比例
    handle.uniforms.uFlowWidth.value = isSkin
      ? flow.width >= 0.9
        ? 0.45
        : Math.min(0.5, Math.max(0.12, flow.width))
      : Math.min(1, Math.max(0.3, flow.width))
    // 贴皮箭头：长度/间隔按"米"给（默认长箭头 + 稀疏），和浮空箭头同一套算法
    handle.uniforms.uFlowThick.value = Math.min(0.5, Math.max(0.06, flow.thick))
    // 光晕默认 0（纯色箭头）；调大才有亮芯 + 外圈柔光
    handle.uniforms.uFlowGlow.value = Math.min(1, Math.max(0, flow.glow))
    handle.uniforms.uFlowFreq.value = 1 / resolveFlowStripe(size, flow.stripe)
    handle.uniforms.uFlowSpeed.value = flow.speed * flow.factor
    handle.uniforms.uFlowDuty.value = Math.min(0.9, Math.max(0.05, flow.duty ?? FLOW_DEFAULT_DUTY))
    // 贴皮箭头：长度/间隔按"米"给（默认长箭头 + 稀疏）—— 必须放在通用赋值之后，否则会被覆盖
    if (isSkin) {
      const skinPlace = resolveFlowRibbon(size, { stripe: flow.stripe, size: flow.size })
      handle.uniforms.uFlowFreq.value = 1 / skinPlace.period
      handle.uniforms.uFlowDuty.value = Math.min(
        0.9,
        Math.max(0.08, skinPlace.length / skinPlace.period),
      )
    }
    handle.uniforms.uFlowColor.value.set(flow.color ?? FLOW_DEFAULT_COLOR)
    handle.uniforms.uFlowIntensity.value = Math.abs(flow.factor) > 0.02 ? 1 : 0
    handle.uniforms.uFlowEnabled.value = 1
    schedule()
  }

  let runtimeDrag: {
    pointerId: number
    objectId: string
    axis: 'h' | 'v' | 'd'
    link: { tagId: string; inMin: number; inMax: number; outMin: number; outMax: number }
    startClientX: number
    startClientY: number
    startPos: Vector3
  } | null = null

  const applyVisual = (
    objectId: string,
    visual: Object3DNode,
    opts?: { applyModelColor?: boolean },
  ) => {
    const obj = objectMap.get(objectId)
    if (!obj) return
    nodeMap.set(objectId, visual)
    if (isInvisibleGroupAnchor(visual)) {
      forEachOwnMesh(obj, (mesh) => {
        mesh.raycast = () => {}
      })
      ignoreGroupAnchorBounds(obj)
    }
    if ((!gizmoDragging || selectedId !== objectId) && runtimeDrag?.objectId !== objectId) {
      const [px, py, pz] = visual.transform.position
      const [rx, ry, rz] = visual.transform.rotation
      const [sx, sy, sz] = visual.transform.scale
      const rxRad = MathUtils.degToRad(rx)
      const ryRad = MathUtils.degToRad(ry)
      const rzRad = MathUtils.degToRad(rz)
      if (
        obj.position.x !== px ||
        obj.position.y !== py ||
        obj.position.z !== pz ||
        obj.rotation.x !== rxRad ||
        obj.rotation.y !== ryRad ||
        obj.rotation.z !== rzRad ||
        obj.scale.x !== sx ||
        obj.scale.y !== sy ||
        obj.scale.z !== sz
      ) {
        lodDirty = true
      }
      applyTransform(obj, visual)
    }
    const isModel = Boolean(visual.modelResourceId)
    const opacity = visual.style?.opacity
    applyNodeShadowFlags(obj, visual)

    if (isGroundTile(visual) && (obj as Mesh).isMesh) {
      const size = sizeMetersFromObject3d(visual)
      applyGroundSurfaceToMesh(obj as Mesh, visual.ground, {
        width: Math.max(0.2, size[0]),
        depth: Math.max(0.2, size[2]),
        y: GROUND_TILE_Y,
        resolveUrl: (id) => resolveResourceUrlFn?.(id),
        onApplied: () => invalidate(),
        defaultSize: 4,
        setScale: false,
      })
      invalidate()
      return
    }

    // 液位层单独处理（形状模式要改材质裁剪面，不能走通用染色分支）
    if (visual.liquid) {
      applyLiquidVisual(obj, visual)
      invalidate()
      return
    }

    if (visual.material?.override) {
      const cancel = applyObject3DMaterial(
        obj,
        visual.material,
        (id) => resolveResourceUrlFn?.(id),
        () => invalidate(),
      )
      materialApplyCancel.set(objectId, cancel)
      // 动画/绑定主动改色时叠在材质覆盖之上
      if (opts?.applyModelColor && visual.style?.color) {
        setMeshColor(obj, visual.style.color, visual.material.opacity ?? opacity ?? 1)
      }
      if (opts?.applyModelColor && visual.style?.emissive) {
        setMeshEmissive(obj, visual.style.emissive)
      }
    } else if (isModel && !opts?.applyModelColor) {
      // GLTF 默认不整模刷色；仅动画/绑定主动改色时 applyModelColor=true 才染色
      materialApplyCancel.get(objectId)?.()
      materialApplyCancel.delete(objectId)
      restoreOriginalMaterials(obj)
      if (opacity != null) setMeshOpacity(obj, opacity)
    } else if (visual.style?.color) {
      materialApplyCancel.get(objectId)?.()
      materialApplyCancel.delete(objectId)
      setMeshColor(obj, visual.style.color, opacity ?? 1)
    }

    if (!selectionHighlight || !highlightedIds.has(objectId)) {
      if (visual.material?.override) {
        // 已在上方处理 emissive；选中高亮关闭时保持材质自发光
      } else if (visual.style?.emissive) {
        setMeshEmissive(obj, visual.style.emissive)
      } else if (!isModel) {
        setMeshEmissive(obj, null)
      }
    } else {
      // 只重刷当前对象，绝不要再 highlight(selectedIds) 扫整页
      setObjectHighlight(objectId, true)
    }
    // 名称变更时刷新对应标注
    if (labelsVisible && !visual.panel) {
      const lab = labelMap.get(objectId)
      if (lab) lab.element.textContent = visual.name?.trim() || objectId.slice(-6)
    }
    const pan = panelMap.get(objectId)
    if (visual.panel) {
      if (!pan) attachPanel(visual, obj)
      else {
        const shown = visual.visible !== false
        pan.root.visible = shown
        pan.host.style.display = shown ? '' : 'none'
      }
    } else if (pan) {
      removePanel(objectId)
    }
    // 管道流动（加性效果，放在通用材质逻辑之后）
    applyFlowVisual(obj, visual)
    applySpinVisual(obj, visual)
    invalidate()
  }


  /**
   * 持续旋转：登记/更新角速度。
   * 设计态（无实时预览）按满速转，方便直接看见；运行/预览跟变量，factor=0 停止。
   */
  const applySpinVisual = (obj: Object3D, visual: Object3DNode) => {
    const groups = flowPlayback ? spinGroupsFromRawNode(visual) : spinGroupsFromLinks(visual)
    const stale = spinObjects.get(visual.id)
    const clearStale = () => {
      if (!stale) return
      for (const h of stale) clearSpinPose(obj, h)
      spinObjects.delete(visual.id)
      invalidate()
    }
    // 零件组没有选中零件时不转；整模组照常
    const active = (groups ?? []).filter(
      (g) => !(g.scope === 'parts' && g.partNames.length === 0),
    )
    if (!groups || !active.length) {
      clearStale()
      return
    }
    if (!obj.userData.focusRoot) {
      obj.userData.scadaSpinBaseEuler = [obj.rotation.x, obj.rotation.y, obj.rotation.z]
    }
    // 先清掉旧姿态，再按新组重建，避免组数或选中零件变化时残留上一帧的零件姿态
    if (stale) for (const h of stale) clearSpinPose(obj, h)
    const handles = active.map((g, i) => makeSpinHandle(g, stale?.[i] ?? null))
    spinObjects.set(visual.id, handles)
    for (const h of handles) advanceSpin(obj, h, 0)
    schedule()
  }

  const setFlowPlayback = (on: boolean) => {
    if (flowPlayback === on) return
    flowPlayback = on
    if (!on) {
      flowObjects.clear()
      for (const [id, obj] of objectMap) {
        const node = nodeMap.get(id)
        if (node) {
          applyFlowVisual(obj, node)
          applySpinVisual(obj, node)
        }
      }
      invalidate()
      return
    }
    for (const [id, obj] of objectMap) {
      const node = nodeMap.get(id)
      if (node) {
        applyFlowVisual(obj, node)
        applySpinVisual(obj, node)
      }
    }
    invalidate()
  }

  const setHandMode = (on: boolean) => {
    handMode = on
    applyOrbitMouseButtons()
    if (on) {
      gizmoWanted = false
      attachGizmo(null)
    } else if (enableGizmo && selectedId && !nodeMap.get(selectedId)?.locked) {
      gizmoWanted = true
      attachGizmo(selectedId)
    }
    syncPanelGizmoPass()
    invalidate()
  }

  const setGizmoMode = (mode: TransformGizmoMode) => {
    gizmoMode = clampGizmoModeForSelection(mode)
    if (!transformControls) return
    if (gizmoWanted && selectedId) {
      attachGizmo(selectedId)
    } else {
      transformControls.setMode(gizmoMode)
      transformControls.setSpace(gizmoMode === 'scale' ? 'local' : 'world')
    }
    invalidate()
  }

  const raycastId = (clientX: number, clientY: number): string | null =>
    pickObjectAtClient(clientX, clientY)?.id ?? null

  /** 官方 SelectionBox：屏幕像素矩形 → NDC → 锥体命中 */
  const pickIdsInScreenRect = (rect: {
    x: number
    y: number
    width: number
    height: number
  }): string[] => {
    const w = renderer.domElement.clientWidth || 1
    const h = renderer.domElement.clientHeight || 1
    const x0 = (rect.x / w) * 2 - 1
    const x1 = ((rect.x + rect.width) / w) * 2 - 1
    const yTop = -(rect.y / h) * 2 + 1
    const yBot = -((rect.y + rect.height) / h) * 2 + 1
    selectionBox.startPoint.set(Math.min(x0, x1), Math.max(yTop, yBot), 0.5)
    selectionBox.endPoint.set(Math.max(x0, x1), Math.min(yTop, yBot), 0.5)
    root.updateMatrixWorld(true)
    const found = selectionBox.select() as Object3D[]
    const ids = new Set<string>()
    for (const mesh of found) {
      let cur: Object3D | null = mesh
      while (cur && !cur.userData[USER_DATA_ID]) cur = cur.parent
      const rawId = cur?.userData[USER_DATA_ID] as string | undefined
      if (!rawId || nodeMap.get(rawId)?.visible === false) continue
      const id = outermostGroupId(rawId)
      if (nodeMap.get(id)?.visible === false) continue
      ids.add(id)
    }
    return [...ids]
  }

  const fitView = (objectIds?: string[]): boolean => {
    const ids = objectIds?.length ? objectIds : [...objectMap.keys()]
    const objs = ids
      .map((id) => objectMap.get(id))
      .filter((o): o is Object3D => Boolean(o))
    if (!objs.length) {
      lastPointerNote = `focus:miss map=${objectMap.size}`
      return false
    }
    root.updateMatrixWorld(true)
    for (const o of objs) o.updateMatrixWorld(true)
    for (const lod of lodList) lod.update(camera)
    const box = unionObjectBoxes(objs)
    if (box.isEmpty()) {
      const center = objs[0].getWorldPosition(new Vector3())
      box.setFromCenterAndSize(center, new Vector3(1, 1, 1))
    }
    const panelFocusOnly = ids.every((id) => {
      const node = nodeMap.get(id)
      return Boolean(node?.panel) && !node?.modelResourceId
    })
    if (panelFocusOnly) {
      const center = new Vector3()
      const size = new Vector3()
      box.getCenter(center)
      box.getSize(size)
      box.setFromCenterAndSize(
        center,
        new Vector3(
          Math.max(size.x, PANEL_FOCUS_MIN_M),
          Math.max(size.y, PANEL_FOCUS_MIN_M),
          Math.max(size.z, PANEL_FOCUS_MIN_M),
        ),
      )
    }
    restoreDampingAfterSuppress = controls.enableDamping
    const ok = fitCameraToBox(camera, controls, box, { leaveDampingOff: true })
    if (ok) {
      suppressOrbitUntil = performance.now() + 1600
      lastPointerNote = `focus:${ids[0]?.slice(-6) ?? '?'}`
      if (suppressTimer) clearTimeout(suppressTimer)
      suppressTimer = setTimeout(() => {
        suppressTimer = null
        invalidate()
      }, 1600)
      lodDirty = true
      invalidate()
    } else {
      controls.enableDamping = restoreDampingAfterSuppress
      lastPointerNote = `focus:fail`
    }
    return ok
  }

  let suppressNextClick = false
  /**
   * 运行端轻点（键位不变）：
   * - 按下不拦 Orbit → 拖 = 照常左旋
   * - 松手时按「指针位移 + 相机是否真的转过去了」判定（runtimeTapGate）
   * - 轻点 → 还原相机微动 + 触发业务（确认框等本次指针序列结束再弹）
   * - 旋转 → 保留相机，不触发业务
   * - 有拖拽写连接时：越过拖拽阈值才抢走手势写值
   */
  type RuntimeTapState = {
    pointerId: number
    pointerType: string
    objectId: string
    x: number
    y: number
    camPos: Vector3
    camTarget: Vector3
    /** 已被拖拽写值等业务接管，不再作为轻点 */
    forcedGesture: boolean
  }
  let runtimeTap: RuntimeTapState | null = null
  /** 拖拽写值抢手势阈值：略大于轻点阈值，避免把轻微抖动当拖拽 */
  const RUNTIME_DRAG_STEAL_PX = 12
  let pendingRuntimeDrag: {
    pointerId: number
    objectId: string
    startClientX: number
    startClientY: number
    links: NonNullable<ReturnType<NonNullable<Scene3DHandlers['resolveDragLinks']>>>
  } | null = null
  let runtimeTapFired = false

  const mapDragOffsetToTag = (
    offset: number,
    link: { inMin: number; inMax: number; outMin: number; outMax: number },
  ) => {
    const spanOut = link.outMax - link.outMin || 1
    const t = Math.min(1, Math.max(0, (offset - link.outMin) / spanOut))
    return link.inMin + t * (link.inMax - link.inMin)
  }

  const toVec3 = (v: Vector3) => ({ x: v.x, y: v.y, z: v.z })

  const noteRuntimeInteract = (info: RuntimeInteractInfo) => {
    try {
      handlers.onRuntimeInteract?.(info)
    } catch (err) {
      console.error('[scada-3d] onRuntimeInteract failed', err)
    }
  }

  const fireRuntimeTap = (objectId: string) => {
    if (runtimeTapFired) return
    runtimeTapFired = true
    // 等本次指针序列（pointerup → mouseup → click）彻底跑完再弹确认框，
    // 否则确认框可能被同一次手势的后续事件 / 焦点变化吞掉。
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        try {
          handlers.onObjectClick?.(objectId)
        } catch (err) {
          console.error('[scada-3d] onObjectClick failed', objectId, err)
        }
      }, 0)
    })
  }

  /** 结束 Orbit 对指定 pointer 的跟踪，避免单击后相机还粘着转 */
  const endOrbitPointer = (pointerId: number) => {
    const c = controls as OrbitControls & {
      state: number
      _pointers: number[]
      _onPointerUp: (ev: Event) => void
    }
    if (typeof c._onPointerUp === 'function' && Array.isArray(c._pointers) && c._pointers.includes(pointerId)) {
      try {
        c._onPointerUp(
          new PointerEvent('pointerup', {
            pointerId,
            bubbles: true,
            cancelable: true,
            view: window,
          }),
        )
      } catch {
        /* ignore */
      }
    }
  }

  const finishRuntimeTapFromEvent = (e: PointerEvent) => {
    if (enableGizmo) return false
    const tap = runtimeTap
    if (!tap || tap.pointerId !== e.pointerId) return false
    runtimeTap = null
    pendingRuntimeDrag = null
    if (suppressNextClick || runtimeDrag) {
      suppressNextClick = false
      return true
    }

    const verdict = classifyRuntimeTap(
      { x: tap.x, y: tap.y, camPos: toVec3(tap.camPos), camTarget: toVec3(tap.camTarget) },
      {
        x: e.clientX,
        y: e.clientY,
        camPos: toVec3(camera.position),
        camTarget: toVec3(controls.target),
      },
      { pointerType: tap.pointerType, forcedGesture: tap.forcedGesture },
    )

    if (verdict.kind === 'gesture') {
      // 旋转：保留用户刚转到的视角，不触发业务
      suppressNextClick = true
      noteRuntimeInteract({
        phase: 'up',
        hitId: tap.objectId,
        clickable: true,
        dragLinks: false,
        pointerType: tap.pointerType,
        verdict: 'rotate',
        fired: false,
        travelPx: verdict.travelPx,
        orbitDeg: verdict.orbitDeg,
        targetShiftRatio: verdict.targetShiftRatio,
        reason: verdict.reason,
      })
      return true
    }

    // 轻点：把 Orbit 的微动还回去，再触发业务
    camera.position.copy(tap.camPos)
    controls.target.copy(tap.camTarget)
    controls.update()
    endOrbitPointer(e.pointerId)
    invalidate()
    suppressNextClick = true
    noteRuntimeInteract({
      phase: 'up',
      hitId: tap.objectId,
      clickable: true,
      dragLinks: false,
      pointerType: tap.pointerType,
      verdict: 'tap',
      fired: true,
      travelPx: verdict.travelPx,
      orbitDeg: verdict.orbitDeg,
      targetShiftRatio: verdict.targetShiftRatio,
      reason: verdict.reason,
    })
    fireRuntimeTap(tap.objectId)
    return true
  }

  const resolveDragAxis = (
    e: PointerEvent,
    links: NonNullable<ReturnType<NonNullable<Scene3DHandlers['resolveDragLinks']>>>,
  ): { axis: 'h' | 'v' | 'd'; link: NonNullable<(typeof links)['h']> } | null => {
    const count = Number(Boolean(links.h)) + Number(Boolean(links.v)) + Number(Boolean(links.d))
    let axis: 'h' | 'v' | 'd'
    if (count === 1) axis = links.h ? 'h' : links.v ? 'v' : 'd'
    else if (e.altKey && links.d) axis = 'd'
    else if (e.shiftKey && links.v) axis = 'v'
    else if (links.h) axis = 'h'
    else if (links.v) axis = 'v'
    else axis = 'd'
    const link = axis === 'h' ? links.h : axis === 'v' ? links.v : links.d
    if (!link) return null
    return { axis, link }
  }

  /**
   * 设计端点选（capture）：
   * - 命中手柄（官方 picker）：不拦截，交给 TransformControls
   * - 命中物体：当场选中，并 stopImmediatePropagation，避免 Orbit 抢同一 pointerdown
   * - Shift/Ctrl+空白：框选
   * - 普通空白左拖：Orbit 旋转
   *
   * 注意：手柄 depthTest=false 画在模型上面，但射线距离可能更远；
   * 因此必须先按 TC 官方 picker 判定手柄，不能先选物体再判手柄。
   */
  let orbitSuppressGesture = false
  let emptyClickAt: { x: number; y: number } | null = null
  /** 本轮指针已成功点选：禁止随后 empty-clear 冲掉选中 */
  let suppressEmptyClear = false

  /** 与 TransformControls 内部 hover 一致：用不可见 picker 判定轴 */
  const syncTransformControlsHover = (e: { clientX: number; clientY: number; button?: number }) => {
    if (!transformControls?.object || !transformControls.enabled) return
    if (transformControls.dragging) return
    const rect = renderer.domElement.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    transformControls.pointerHover({
      x: ((e.clientX - rect.left) / rect.width) * 2 - 1,
      y: -((e.clientY - rect.top) / rect.height) * 2 + 1,
      button: e.button ?? 0,
    } as unknown as PointerEvent)
  }

  const hitGizmo = (e: { clientX: number; clientY: number; button?: number }): boolean => {
    if (!transformControls?.object || !gizmoHelper?.visible || !transformControls.enabled) {
      return false
    }
    syncTransformControlsHover(e)
    if (transformControls.axis) return true

    // 兜底：可见手柄网格（极细线/箭头）
    if (!setRayFromEvent(e.clientX, e.clientY)) return false
    gizmoHelper.updateMatrixWorld(true)
    const hits = raycaster.intersectObject(gizmoHelper, true)
    for (const hit of hits) {
      let cur: Object3D | null = hit.object
      while (cur) {
        const anyCur = cur as Object3D & {
          tag?: string
          isTransformControlsPlane?: boolean
        }
        if (anyCur.isTransformControlsPlane || anyCur.tag === 'helper') break
        if (cur.name) return true
        cur = cur.parent
      }
    }
    return false
  }

  const restoreOrbitAfterGesture = () => {
    if (!enableGizmo) return
    orbitSuppressGesture = false
    controls.enableRotate = true
    controls.enablePan = true
    if (!gizmoDragging) controls.enabled = true
  }

  /** pointerdown 已经点选过时，随后的 click 不再补一次，否则 Ctrl 取消会被加回来 */
  let designerPickHandled = false

  const applyDesignerPick = (
    e: {
      shiftKey: boolean
      ctrlKey: boolean
      metaKey: boolean
      getModifierState?: (k: string) => boolean
    },
    pickedId: string,
    leafId?: string,
  ) => {
    const additive = isAdditivePointer(e)
    const already = selectedIds.includes(pickedId)
    const ids = !additive
      ? [pickedId]
      : already
        ? selectedIds.filter((id) => id !== pickedId)
        : [pickedId, ...selectedIds]
    selectObjects(ids, { gizmo: true })
    handlers.onSelect?.(ids[0] ?? null, {
      additive,
      ids,
      leafId: leafId ?? pickedId,
    })
    suppressEmptyClear = true
    emptyClickAt = null
    designerPickHandled = true
    lastPointerNote = `pick:${pickedId.slice(-6)}${additive ? (already ? '-sub' : '+add') : ''}`
  }

  const onDesignerPointerDownCapture = (e: PointerEvent) => {
    if (!enableGizmo || e.button !== 0) return
    designerPickHandled = false
    pointerDownCount += 1
    emptyClickAt = null
    suppressEmptyClear = false

    const onGizmo = hitGizmo(e)

    // 拖拽结束事件丢失时 dragging 会粘住；点选空白/物体时强制松开
    if (transformControls?.dragging && !onGizmo) {
      gizmoDragging = false
      controls.enabled = true
    }

    if (gizmoDragging || (transformControls?.dragging && onGizmo)) {
      controls.enableRotate = false
      controls.enablePan = false
      orbitSuppressGesture = true
      lastPointerNote = 'gizmo:drag'
      return
    }

    // 手柄优先：不 stopPropagation，让官方 TransformControls 收到 pointerdown
    if (onGizmo) {
      controls.enableRotate = false
      controls.enablePan = false
      orbitSuppressGesture = true
      lastPointerNote = `gizmo:${transformControls?.axis ?? 'hit'}`
      return
    }

    const additive = isAdditivePointer(e)
    const picked = pickObjectAtClient(e.clientX, e.clientY)
    if (picked) {
      controls.enableRotate = false
      controls.enablePan = false
      orbitSuppressGesture = true
      applyDesignerPick(e, picked.id, picked.leafId)
      e.stopImmediatePropagation()
      e.preventDefault()
      return
    }

    if (additive) {
      controls.enableRotate = false
      controls.enablePan = false
      orbitSuppressGesture = true
      lastPointerNote = `marquee map=${objectMap.size}`
      handlers.onEmptyPointerDown?.(e)
      e.stopImmediatePropagation()
      e.preventDefault()
      return
    }

    controls.enableRotate = true
    controls.enablePan = true
    orbitSuppressGesture = false
    lastPointerNote = `orbit map=${objectMap.size}`
    emptyClickAt = { x: e.clientX, y: e.clientY }
  }

  const onDesignerPointerUp = (e: PointerEvent) => {
    if (!enableGizmo || e.button !== 0) return
    if (orbitSuppressGesture) restoreOrbitAfterGesture()

    if (!transformControls?.dragging) {
      gizmoDragging = false
      controls.enabled = true
    }

    if (suppressEmptyClear) {
      suppressEmptyClear = false
      emptyClickAt = null
      return
    }

    // 空白轻点 → 取消选中；空白拖旋转 → 吞掉随后 click，避免松手误选模型
    if (emptyClickAt) {
      const dx = e.clientX - emptyClickAt.x
      const dy = e.clientY - emptyClickAt.y
      emptyClickAt = null
      if (dx * dx + dy * dy >= 25) {
        suppressNextClick = true
        lastPointerNote = 'orbit-drag'
        return
      }
      if (!gizmoDragging) {
        selectObjects([])
        handlers.onSelect?.(null)
        lastPointerNote = 'empty-clear'
      }
    }
  }

  /** 单击兜底：capture 点选若被其它层干扰，click 再补一次 */
  const onDesignerClick = (e: MouseEvent) => {
    if (!enableGizmo || e.button !== 0) return
    if (suppressNextClick) {
      suppressNextClick = false
      return
    }
    if (gizmoDragging || transformControls?.dragging) return
    if (hitGizmo(e)) return
    const picked = pickObjectAtClient(e.clientX, e.clientY)
    if (!picked) return
    if (designerPickHandled) {
      designerPickHandled = false
      return
    }
    const additive = isAdditivePointer(e)
    if (
      !additive &&
      selectedIds.length === 1 &&
      selectedIds[0] === picked.id &&
      transformControls?.object
    ) {
      return
    }
    applyDesignerPick(e, picked.id, picked.leafId)
  }

  const pickInteractivePanelAt = (clientX: number, clientY: number) => {
    if (!setRayFromEvent(clientX, clientY)) return null
    root.updateMatrixWorld(true)
    const targets = [...objectMap.values()]
    const hits = targets.length ? raycaster.intersectObjects(targets, true) : []
    for (const hit of hits) {
      const isPanel =
        hit.object.userData.scadaPanelBillboard || hit.object.parent?.userData.scadaPanelBillboard
      if (!isPanel) return null
      let cur: Object3D | null = hit.object
      while (cur && !cur.userData[USER_DATA_ID]) cur = cur.parent
      const rawId = cur?.userData[USER_DATA_ID] as string | undefined
      const pan = rawId ? panelMap.get(rawId) : undefined
      if (!pan || !pan.root.visible || !panelRuntimeIsInteractive(pan.host)) return null
      return { pan, uv: hit.uv }
    }
    return null
  }

  const dispatchPanelPointer = (
    pan: Object3dPanelBillboard,
    type: string,
    uv: { x: number; y: number } | undefined,
    src: PointerEvent,
  ) => {
    if (!uv) return
    const layout = panelLayoutSize(pan.host, pan.objectId)
    const runtime = getPanelKonvaRuntime(pan.host)
    const content = runtime?.bundle.stage?.content as HTMLElement | undefined
    if (!layout || !content) return
    const rect = content.getBoundingClientRect()
    content.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: src.pointerId,
        pointerType: src.pointerType,
        isPrimary: src.isPrimary,
        button: src.button,
        buttons: src.buttons,
        clientX: rect.left + uv.x * layout.width,
        clientY: rect.top + (1 - uv.y) * layout.height,
        screenX: src.screenX,
        screenY: src.screenY,
        altKey: src.altKey,
        ctrlKey: src.ctrlKey,
        shiftKey: src.shiftKey,
        metaKey: src.metaKey,
      }),
    )
  }

  let panelPointer: { pointerId: number; objectId: string } | null = null

  /**
   * 运行端：只记轻点候选，不拦 Orbit（左键旋转键位不变）。
   * 最终「轻点 or 旋转」在 pointerup 用 runtimeTapGate 判定。
   * 可点控件的面板：把指针转到离屏 Konva，避免 Orbit 抢走按钮拖拽。
   */
  const onRuntimePointerDown = (e: PointerEvent) => {
    if (enableGizmo || e.button !== 0) return
    if (e.button === 0) {
      const hitPanel = pickInteractivePanelAt(e.clientX, e.clientY)
      if (hitPanel) {
        panelPointer = { pointerId: e.pointerId, objectId: hitPanel.pan.objectId }
        dispatchPanelPointer(hitPanel.pan, 'pointerdown', hitPanel.uv, e)
        e.stopImmediatePropagation()
        e.preventDefault()
        return
      }
    }
    if (!handlers.onObjectClick && !handlers.onDragWrite) return
    suppressNextClick = false
    runtimeTap = null
    pendingRuntimeDrag = null
    runtimeTapFired = false

    const picked = pickObjectAtClient(e.clientX, e.clientY)
    if (!picked) {
      noteRuntimeInteract({
        phase: 'down',
        hitId: null,
        clickable: false,
        dragLinks: false,
        pointerType: e.pointerType,
        reason: '未命中物体（空白处只旋转）',
      })
      return
    }

    const clickable =
      typeof handlers.isObjectClickable === 'function'
        ? handlers.isObjectClickable(picked.id)
        : Boolean(handlers.onObjectClick)

    let dragLinks: NonNullable<ReturnType<NonNullable<Scene3DHandlers['resolveDragLinks']>>> | null =
      null
    if (handlers.resolveDragLinks && handlers.onDragWrite) {
      dragLinks = handlers.resolveDragLinks(picked.id)
      if (dragLinks && !dragLinks.h && !dragLinks.v && !dragLinks.d) dragLinks = null
    }

    noteRuntimeInteract({
      phase: 'down',
      hitId: picked.id,
      clickable,
      dragLinks: Boolean(dragLinks),
      pointerType: e.pointerType,
    })

    if (!clickable && !dragLinks) return

    runtimeTap = {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      objectId: picked.id,
      x: e.clientX,
      y: e.clientY,
      camPos: camera.position.clone(),
      camTarget: controls.target.clone(),
      forcedGesture: false,
    }

    if (dragLinks) {
      pendingRuntimeDrag = {
        pointerId: e.pointerId,
        objectId: picked.id,
        startClientX: e.clientX,
        startClientY: e.clientY,
        links: dragLinks,
      }
    }
  }

  const onPointerMove = (e: PointerEvent) => {
    if (panelPointer && panelPointer.pointerId === e.pointerId) {
      const pan = panelMap.get(panelPointer.objectId)
      if (pan) {
        const hit = pickInteractivePanelAt(e.clientX, e.clientY)
        if (hit && hit.pan.objectId === pan.objectId) {
          dispatchPanelPointer(pan, 'pointermove', hit.uv, e)
        }
      }
      return
    }
    if (runtimeTap && runtimeTap.pointerId === e.pointerId && pendingRuntimeDrag) {
      const dx = e.clientX - runtimeTap.x
      const dy = e.clientY - runtimeTap.y
      if (dx * dx + dy * dy > RUNTIME_DRAG_STEAL_PX * RUNTIME_DRAG_STEAL_PX) {
        const resolved = resolveDragAxis(e, pendingRuntimeDrag.links)
        const obj = objectMap.get(pendingRuntimeDrag.objectId)
        if (resolved && obj) {
          // 拖拽写：打断 Orbit，进入写值拖
          runtimeTap.forcedGesture = true
          endOrbitPointer(e.pointerId)
          runtimeDrag = {
            pointerId: e.pointerId,
            objectId: pendingRuntimeDrag.objectId,
            axis: resolved.axis,
            link: resolved.link,
            startClientX: pendingRuntimeDrag.startClientX,
            startClientY: pendingRuntimeDrag.startClientY,
            startPos: obj.position.clone(),
          }
          controls.enabled = false
          suppressNextClick = true
          runtimeTap = null
          try {
            renderer.domElement.setPointerCapture(e.pointerId)
          } catch {
            /* ignore */
          }
        }
        // 走 Orbit 旋转时保留 runtimeTap：松手要按相机位移判定是轻点还是旋转
        pendingRuntimeDrag = null
      }
    }
    if (!runtimeDrag) return
    const obj = objectMap.get(runtimeDrag.objectId)
    if (!obj) return
    const rect = renderer.domElement.getBoundingClientRect()
    const dist = Math.max(1, camera.position.distanceTo(obj.getWorldPosition(new Vector3())))
    const scale = (dist * 2) / Math.max(1, rect.height)
    const dx = (e.clientX - runtimeDrag.startClientX) * scale
    const dy = -(e.clientY - runtimeDrag.startClientY) * scale
    suppressNextClick = true
    const lo = Math.min(runtimeDrag.link.outMin, runtimeDrag.link.outMax)
    const hi = Math.max(runtimeDrag.link.outMin, runtimeDrag.link.outMax)
    if (runtimeDrag.axis === 'h') {
      obj.position.x = Math.min(hi, Math.max(lo, runtimeDrag.startPos.x + dx))
    } else if (runtimeDrag.axis === 'v') {
      obj.position.y = Math.min(hi, Math.max(lo, runtimeDrag.startPos.y + dy))
    } else {
      obj.position.z = Math.min(hi, Math.max(lo, runtimeDrag.startPos.z + dx))
    }
    lodDirty = true
    invalidate()
  }

  const finishRuntimeDrag = (pointerId?: number) => {
    if (!runtimeDrag) return false
    const drag = runtimeDrag
    const id = pointerId ?? drag.pointerId
    try {
      renderer.domElement.releasePointerCapture(id)
    } catch {
      /* ignore */
    }
    const obj = objectMap.get(drag.objectId)
    if (obj) {
      const offset =
        drag.axis === 'h' ? obj.position.x : drag.axis === 'v' ? obj.position.y : obj.position.z
      const value = mapDragOffsetToTag(offset, drag.link)
      handlers.onDragWrite?.(drag.objectId, drag.axis, drag.link.tagId, value)
    }
    runtimeDrag = null
    if (!gizmoDragging) controls.enabled = true
    invalidate()
    runtimeTap = null
    pendingRuntimeDrag = null
    suppressNextClick = true
    return true
  }

  const onPointerUp = (e: PointerEvent) => {
    if (panelPointer && panelPointer.pointerId === e.pointerId) {
      const pan = panelMap.get(panelPointer.objectId)
      if (pan) {
        const hit = pickInteractivePanelAt(e.clientX, e.clientY)
        dispatchPanelPointer(pan, 'pointerup', hit?.uv ?? { x: 0, y: 0 }, e)
      }
      panelPointer = null
      return
    }
    if (enableGizmo) return
    if (finishRuntimeDrag(e.pointerId)) return
    finishRuntimeTapFromEvent(e)
  }

  /** canvas 丢 pointerup 时的兜底（capture 在 window 上） */
  const onWindowRuntimePointerUp = (e: PointerEvent) => {
    if (enableGizmo || e.button !== 0) return
    if (finishRuntimeDrag(e.pointerId)) return
    if (!runtimeTap || runtimeTap.pointerId !== e.pointerId) return
    finishRuntimeTapFromEvent(e)
  }

  /**
   * 指针被系统取消（触摸转滚屏、窗口失焦、系统手势等）：
   * 只丢弃候选，绝不触发业务 —— 旧实现把 pointercancel 接到 pointerup 上会误写值。
   */
  const onRuntimePointerCancel = (e: PointerEvent) => {
    if (enableGizmo) return
    if (finishRuntimeDrag(e.pointerId)) return
    if (!runtimeTap || runtimeTap.pointerId !== e.pointerId) return
    runtimeTap = null
    pendingRuntimeDrag = null
    noteRuntimeInteract({
      phase: 'up',
      hitId: null,
      clickable: false,
      dragLinks: false,
      pointerType: e.pointerType,
      verdict: 'none',
      fired: false,
      reason: '指针被取消（pointercancel）→ 丢弃本次轻点',
    })
  }

  const onDblClick = (e: MouseEvent) => {
    if (gizmoDragging) return
    const id = pickObjectAtClient(e.clientX, e.clientY)?.id ?? null
    if (!id) return
    if (enableGizmo) {
      selectObjects([id], { gizmo: true })
      handlers.onObjectDblClick?.(id)
      return
    }
    handlers.onObjectDblClick?.(id)
  }

  renderer.domElement.style.touchAction = 'none'

  /**
   * 浏览器鼠标手势等会吞掉 canvas 的 pointerup，OrbitControls 会一直跟着鼠标转。
   * 窗口级检测：按键已松开但仍处于拖拽态 → 强制结束。
   */
  type OrbitControlsInternal = OrbitControls & {
    state: number
    _pointers: number[]
    _onPointerUp: (ev: Event) => void
  }

  const isOrbitStuck = () => {
    const c = controls as OrbitControlsInternal
    return (
      orbitPointer ||
      c.state !== -1 ||
      (Array.isArray(c._pointers) && c._pointers.length > 0)
    )
  }

  const forceEndStuckPointers = () => {
    if (disposed) return
    const c = controls as OrbitControlsInternal
    const orbitStuck = isOrbitStuck()
    if (orbitStuck && typeof c._onPointerUp === 'function' && c._pointers?.length) {
      for (const pointerId of [...c._pointers]) {
        try {
          c._onPointerUp(
            new PointerEvent('pointerup', {
              pointerId,
              bubbles: true,
              cancelable: true,
              view: window,
            }),
          )
        } catch {
          /* ignore */
        }
      }
    } else if (orbitStuck) {
      try {
        c.state = -1
        if (c._pointers) c._pointers.length = 0
      } catch {
        /* ignore */
      }
      orbitPointer = false
    }

    // 指针被吞掉时仍要提交拖拽写值，不能只清状态
    if (runtimeDrag) finishRuntimeDrag()
    pendingRuntimeDrag = null
    // runtimeTap 留给 canvas/window pointerup 消费
    if (orbitSuppressGesture) restoreOrbitAfterGesture()
    if (orbitStuck) invalidate()
  }

  const onWindowPointerWatch = (e: PointerEvent) => {
    if (disposed) return
    if (e.buttons !== 0) return
    if (e.type === 'pointerup') {
      // 正常松手：单击 / 拖拽写值交由 onWindowRuntimePointerUp / canvas pointerup 收尾。
      // 不能在这里清掉 runtimeDrag，否则写值回调还没跑就被丢掉。
      if (runtimeTap || pendingRuntimeDrag || runtimeDrag) return
    } else if (runtimeTap || pendingRuntimeDrag) {
      // 已经抬起却没收到 pointerup（被系统菜单/浏览器手势吞掉）：
      // 候选已失效，先清掉再收尾，否则 Orbit 会一直跟着鼠标转
      runtimeTap = null
      pendingRuntimeDrag = null
    }
    if (isOrbitStuck() || runtimeDrag) forceEndStuckPointers()
  }

  const onWindowBlurOrHide = () => {
    if (disposed) return
    forceEndStuckPointers()
  }

  const onVisibilityChange = () => {
    if (document.hidden) {
      onWindowBlurOrHide()
      return
    }
    // 从后台回来：唤醒被 document.hidden 拦住的按需渲染
    invalidate()
  }

  // pointermove：松手后若仍粘拖，下一帧移动即可掰开；pointerup/cancel 作备份
  window.addEventListener('pointermove', onWindowPointerWatch, true)
  window.addEventListener('pointerup', onWindowPointerWatch, true)
  window.addEventListener('pointercancel', onWindowPointerWatch, true)
  window.addEventListener('blur', onWindowBlurOrHide)
  document.addEventListener('visibilitychange', onVisibilityChange)

  if (enableGizmo) {
    // capture 阶段完成点选；click 兜底；不再挂 bubble pointerdown（避免 Orbit/TC 抢事件）
    renderer.domElement.addEventListener('pointerdown', onDesignerPointerDownCapture, true)
    renderer.domElement.addEventListener('pointerup', onDesignerPointerUp)
    renderer.domElement.addEventListener('click', onDesignerClick)
    renderer.domElement.addEventListener('dblclick', onDblClick)
  } else {
    renderer.domElement.addEventListener('pointerdown', onRuntimePointerDown, true)
    renderer.domElement.addEventListener('pointermove', onPointerMove)
    renderer.domElement.addEventListener('pointerup', onPointerUp)
    renderer.domElement.addEventListener('pointercancel', onRuntimePointerCancel)
    renderer.domElement.addEventListener('dblclick', onDblClick)
    // 比 canvas bubble 更早：即使 canvas 丢了 pointerup 也能完成单击
    window.addEventListener('pointerup', onWindowRuntimePointerUp, true)
    window.addEventListener('pointercancel', onRuntimePointerCancel, true)
  }

  const onResize = () => {
    if (disposed) return
    const w = container.clientWidth
    const h = container.clientHeight
    if (w < 1 || h < 1) return
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    // updateStyle=false：避免把 canvas 写成固定 px，撑破/盖住整页
    renderer.setSize(w, h, false)
    labelRenderer.setSize(w, h)
    labelEl.style.width = '100%'
    labelEl.style.height = '100%'
    invalidate()
  }
  const ro = new ResizeObserver(onResize)
  ro.observe(container)

  function schedule() {
    if (disposed || raf) return
    // 缩小/切后台时不要继续 RAF（流动按绝对时间，回来一帧即可，避免后台空转）
    if (typeof document !== 'undefined' && document.hidden) return
    raf = requestAnimationFrame(tick)
  }

  /**
   * 绕过工厂改 scene 必须手动调。
   * 多次调用合并到下一帧（最终一致，非每变必渲）。
   */
  function invalidate() {
    if (disposed) return
    dirty = true
    schedule()
  }

  function tick() {
    raf = 0
    if (disposed) return
    if (isWebGlContextLost(renderer)) {
      raf = 0
      return
    }
    // 进帧先吃脏：render 中再 invalidate 能重新置 true
    dirty = false
    const now = performance.now()
    const suppressing = now < suppressOrbitUntil
    if (!suppressing && restoreDampingAfterSuppress) {
      // 恢复 fitView 前的阻尼设置（当前默认关闭，避免再被强制打开）
      controls.enableDamping = restoreDampingAfterSuppress
      restoreDampingAfterSuppress = false
    }
    // 持续旋转：按帧推进角度
    if (spinObjects.size) {
      const spinNow = now
      const dt = lastSpinNow > 0 ? Math.min(0.05, Math.max(0, (spinNow - lastSpinNow) / 1000)) : 0
      lastSpinNow = spinNow
      for (const [id, handles] of spinObjects) {
        const obj = objectMap.get(id)
        if (!obj) {
          spinObjects.delete(id)
          continue
        }
        for (const handle of handles) advanceSpin(obj, handle, dt)
      }
    } else {
      lastSpinNow = 0
    }
    // 管道流动：推进条纹相位；有流动在跑就必须持续出帧（按需渲染）
    if (flowObjects.size) {
      const seconds = now / 1000
      for (const [id, handle] of flowObjects) {
        if (!objectMap.has(id)) {
          flowObjects.delete(id)
          continue
        }
        handle.uniforms.uFlowTime.value = seconds
      }
      updateFlowFaceAngles()
    }
    const canTickUpdate =
      !orbitPointer && !gizmoDragging && !runtimeDrag && !suppressing
    const damped = canTickUpdate ? controls.update() : false
    const moving = continuousRender || damped || flowObjects.size > 0 || spinObjects.size > 0
    if (lodDirty || damped || continuousRender) {
      for (const lod of lodList) lod.update(camera)
      lodDirty = false
    }
    updateSelectionHelpers()
    if (panelMap.size > 0) updatePanelWorldScales()
    renderer.render(scene, camera)
    if (labelsVisible) {
      labelRenderer.render(scene, camera)
    }
    // 帧尾：刚被置脏 或 还在动，都续帧；别写成 !dirty
    if (dirty || moving) schedule()
  }

  const webglRecovery = installWebglContextRecovery({
    renderer,
    container,
    isDisposed: () => disposed,
    invalidate,
    afterRestored: async () => {
      await yieldToMain()
      if (disposed) return
      presentation.rebuildGpuResources()
      presentation.apply(lastAppliedPresentation)
      await yieldToMain()
      if (disposed) return
      markSceneGpuDirty(scene)
      renderer.shadowMap.needsUpdate = true
      const w = container.clientWidth
      const h = container.clientHeight
      if (w >= 1 && h >= 1) {
        camera.aspect = w / h
        camera.updateProjectionMatrix()
        renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
        renderer.setSize(w, h, false)
        labelRenderer.setSize(w, h)
        labelEl.style.width = '100%'
        labelEl.style.height = '100%'
      }
      // compile 会同步占用主线程，交给随后的按需渲染帧，避免在恢复回调里再叠一次长任务
    },
  })

  invalidate()

  return {
    scene,
    camera,
    renderer,
    controls,
    setPage,
    mountObject,
    unmountObjects,
    pruneDuplicateRoots,
    reparentObject,
    selectObject,
    selectObjects,
    applyVisual,
    setGizmoMode,
    setHandMode,
    getGizmoMode: () => gizmoMode,
    getObjectIds: () => [...objectMap.keys()],
    getSelectedObjectIds: () => [...selectedIds],
    raycastAt: raycastId,
    pickIdsInScreenRect,
    isGizmoDragging: () => gizmoDragging,
    fitView,
    getSpawnHint: () => ({
      x: controls.target.x,
      y: controls.target.y,
      z: controls.target.z,
    }),
    getObject3D: (objectId: string) => objectMap.get(objectId),
    applyPageCamera,
    applyPresentation: (pres?: Page3D['presentation']) => {
      lastAppliedPresentation = pres
      presentation.apply(pres)
      syncGrid(pres)
      syncPageGround(currentPageGround)
      invalidate()
    },
    applyPageGround: (ground?: Page3D['ground']) => {
      syncPageGround(ground)
      invalidate()
    },
    setLabelsVisible,
    getLabelsVisible: () => labelsVisible,
    syncPanel,
    setPanelValues,
    refreshPanel,
    setFlowPlayback,
    getFlowPlayback: () => flowPlayback,
    getFlowObjectCount: () => flowObjects.size,
    getPanelScaleStats: () => ({ writes: panelScaleWrites, skips: panelScaleSkips }),
    invalidate,
    getGizmoStatus: () => ({
      enabled: enableGizmo,
      attached: Boolean(
        selectedId &&
          attachedObjectId === selectedId &&
          transformControls?.object &&
          transformControls.object === objectMap.get(selectedId),
      ),
      helperVisible: Boolean(gizmoHelper?.visible),
      helperInScene: Boolean(gizmoHelper && gizmoHelper.parent === scene),
      selectedId,
      wanted: gizmoWanted,
      mapHasSelected: selectedId ? objectMap.has(selectedId) : false,
      mapSize: objectMap.size,
      error: attachError,
      lastPickId,
      lastPointerNote,
      pointerDownCount,
      selectedPrimitive: selectedId
        ? (nodeMap.get(selectedId)?.primitive ??
            (nodeMap.get(selectedId)?.modelResourceId ? 'model' : null))
        : null,
    }),
    dispose: () => {
      disposed = true
      loadGeneration += 1
      try {
        loadAbort.abort()
      } catch {
        /* ignore */
      }
      cancelAnimationFrame(raf)
      raf = 0
      if (suppressTimer) {
        clearTimeout(suppressTimer)
        suppressTimer = null
      }
      if (spawnHintTimer) {
        clearInterval(spawnHintTimer)
        spawnHintTimer = null
      }
      ro.disconnect()
      window.removeEventListener('pointermove', onWindowPointerWatch, true)
      window.removeEventListener('pointerup', onWindowPointerWatch, true)
      window.removeEventListener('pointercancel', onWindowPointerWatch, true)
      window.removeEventListener('blur', onWindowBlurOrHide)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      for (const el of [renderer.domElement, container] as HTMLElement[]) {
        el.removeEventListener('pointerdown', onBlockRightButton, true)
        el.removeEventListener('mousedown', onBlockRightButton, true)
      }
      if (enableGizmo) {
        renderer.domElement.removeEventListener(
          'pointerdown',
          onDesignerPointerDownCapture,
          true,
        )
        renderer.domElement.removeEventListener('pointerup', onDesignerPointerUp)
        renderer.domElement.removeEventListener('click', onDesignerClick)
        renderer.domElement.removeEventListener('dblclick', onDblClick)
      } else {
        renderer.domElement.removeEventListener('pointerdown', onRuntimePointerDown, true)
        renderer.domElement.removeEventListener('pointermove', onPointerMove)
        renderer.domElement.removeEventListener('pointerup', onPointerUp)
        renderer.domElement.removeEventListener('pointercancel', onRuntimePointerCancel)
        renderer.domElement.removeEventListener('dblclick', onDblClick)
        window.removeEventListener('pointerup', onWindowRuntimePointerUp, true)
        window.removeEventListener('pointercancel', onRuntimePointerCancel, true)
      }
      controls.removeEventListener('start', onOrbitStart)
      controls.removeEventListener('end', onOrbitEnd)
      controls.removeEventListener('change', onOrbitChange)
      transformControls?.detach()
      transformControls?.dispose()
      if (gizmoHelper) {
        scene.remove(gizmoHelper)
        gizmoHelper = null
      }
      clearObjects()
      scene.remove(pageGround)
      disposeGroundMesh(pageGround)
      if (gridHelper) {
        scene.remove(gridHelper)
        gridHelper.geometry.dispose()
        const gmat = gridHelper.material
        if (Array.isArray(gmat)) gmat.forEach((m) => m.dispose())
        else gmat.dispose()
        gridHelper = null
      }
      presentation.dispose()
      webglRecovery.dispose()
      controls.dispose()
      renderer.dispose()
      renderer.domElement.remove()
      labelRenderer.domElement.remove()
      panelHostLayer.remove()
    },
  }
}

export function captureCameraState(camera: PerspectiveCamera, controls: OrbitControls) {
  return {
    position: [camera.position.x, camera.position.y, camera.position.z] as [
      number,
      number,
      number,
    ],
    target: [controls.target.x, controls.target.y, controls.target.z] as [number, number, number],
  }
}

export function lookAtOrigin(camera: PerspectiveCamera, controls: OrbitControls) {
  camera.position.set(6, 5, 8)
  controls.target.set(0, 0.5, 0)
  controls.update()
}
