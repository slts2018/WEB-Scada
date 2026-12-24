/**
 * 液位「按零件裁剪」用的稳定零件 id。
 * 优先用 mesh.name；同名按遍历顺序加 #2、#3…；无名则用「未命名」。
 * 点选预览与运行态裁剪必须用同一套规则，否则勾选对不上。
 */
import type { Mesh, Object3D } from 'three'

export function assignLiquidPartIds(root: Object3D): Map<Mesh, string> {
  const map = new Map<Mesh, string>()
  const counts = new Map<string, number>()
  root.traverse((obj) => {
    const mesh = obj as Mesh
    if (!mesh.isMesh || !mesh.geometry) return
    const base = (mesh.name || '').trim() || '未命名'
    const n = (counts.get(base) ?? 0) + 1
    counts.set(base, n)
    map.set(mesh, n === 1 ? base : `${base}#${n}`)
  })
  return map
}

export function listLiquidPartNames(root: Object3D): string[] {
  return [...assignLiquidPartIds(root).values()]
}
