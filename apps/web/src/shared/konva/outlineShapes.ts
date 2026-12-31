import Konva from 'konva'

/**
 * 基本图形里的线框形状（正方形、三角形、菱形、五边形、六边形、五角星、
 * 左/右/双向箭头、云、消息框、文件、立方体、人）。
 * 默认只描边、不填充；style.fill 设成非透明颜色时才填充。
 */
export const OUTLINE_SHAPE_TYPES = [
  'square',
  'triangle',
  'diamond',
  'pentagon',
  'hexagon',
  'star',
  'arrowLeft',
  'arrowRight',
  'arrowBoth',
  'cloud',
  'callout',
  'document',
  'cube',
  'person',
] as const

export type OutlineShapeType = (typeof OUTLINE_SHAPE_TYPES)[number]

export function isOutlineShapeType(type: string): type is OutlineShapeType {
  return (OUTLINE_SHAPE_TYPES as readonly string[]).includes(type)
}

interface Pt {
  x: number
  y: number
}

const f = (n: number) => String(Math.round(n * 100) / 100)

function polygonPath(pts: Pt[]): string {
  return pts.map((p, i) => (i === 0 ? 'M' : 'L') + f(p.x) + ' ' + f(p.y)).join(' ') + ' Z'
}

function polylinePath(pts: Pt[]): string {
  return pts.map((p, i) => (i === 0 ? 'M' : 'L') + f(p.x) + ' ' + f(p.y)).join(' ')
}

/** 正多边形顶点，拉伸到包围盒；rotDeg=-90 时第一个顶点朝上 */
function regularPolygon(n: number, x: number, y: number, w: number, h: number, rotDeg: number): Pt[] {
  const cx = x + w / 2
  const cy = y + h / 2
  const pts: Pt[] = []
  for (let i = 0; i < n; i++) {
    const a = ((rotDeg + (360 / n) * i) * Math.PI) / 180
    pts.push({ x: cx + (w / 2) * Math.cos(a), y: cy + (h / 2) * Math.sin(a) })
  }
  // 归一化到包围盒，保证贴边
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const sx = maxX > minX ? w / (maxX - minX) : 1
  const sy = maxY > minY ? h / (maxY - minY) : 1
  return pts.map((p) => ({ x: x + (p.x - minX) * sx, y: y + (p.y - minY) * sy }))
}

function starPoints(x: number, y: number, w: number, h: number): Pt[] {
  const cx = x + w / 2
  const cy = y + h / 2
  const pts: Pt[] = []
  const inner = 0.382
  for (let i = 0; i < 10; i++) {
    const a = ((-90 + 36 * i) * Math.PI) / 180
    const k = i % 2 === 0 ? 1 : inner
    pts.push({ x: cx + (w / 2) * k * Math.cos(a), y: cy + (h / 2) * k * Math.sin(a) })
  }
  const xs = pts.map((p) => p.x)
  const ys = pts.map((p) => p.y)
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const sx = maxX > minX ? w / (maxX - minX) : 1
  const sy = maxY > minY ? h / (maxY - minY) : 1
  return pts.map((p) => ({ x: x + (p.x - minX) * sx, y: y + (p.y - minY) * sy }))
}

export interface OutlineGeometry {
  /** 闭合轮廓，可填充 */
  closed: string[]
  /** 只描边的内部线 */
  open: string[]
}

/** 生成形状路径。x/y/w/h 为描边中心线的范围（已按线宽内缩） */
export function outlineGeometry(type: OutlineShapeType, x: number, y: number, w: number, h: number): OutlineGeometry {
  const X = (u: number) => x + u * w
  const Y = (v: number) => y + v * h
  const P = (u: number, v: number): Pt => ({ x: X(u), y: Y(v) })
  switch (type) {
    case 'square':
      return { closed: [polygonPath([P(0, 0), P(1, 0), P(1, 1), P(0, 1)])], open: [] }
    case 'triangle':
      return { closed: [polygonPath([P(0.5, 0), P(1, 1), P(0, 1)])], open: [] }
    case 'diamond':
      return { closed: [polygonPath([P(0.5, 0), P(1, 0.5), P(0.5, 1), P(0, 0.5)])], open: [] }
    case 'pentagon':
      return { closed: [polygonPath(regularPolygon(5, x, y, w, h, -90))], open: [] }
    case 'hexagon':
      // 平顶六边形，左右为尖角
      return { closed: [polygonPath(regularPolygon(6, x, y, w, h, 0))], open: [] }
    case 'star':
      return { closed: [polygonPath(starPoints(x, y, w, h))], open: [] }
    case 'arrowRight':
      return {
        closed: [polygonPath([P(0, 0.3), P(0.6, 0.3), P(0.6, 0), P(1, 0.5), P(0.6, 1), P(0.6, 0.7), P(0, 0.7)])],
        open: [],
      }
    case 'arrowLeft':
      return {
        closed: [polygonPath([P(1, 0.3), P(0.4, 0.3), P(0.4, 0), P(0, 0.5), P(0.4, 1), P(0.4, 0.7), P(1, 0.7)])],
        open: [],
      }
    case 'arrowBoth':
      return {
        closed: [
          polygonPath([
            P(0, 0.5),
            P(0.3, 0),
            P(0.3, 0.3),
            P(0.7, 0.3),
            P(0.7, 0),
            P(1, 0.5),
            P(0.7, 1),
            P(0.7, 0.7),
            P(0.3, 0.7),
            P(0.3, 1),
          ]),
        ],
        open: [],
      }
    case 'cloud': {
      const d = [
        'M' + f(X(0.25)) + ' ' + f(Y(0.85)),
        'C' + f(X(0.1)) + ' ' + f(Y(0.85)) + ' ' + f(X(0.0)) + ' ' + f(Y(0.74)) + ' ' + f(X(0.03)) + ' ' + f(Y(0.6)),
        'C' + f(X(0.05)) + ' ' + f(Y(0.5)) + ' ' + f(X(0.12)) + ' ' + f(Y(0.43)) + ' ' + f(X(0.21)) + ' ' + f(Y(0.42)),
        'C' + f(X(0.22)) + ' ' + f(Y(0.22)) + ' ' + f(X(0.4)) + ' ' + f(Y(0.1)) + ' ' + f(X(0.53)) + ' ' + f(Y(0.2)),
        'C' + f(X(0.62)) + ' ' + f(Y(0.1)) + ' ' + f(X(0.8)) + ' ' + f(Y(0.16)) + ' ' + f(X(0.8)) + ' ' + f(Y(0.34)),
        'C' + f(X(0.93)) + ' ' + f(Y(0.34)) + ' ' + f(X(1.0)) + ' ' + f(Y(0.46)) + ' ' + f(X(0.97)) + ' ' + f(Y(0.6)),
        'C' + f(X(0.95)) + ' ' + f(Y(0.75)) + ' ' + f(X(0.86)) + ' ' + f(Y(0.85)) + ' ' + f(X(0.74)) + ' ' + f(Y(0.85)),
        'Z',
      ].join(' ')
      return { closed: [d], open: [] }
    }
    case 'callout': {
      // 圆角消息框，左下有一个指向下方的尾巴
      const r = Math.min(w, h) * 0.16
      const bottom = Y(0.72)
      const d = [
        'M' + f(x + r) + ' ' + f(y),
        'H' + f(x + w - r),
        'Q' + f(x + w) + ' ' + f(y) + ' ' + f(x + w) + ' ' + f(y + r),
        'V' + f(bottom - r),
        'Q' + f(x + w) + ' ' + f(bottom) + ' ' + f(x + w - r) + ' ' + f(bottom),
        'H' + f(X(0.42)),
        'L' + f(X(0.2)) + ' ' + f(y + h),
        'L' + f(X(0.28)) + ' ' + f(bottom),
        'H' + f(x + r),
        'Q' + f(x) + ' ' + f(bottom) + ' ' + f(x) + ' ' + f(bottom - r),
        'V' + f(y + r),
        'Q' + f(x) + ' ' + f(y) + ' ' + f(x + r) + ' ' + f(y),
        'Z',
      ].join(' ')
      return { closed: [d], open: [] }
    }
    case 'document': {
      // 文件：右上折角
      const fold = Math.min(w, h) * 0.28
      const outline = polygonPath([
        { x, y },
        { x: x + w - fold, y },
        { x: x + w, y: y + fold },
        { x: x + w, y: y + h },
        { x, y: y + h },
      ])
      const corner = polylinePath([
        { x: x + w - fold, y },
        { x: x + w - fold, y: y + fold },
        { x: x + w, y: y + fold },
      ])
      return { closed: [outline], open: [corner] }
    }
    case 'cube': {
      const dx = w * 0.3
      const dy = h * 0.3
      const fl = x
      const ft = y + dy
      const fr = x + w - dx
      const fb = y + h
      const outline = polygonPath([
        { x: fl, y: fb },
        { x: fl, y: ft },
        { x: fl + dx, y },
        { x: x + w, y },
        { x: x + w, y: fb - dy },
        { x: fr, y: fb },
      ])
      const inner =
        polylinePath([
          { x: fl, y: ft },
          { x: fr, y: ft },
          { x: fr, y: fb },
        ]) +
        ' ' +
        polylinePath([
          { x: fr, y: ft },
          { x: x + w, y },
        ])
      return { closed: [outline], open: [inner] }
    }
    case 'person': {
      const hr = Math.min(w * 0.2, h * 0.17)
      const cx = x + w / 2
      const cy = y + hr
      const head =
        'M' + f(cx - hr) + ' ' + f(cy) +
        ' A' + f(hr) + ' ' + f(hr) + ' 0 1 0 ' + f(cx + hr) + ' ' + f(cy) +
        ' A' + f(hr) + ' ' + f(hr) + ' 0 1 0 ' + f(cx - hr) + ' ' + f(cy) +
        ' Z'
      const top = y + hr * 2 + h * 0.06
      const body = [
        'M' + f(x) + ' ' + f(y + h),
        'C' + f(x) + ' ' + f(top + (y + h - top) * 0.25) + ' ' + f(X(0.2)) + ' ' + f(top) + ' ' + f(cx) + ' ' + f(top),
        'C' + f(X(0.8)) + ' ' + f(top) + ' ' + f(x + w) + ' ' + f(top + (y + h - top) * 0.25) + ' ' + f(x + w) + ' ' + f(y + h),
        'Z',
      ].join(' ')
      return { closed: [head, body], open: [] }
    }
  }
}

function num(style: Record<string, unknown>, key: string, fallback: number) {
  const v = style[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function str(style: Record<string, unknown>, key: string, fallback: string) {
  const v = style[key]
  return typeof v === 'string' ? v : fallback
}

function isTransparent(color: string): boolean {
  const k = color.trim().toLowerCase().replace(/\s+/g, '')
  return !k || k === 'transparent' || k === 'none' || /^rgba\([^)]*,0(\.0+)?\)$/.test(k)
}

export function buildOutlineShape(
  widget: { type: string; style: Record<string, unknown> },
  width: number,
  height: number,
  opacity: number,
): Konva.Group {
  const style = widget.style
  const type = widget.type as OutlineShapeType
  const strokeWidth = Math.max(0, num(style, 'strokeWidth', 2))
  const stroke = str(style, 'stroke', '#e2e8f0')
  const fillRaw = str(style, 'fill', 'transparent')
  const fill = isTransparent(fillRaw) ? undefined : fillRaw
  const g = new Konva.Group({ name: 'shape' })
  g.setAttr('boxWidth', width)
  g.setAttr('boxHeight', height)
  // 透明底板：线框内部也能点中、框选
  g.add(new Konva.Rect({ width, height, fill: 'rgba(0,0,0,0)' }))
  const inset = Math.min(strokeWidth / 2, width / 4, height / 4)
  const geo = outlineGeometry(type, inset, inset, Math.max(1, width - inset * 2), Math.max(1, height - inset * 2))
  for (const d of geo.closed) {
    g.add(
      new Konva.Path({
        data: d,
        fill,
        stroke,
        strokeWidth,
        lineJoin: 'round',
        lineCap: 'round',
        opacity,
        listening: false,
      }),
    )
  }
  for (const d of geo.open) {
    g.add(
      new Konva.Path({
        data: d,
        stroke,
        strokeWidth,
        lineJoin: 'round',
        lineCap: 'round',
        opacity,
        listening: false,
      }),
    )
  }
  return g
}
