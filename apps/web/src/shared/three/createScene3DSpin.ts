/**
 * 3D 持续旋转：整模 / 零件绕轴不停转。
 * 角速度 = speed(度/秒) × factor；factor 由变量量程映射，0 则停止。
 * 整模转在 focusRoot（有模型时）上叠加，不污染外层 wrap 的工程朝向。
 */
import {
  Box3,
  MathUtils,
  Matrix4,
  Mesh,
  Quaternion,
  Vector3,
  type Object3D,
} from 'three'
import type { AnimationLinkSpin, Object3DNode } from '@web-scada/core'
import type { ResolvedSpin } from '@/shared/runtime/bindingEngine3d'
import { assignLiquidPartIds } from '@/shared/three/liquidPartIds'

export type SpinHandle = {
  scope: 'object' | 'parts'
  axis: 'x' | 'y' | 'z'
  /** 当前角速度 rad/s */
  rateRad: number
  /** 累计角 rad */
  angle: number
  partNames: string[]
  partKey: string
  partBases: Map<string, PartBase> | null
}

const AXIS_X = new Vector3(1, 0, 0)
const AXIS_Y = new Vector3(0, 1, 0)
const AXIS_Z = new Vector3(0, 0, 1)
const _q = new Quaternion()
const _m = new Matrix4()

type PartBase = {
  mesh: Mesh
  baseQuat: Quaternion
  basePos: Vector3
  /** 零件几何中心（父节点坐标系，取基准姿态时） */
  center: Vector3
  /** 旋转轴方向（父节点坐标系），= 模型根节点的局部轴换算到父节点 */
  axisParent: Vector3
}

function axisVec(axis: 'x' | 'y' | 'z'): Vector3 {
  return axis === 'x' ? AXIS_X : axis === 'z' ? AXIS_Z : AXIS_Y
}

export function spinTargetRoot(obj: Object3D): Object3D {
  const focus = obj.userData.focusRoot as Object3D | undefined
  return focus || obj
}

/** 设计态：有启用的 spin 连接则按满速（factor=±1 看 speed 符号）预览 */
export function spinFromLinks(visual: Object3DNode): ResolvedSpin | null {
  const link = (visual.animationLinks ?? []).find(
    (l): l is AnimationLinkSpin => l.type === 'spin' && l.enabled,
  )
  if (!link) return null
  const scope = link.scope === 'parts' ? 'parts' : 'object'
  const axis = link.axis === 'x' || link.axis === 'z' ? link.axis : 'y'
  const speed = Number(link.speed) || 0
  const partNames = Array.isArray(link.partNames)
    ? link.partNames.map((p) => String(p || '').trim()).filter(Boolean)
    : []
  return {
    factor: speed === 0 ? 0 : 1,
    speed,
    scope,
    axis,
    partNames,
  }
}

/** 运行/实时预览：优先用 bindingEngine 挂上的 .spin */
export function spinFromRawNode(visual: Object3DNode): ResolvedSpin | null {
  const resolved = (visual as Object3DNode & { spin?: ResolvedSpin | null }).spin
  if (resolved !== undefined) return resolved
  return spinFromLinks(visual)
}

function designSpinFromGroup(g: {
  speed: number
  axis?: 'x' | 'y' | 'z'
  partNames?: string[]
}): ResolvedSpin {
  const speed = Number(g.speed) || 0
  return {
    factor: speed === 0 ? 0 : 1,
    speed,
    scope: 'parts',
    axis: g.axis === 'x' || g.axis === 'z' ? g.axis : 'y',
    partNames: Array.isArray(g.partNames)
      ? g.partNames.map((p) => String(p || '').trim()).filter(Boolean)
      : [],
  }
}

/** 设计态：全部组（第 1 组 = 连接自身，其后为附加零件组），按满速预览 */
export function spinGroupsFromLinks(visual: Object3DNode): ResolvedSpin[] | null {
  const link = (visual.animationLinks ?? []).find(
    (l): l is AnimationLinkSpin => l.type === 'spin' && l.enabled,
  )
  if (!link) return null
  const first = spinFromLinks(visual)
  if (!first) return null
  const out: ResolvedSpin[] = [first]
  if (Array.isArray(link.groups)) {
    for (const g of link.groups) {
      if (!g || g.enabled === false) continue
      out.push(designSpinFromGroup(g))
    }
  }
  return out
}

/** 运行/实时预览：优先用 bindingEngine 挂上的 .spins（含附加组） */
export function spinGroupsFromRawNode(visual: Object3DNode): ResolvedSpin[] | null {
  const resolved = (visual as Object3DNode & { spins?: ResolvedSpin[] | null }).spins
  if (resolved !== undefined) return resolved
  return spinGroupsFromLinks(visual)
}

export function makeSpinHandle(spin: ResolvedSpin, prev?: SpinHandle | null): SpinHandle {
  const partKey = spin.partNames.slice().sort().join('\0')
  const keepParts =
    prev &&
    prev.scope === 'parts' &&
    spin.scope === 'parts' &&
    prev.partKey === partKey &&
    prev.axis === spin.axis
      ? prev.partBases
      : null
  return {
    scope: spin.scope,
    axis: spin.axis,
    rateRad: MathUtils.degToRad(spin.speed * spin.factor),
    angle: prev?.angle ?? 0,
    partNames: [...spin.partNames],
    partKey,
    partBases: keepParts,
  }
}

function ensurePartBases(obj: Object3D, handle: SpinHandle) {
  if (handle.partBases) return
  const root = spinTargetRoot(obj)
  const ids = assignLiquidPartIds(root)
  const map = new Map<string, PartBase>()
  const wanted = new Set(handle.partNames)
  root.updateMatrixWorld(true)
  for (const [mesh, name] of ids) {
    if (!wanted.has(name)) continue
    // 轴：模型根节点局部轴 → 该零件父节点坐标系（零件自身节点可能被 CAD 旋转过，不能直接用零件局部轴）
    const axisParent = axisVec(handle.axis).clone()
    const parent = mesh.parent
    if (parent) {
      _m.copy(parent.matrixWorld).invert().multiply(root.matrixWorld)
      axisParent.transformDirection(_m)
    }
    if (axisParent.lengthSq() < 1e-12) axisParent.copy(axisVec(handle.axis))
    axisParent.normalize()
    // 中心：先取零件自身几何中心；下面再统一改成本组共同中心
    const center = new Vector3()
    const geo = mesh.geometry
    if (geo) {
      if (!geo.boundingBox) geo.computeBoundingBox()
      if (geo.boundingBox && !geo.boundingBox.isEmpty()) geo.boundingBox.getCenter(center)
    }
    mesh.localToWorld(center)
    if (parent) parent.worldToLocal(center)
    map.set(name, {
      mesh,
      baseQuat: mesh.quaternion.clone(),
      basePos: mesh.position.clone(),
      center,
      axisParent,
    })
  }
  // 共同中心：本组所有选中零件几何包围盒（模型根节点坐标系）的并集中心。
  // 组内零件作为一个整体绕「过该中心、平行于所选轴」的直线转，零件之间相对位置不变。
  if (map.size) {
    const union = new Box3()
    const tmp = new Box3()
    const invRoot = new Matrix4().copy(root.matrixWorld).invert()
    for (const entry of map.values()) {
      const mesh = entry.mesh
      const geo = mesh.geometry
      if (!geo) continue
      if (!geo.boundingBox) geo.computeBoundingBox()
      if (!geo.boundingBox || geo.boundingBox.isEmpty()) continue
      tmp.copy(geo.boundingBox).applyMatrix4(_m.copy(invRoot).multiply(mesh.matrixWorld))
      union.union(tmp)
    }
    if (!union.isEmpty()) {
      const centerRoot = union.getCenter(new Vector3())
      for (const entry of map.values()) {
        const parent = entry.mesh.parent
        const c = centerRoot.clone()
        if (parent) {
          c.applyMatrix4(root.matrixWorld)
          parent.worldToLocal(c)
        }
        entry.center.copy(c)
      }
    }
  }
  handle.partBases = map
}

/** 按当前 angle 把旋转写到场景对象（不改工程 transform） */
export function applySpinPose(obj: Object3D, handle: SpinHandle) {
  if (handle.scope === 'parts') {
    if (!handle.partNames.length || handle.rateRad === 0 && handle.angle === 0) {
      // 仍要能清掉旧姿态
    }
    ensurePartBases(obj, handle)
    if (!handle.partBases || handle.partBases.size === 0) return
    for (const entry of handle.partBases.values()) {
      _q.setFromAxisAngle(entry.axisParent, handle.angle)
      // 在父节点坐标系里绕「过本组共同中心、平行于模型轴」的直线旋转
      entry.mesh.quaternion.copy(_q).multiply(entry.baseQuat)
      entry.mesh.position
        .copy(entry.basePos)
        .sub(entry.center)
        .applyQuaternion(_q)
        .add(entry.center)
    }
    return
  }
  const target = spinTargetRoot(obj)
  // 有 focusRoot：只转模型内容，外层 wrap 仍是工程朝向
  if (target !== obj) {
    target.quaternion.setFromAxisAngle(axisVec(handle.axis), handle.angle)
    return
  }
  // 无 focusRoot 的图元：先恢复工程朝向再叠加轴转
  const base = obj.userData.scadaSpinBaseEuler as [number, number, number] | undefined
  if (base) {
    obj.rotation.set(base[0], base[1], base[2])
  }
  obj.rotateOnAxis(axisVec(handle.axis), handle.angle)
}

/** 推进角度并应用；返回是否仍在转（需要续帧） */
export function advanceSpin(obj: Object3D, handle: SpinHandle, dtSec: number): boolean {
  if (handle.rateRad !== 0) {
    handle.angle += handle.rateRad * dtSec
    // 防止角度无限增大
    if (handle.angle > Math.PI * 8 || handle.angle < -Math.PI * 8) {
      handle.angle = ((handle.angle + Math.PI) % (Math.PI * 2)) - Math.PI
      // 零件基姿态不变；整模用绝对角，归一化后视觉连续
      if (handle.scope === 'parts' && handle.partBases) {
        // 角度折叠后仍用同一 baseQuat × q(angle)
      }
    }
  }
  applySpinPose(obj, handle)
  return handle.rateRad !== 0
}

/** 去掉视觉旋转，恢复零件/模型基姿态（写回工程朝向前调用） */
export function clearSpinPose(obj: Object3D, handle: SpinHandle) {
  if (handle.scope === 'parts') {
    if (!handle.partBases) return
    for (const entry of handle.partBases.values()) {
      entry.mesh.quaternion.copy(entry.baseQuat)
      entry.mesh.position.copy(entry.basePos)
    }
    return
  }
  const target = spinTargetRoot(obj)
  if (target !== obj) {
    target.quaternion.identity()
    return
  }
  const base = obj.userData.scadaSpinBaseEuler as [number, number, number] | undefined
  if (base) obj.rotation.set(base[0], base[1], base[2])
}
