/**
 * 运行端挂载后：为工程里所有 ECharts 折线/面积保持后台订阅，
 * 并在每次实时推送到达时立刻把点写入缓冲（含当前页、含 document.hidden）。
 * 页面隐藏时只暂停重画；缓冲仍持续记点，恢复后曲线不断开。
 * 切页后非当前页同样续点，避免回页时旧尾巴和新进页历史对不齐画出斜线。
 *
 * 性能：推送往往是「一秒几百次、每次 1 个变量」。不能每次都遍历工程里全部
 * 实时图；按变量索引只给命中的图元记点。全量遍历留给低频保活/重建索引。
 */
import type { Widget2D } from '@web-scada/core'
import { echartTagIds } from '@/shared/echart/content'
import { isLiveEchartWidget, sampleLiveEchartWidget } from '@/shared/runtime/bindingEngine'
import { releaseChartsOnPageChange } from '@/shared/runtime/chartPageCleanup'
import { useProjectStore } from '@/stores/project'
import { useTagStore } from '@/stores/tag'
import { usePlaybackStore } from '@/stores/playback'

type LiveItem = { pageId: string; widget: Widget2D; tagIds: string[] }

let users = 0
let stopListen: (() => void) | null = null
let keepAliveTimer: ReturnType<typeof setInterval> | null = null
let lastActivePageId: string | null = null

let cachedItems: LiveItem[] | null = null
let tagIndex: Map<string, LiveItem[]> | null = null
let cachedBgKey = ''
let cacheSignature = ''

/** 保活周期：给长时间不变的变量补点，并顺带重建索引（设计端改绑定时够用）。 */
const KEEP_ALIVE_MS = 1000

function pageWidgets(page: { layers?: Array<{ widgets?: Widget2D[] }> }): Widget2D[] {
  return (page.layers ?? []).flatMap((layer) => layer.widgets ?? [])
}

function projectSignature(project: ReturnType<typeof useProjectStore>): string {
  // 页数 + 每页图元数粗指纹；绑变量变更也会在 1s 保活时重建。
  const pages = project.document.pages
  let widgets = 0
  for (const page of pages) {
    if (page.type === '3d') continue
    for (const layer of page.layers ?? []) widgets += layer.widgets?.length ?? 0
  }
  return `${pages.length}|${widgets}|${project.activePageId ?? ''}`
}

function rebuildCache(): LiveItem[] {
  const project = useProjectStore()
  const items: LiveItem[] = []
  const index = new Map<string, LiveItem[]>()
  for (const page of project.document.pages) {
    if (page.type === '3d') continue
    for (const widget of pageWidgets(page)) {
      if (widget.visible === false) continue
      if (!isLiveEchartWidget(widget)) continue
      const tagIds = echartTagIds(widget.props).filter(Boolean)
      const item: LiveItem = { pageId: page.id, widget, tagIds }
      items.push(item)
      for (const id of tagIds) {
        const list = index.get(id)
        if (list) list.push(item)
        else index.set(id, [item])
      }
    }
  }
  cachedItems = items
  tagIndex = index
  cacheSignature = projectSignature(project)
  return items
}

function ensureCache(): LiveItem[] {
  const project = useProjectStore()
  const sig = projectSignature(project)
  if (!cachedItems || !tagIndex || sig !== cacheSignature) return rebuildCache()
  return cachedItems
}

function syncBackgroundSubscription(tags: ReturnType<typeof useTagStore>, items: LiveItem[]): void {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    for (const id of item.tagIds) {
      if (seen.has(id)) continue
      seen.add(id)
      ids.push(id)
    }
  }
  ids.sort()
  const key = ids.join('\0')
  if (key === cachedBgKey) return
  cachedBgKey = key
  tags.setBackgroundSubscription(ids)
}

function handleActivePageChange(project: ReturnType<typeof useProjectStore>): void {
  const active = project.activePageId
  if (!active || active === lastActivePageId) return
  lastActivePageId = active
  const page = project.document.pages.find((item) => item.id === active)
  if (page && page.type !== '3d') releaseChartsOnPageChange(page)
}

function sampleItems(items: Iterable<LiveItem>, getTag: (id: string) => ReturnType<ReturnType<typeof useTagStore>['getValue']>): void {
  for (const item of items) sampleLiveEchartWidget(item.widget, getTag)
}

/** 推送到达：只给命中变更变量的图元记点（含当前页）。 */
function tickChanged(changed: string[]): void {
  try {
    if (usePlaybackStore().active) return
  } catch {
    /* pinia not ready */
  }
  if (!changed.length) return
  const tags = useTagStore()
  const project = useProjectStore()
  ensureCache()
  handleActivePageChange(project)
  const index = tagIndex
  if (!index) return
  const getTag = (id: string) => tags.getValue(id)
  const seen = new Set<LiveItem>()
  for (const id of changed) {
    const list = index.get(id)
    if (!list) continue
    for (const item of list) {
      if (seen.has(item)) continue
      seen.add(item)
      sampleLiveEchartWidget(item.widget, getTag)
    }

  }
}

/** 低频全量：保活、后台订阅、索引重建。 */
function tickKeepAlive(): void {
  try {
    if (usePlaybackStore().active) return
  } catch {
    /* pinia not ready */
  }
  const tags = useTagStore()
  const project = useProjectStore()
  const items = rebuildCache()
  syncBackgroundSubscription(tags, items)
  handleActivePageChange(project)
  const getTag = (id: string) => tags.getValue(id)
  sampleItems(items, getTag)
}

/** 调用方卸载时要执行返回的停止函数。 */
export function retainLiveTrendSampling(): () => void {
  const tags = useTagStore()
  users += 1
  if (users === 1) {
    tickKeepAlive()
    stopListen = tags.addImmediateListener((changed) => tickChanged(changed))
    keepAliveTimer = setInterval(() => tickKeepAlive(), KEEP_ALIVE_MS)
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
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer)
      keepAliveTimer = null
    }
    cachedItems = null
    tagIndex = null
    cachedBgKey = ''
    cacheSignature = ''
    lastActivePageId = null
    tags.setBackgroundSubscription([])
  }
}
