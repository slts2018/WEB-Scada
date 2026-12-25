/**
 * 把实时趋势 / 历史趋势图元挂成原生 ECharts 控件。
 * 设计端、运行端、3D 面板共用：位置跟 Konva 图元矩形，数据走 buildTrendLiveSpec。
 */
import type Konva from 'konva'
import type { Widget2D } from '@web-scada/core'
import { buildTrendChartOption, trendChartLayout, trendZoomOf } from '@/shared/konva/trendChart'
import type { TrendLiveOverlay, TrendLiveSlot } from '@/shared/konva/trendChartLive'
import {
  buildTrendLiveSpec,
  chartFontSize,
  setTrendChartRendered,
} from '@/shared/konva/widgetNodes'
import { TREND_TOOLBAR_ROW, trendToolbarMeasuredHeight } from '@/shared/runtime/trendHistoryQuery'
import {
  setTrendHistoryTableHeight,
  trendHistoryTableHeightOf,
  trendHistoryTableVisibleOf,
  trendTableHeightBudget,
} from '@/shared/runtime/trendHistoryTable'

/** 旋转或自带点击事件的图元仍走位图：叠层会挡拖拽 / 业务点击。 */
export function widgetUsesNativeTrend(widget: Widget2D): boolean {
  if (widget.type !== 'trendHistory') return false
  if (widget.visible === false) return false
  if (Math.abs(Number(widget.transform.rotation) || 0) > 0.01) return false
  if ((widget.events?.length ?? 0) > 0) return false
  return true
}

export function syncNativeTrendCharts(opts: {
  stage: Konva.Stage
  widgetLayer: Konva.Layer
  widgets: Widget2D[]
  overlay: TrendLiveOverlay
  /** 为 false 时图表看得见，但鼠标穿透，方便设计端拖图元 */
  interactive: boolean
  layoutOnly?: boolean
}): void {
  const scale = Math.abs(opts.stage.scaleX()) || 1
  const slots: TrendLiveSlot[] = []
  for (const widget of opts.widgets) {
    if (widget.type !== 'trendHistory') continue
    const node = opts.widgetLayer.findOne('#' + widget.id) as Konva.Group | null
    const live = widgetUsesNativeTrend(widget) && Boolean(node?.visible())
    if (node) setTrendChartRendered(node, !live)
    if (!live || !node) continue
    const rect = node.getClientRect({ skipShadow: true, skipStroke: false })
    if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) continue
    if (rect.width < 40 || rect.height < 30) continue
    const pageFont = chartFontSize(
      widget,
      Math.max(20, widget.transform.width),
      Math.max(20, widget.transform.height),
    )
    // 历史趋势的 HTML 工具栏挂在图元顶部：图表要把折行后的整条空出来，否则会被按钮盖住
    const showToolbar = widget.type === 'trendHistory' && widget.props.showToolbar !== false
    if (showToolbar) {
      const bar = trendToolbarMeasuredHeight(widget.id) ?? TREND_TOOLBAR_ROW
      rect.y += bar
      rect.height = Math.max(30, rect.height - bar)
    }
    const spec = buildTrendLiveSpec(widget, {
      width: rect.width,
      height: rect.height,
      fontSize: Math.max(10, pageFont * scale),
      // 叠层矩形已按工具条高度下移，不必再在 option 里留 chromeTop，否则标题仍贴顶却多出一块空带。
      chromeTop: 0,
      chromeBottom: 0,
    })
    // 点表：先按"没有表"排一次版，看看绘图区能有多大；让出最小绘图高度后剩下的才给表。
    // 这样短图元上表不会把曲线压成一条缝，而表的高度和图表让出的空间**是同一个数**。
    if (widget.type === 'trendHistory') {
      let tableH = 0
      if (trendHistoryTableVisibleOf(widget.id)) {
        const availablePlot = trendChartLayout(spec).grid.height
        tableH = trendTableHeightBudget(availablePlot)
        setTrendHistoryTableHeight(widget.id, tableH, availablePlot)
        // 用户拖过点表上边缘的分隔条时，图表让出的高度跟着用户定的高度走
        tableH = trendHistoryTableHeightOf(widget.id)
      } else {
        setTrendHistoryTableHeight(widget.id, tableH)
      }
      spec.chromeBottom = tableH
    }
    // 历史趋势的滑块是 ECharts 自己的显示缩放，不要再把百分比写进轴的最小/最大，否则会缩两次
    spec.zoom = widget.type === 'trendHistory' ? undefined : (trendZoomOf(widget.id) ?? undefined)
    slots.push({
      widgetId: widget.id,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      option: buildTrendChartOption(spec),
    })
  }
  opts.overlay.sync(slots, opts.interactive, opts.layoutOnly === true)
}
