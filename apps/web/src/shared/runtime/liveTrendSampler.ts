/**
 * 运行端挂载后：为工程里所有 ECharts 折线/面积保持后台订阅，
 * 并在每次实时推送到达时立刻把点写入缓冲（含当前页、含 document.hidden）。
 * 页面隐藏时只暂停重画；缓冲仍持续记点，恢复后曲线不断开。
 * 切页后非当前页同样续点，避免回页时旧尾巴和新进页历史对不齐画出斜线。
 */
import type { Widget2D } from '@web-scada/core'
import { echartTagIds } from '@/shared/echart/content'
import { isLiveEchartWidget, sampleLiveEchartWidget } from '@/shared/runtime/bindingEngine'
import { releaseChartsOnPageChange } from '@/shared/runtime/chartPageCleanup'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { usePlaybackStore } from '@/stores/playback'

let users = 0
let stopListen: (() => void) | null = null
let lastActivePageId: string | null = null

function pageWidgets(page: { layers?: Array<{ widgets?: Widget2D[] }> }): Widget2D[] {
  return (page.layers ?? []).flatMap((layer) => layer.widgets ?? [])
}

function collectLiveEchartWidgets(): Array<{ pageId: string; widget: Widget2D }> {
  const project = useProjectStore()
  const out: Array<{ pageId: string; widget: Widget2D }> = []
  for (const page of project.document.pages) {
    if (page.type === '3d') continue
    for (const widget of pageWidgets(page)) {
      if (widget.visible === false) continue
      if (!isLiveEchartWidget(widget)) continue
      out.push({ pageId: page.id, widget })
    }
  }
  return out
}

function tick(): void {
  try {
    if (usePlaybackStore().active) return
  } catch {
    /* pinia not ready */
  }
  const tags = useTagStore()
  const project = useProjectStore()
  const items = collectLiveEchartWidgets()
  const ids = new Set<string>()
  for (const { widget } of items) {
    for (const id of echartTagIds(widget.props)) if (id) ids.add(id)
  }
  tags.setBackgroundSubscription([...ids])
  const active = project.activePageId
  if (active && active !== lastActivePageId) {
    lastActivePageId = active
    const page = project.document.pages.find((item) => item.id === active)
    if (page && page.type !== '3d') releaseChartsOnPageChange(page)
  }
  const getTag = (id: string) => tags.getValue(id)
  // 当前页也记：隐藏时重画被积压，若只靠 resolveWidgetVisual 会丢中间点。
  // 可见时与 resolveWidgetVisual 双路径可能各调一次，feedTrendCurves 按时间戳去重。
  for (const { widget } of items) {
    sampleLiveEchartWidget(widget, getTag)
  }
}

/** 调用方卸载时要执行返回的停止函数。 */
export function retainLiveTrendSampling(): () => void {
  const tags = useTagStore()
  users += 1
  if (users === 1) {
    tick()
    stopListen = tags.addImmediateListener(() => tick())
  }
  let released = false
  return () => {
    if (released) return
    released = true
    users -= 1
    if (users > 0) return
    users = 0
    stopListen?.()
    stopListen = null
    tags.setBackgroundSubscription([])
  }
}
