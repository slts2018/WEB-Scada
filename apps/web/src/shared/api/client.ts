import type {
  DeviceLinkStatus,
  DeviceMeta,
  ProjectDocument,
  PublishPackage,
  TagAlarmConfig,
  TagMeta,
  TagValue,
  ActiveAlarm,
  AlarmEvent,
} from '@web-scada/core'
import type { ProjectIndexItem, PublishIndexItem } from '@/shared/storage/projectStorage'

const API_BASE = import.meta.env.VITE_API_BASE || '/api'
const API_TOKEN = String(import.meta.env.VITE_SCADA_API_TOKEN || '').trim()

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

function authHeaders(): Record<string, string> {
  if (!API_TOKEN) return {}
  return {
    Authorization: `Bearer ${API_TOKEN}`,
    'X-SCADA-Token': API_TOKEN,
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders(),
      ...init?.headers,
    },
  })
  if (!res.ok) {
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    throw new ApiError(`API ${res.status} ${path}`, res.status, body)
  }
  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

export async function healthCheck(): Promise<boolean> {
  try {
    const data = await request<{ ok: boolean }>('/health', {
      method: 'GET',
      signal: AbortSignal.timeout(2500),
    })
    return Boolean(data.ok)
  } catch {
    return false
  }
}

export async function apiListProjects(): Promise<{
  items: ProjectIndexItem[]
  lastProjectId: string | null
}> {
  return request('/projects')
}

export async function apiGetProject(id: string): Promise<ProjectDocument> {
  return request(`/projects/${encodeURIComponent(id)}`)
}

export async function apiSaveProject(doc: ProjectDocument): Promise<ProjectDocument> {
  return request(`/projects/${encodeURIComponent(doc.meta.id)}`, {
    method: 'PUT',
    body: JSON.stringify(doc),
  })
}

export async function apiDeleteProject(id: string): Promise<void> {
  await request(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** 把文档引用的资源拷到本工程目录并改写 /api/files 路径。不入库，调用方再 save。 */
export async function apiAdoptProjectResources(doc: ProjectDocument): Promise<ProjectDocument> {
  return request(`/projects/${encodeURIComponent(doc.meta.id)}/adopt-resources`, {
    method: 'POST',
    body: JSON.stringify(doc),
  })
}

/** 下载完整工程包（JSON + 资源 zip）。响应头到达后按字节回报下载进度。 */
export async function apiExportProject(
  id: string,
  onDownload?: (progress: SiteDownloadProgress) => void,
  opts?: { packageName?: string; downloadName?: string },
): Promise<{ blob: Blob; fileName: string }> {
  const query = new URLSearchParams()
  const packageName = opts?.packageName?.trim()
  const downloadName = opts?.downloadName?.trim()
  if (packageName) query.set('name', packageName)
  if (downloadName) query.set('fileName', downloadName)
  const qs = query.toString()
  const res = await fetch(
    `${API_BASE}/projects/${encodeURIComponent(id)}/export${qs ? `?${qs}` : ''}`,
    {
    method: 'GET',
    headers: {
      Accept: 'application/zip',
      ...authHeaders(),
    },
  },
  )
  if (!res.ok) {
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    throw new ApiError(`API ${res.status} /projects/${id}/export`, res.status, body)
  }
  return readZipDownload(res, 'project.webscada.zip', onDownload)
}

export interface SiteDownloadProgress {
  received: number
  total: number
}

/** 下载网站部署包（Runtime + 工程 + 资源）。有 Content-Length 时回报下载进度。 */
export async function apiExportSite(
  id: string,
  onDownload?: (progress: SiteDownloadProgress) => void,
): Promise<{ blob: Blob; fileName: string }> {
  const res = await fetch(`${API_BASE}/projects/${encodeURIComponent(id)}/export/site`, {
    method: 'GET',
    headers: {
      Accept: 'application/zip',
      ...authHeaders(),
    },
  })
  if (!res.ok) {
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    throw new ApiError(`API ${res.status} /projects/${id}/export/site`, res.status, body)
  }
  return readZipDownload(res, 'WebScada-Site.zip', onDownload)
}

async function readZipDownload(
  res: Response,
  fallbackName: string,
  onDownload?: (progress: SiteDownloadProgress) => void,
): Promise<{ blob: Blob; fileName: string }> {
  const fileName = zipFileName(res, fallbackName)
  const total = Number(res.headers.get('Content-Length') || 0)
  const reader = res.body?.getReader()
  if (!reader) {
    const blob = await res.blob()
    onDownload?.({ received: blob.size, total: total || blob.size })
    return { blob, fileName }
  }
  const chunks: BlobPart[] = []
  let received = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    chunks.push(value)
    received += value.byteLength
    onDownload?.({ received, total })
  }
  return { blob: new Blob(chunks, { type: 'application/zip' }), fileName }
}

function zipFileName(res: Response, fallbackName: string): string {
  const disposition = res.headers.get('Content-Disposition') || ''
  const utfMatch = disposition.match(/filename\*=UTF-8''([^;]+)/i)
  const plainMatch = disposition.match(/filename="?([^";]+)"?/i)
  if (utfMatch?.[1]) {
    try {
      return decodeURIComponent(utfMatch[1])
    } catch {
      return utfMatch[1]
    }
  }
  if (plainMatch?.[1]) return plainMatch[1]
  return fallbackName
}

export interface ImportUploadEvent {
  /** upload：文件还在传到服务端；unpack：字节已到，服务端正在解压写入 */
  phase: 'upload' | 'unpack'
  loaded: number
  total: number
}

/** 导入工程包 → 服务端新建工程并返回文档。上传进度走 XHR，fetch 拿不到已发送字节。 */
export function apiImportProject(
  file: File,
  onProgress?: (event: ImportUploadEvent) => void,
  opts?: { projectName?: string },
): Promise<ProjectDocument> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `${API_BASE}/projects/import`)
    xhr.responseType = 'text'
    const headers = authHeaders()
    for (const [key, value] of Object.entries(headers)) {
      if (value) xhr.setRequestHeader(key, value)
    }
    const total = file.size
    const report = (phase: ImportUploadEvent['phase'], loaded: number) => {
      onProgress?.({ phase, loaded, total })
    }
    report('upload', 0)
    xhr.upload.onprogress = (ev) => {
      const known = ev.lengthComputable ? ev.total : total
      report('upload', Math.min(known, ev.loaded))
    }
    xhr.upload.onload = () => report('unpack', total)
    xhr.onload = () => {
      let body: unknown
      try {
        body = xhr.responseText ? JSON.parse(xhr.responseText) : undefined
      } catch {
        body = undefined
      }
      if (xhr.status >= 200 && xhr.status < 300 && body && typeof body === 'object') {
        resolve(body as ProjectDocument)
        return
      }
      reject(new ApiError(`API ${xhr.status} /projects/import`, xhr.status, body))
    }
    xhr.onerror = () => reject(new ApiError('API network /projects/import', 0))
    xhr.onabort = () => reject(new ApiError('API abort /projects/import', 0))
    const form = new FormData()
    form.append('file', file, file.name)
    const projectName = opts?.projectName?.trim()
    if (projectName) form.append('name', projectName)
    xhr.send(form)
  })
}

export async function apiListPublishes(): Promise<{ items: PublishIndexItem[] }> {
  return request('/publishes')
}

export async function apiGetPublish(projectId: string): Promise<PublishPackage> {
  return request(`/publishes/${encodeURIComponent(projectId)}?_=${Date.now()}`, {
    cache: 'no-store',
  })
}

export async function apiGetLatestPublish(): Promise<PublishPackage> {
  return request(`/publishes/latest?_=${Date.now()}`, {
    cache: 'no-store',
  })
}

export async function apiSavePublish(pkg: PublishPackage): Promise<PublishPackage> {
  return request(`/publishes/${encodeURIComponent(pkg.manifest.projectId)}`, {
    method: 'PUT',
    body: JSON.stringify(pkg),
  })
}

export interface DbSettingsPublic {
  mysql: {
    host: string
    port: number
    user: string
    database: string
    fallbackToFile: boolean
    passwordSet: boolean
    passwordMasked: string
  }
  influx: {
    url: string
    org: string
    bucket: string
    measurement: string
    required: boolean
    tokenSet: boolean
    tokenMasked: string
  }
  retention?: {
    historyDays: number
    alarmDays: number
    logDays: number
  }
}

export interface StoragePathInfo {
  path: string | null
  running: boolean
  managed: boolean
}

export interface StoragePathsSnapshot {
  history: StoragePathInfo
  mysql: StoragePathInfo
  logs: StoragePathInfo
}

export interface StoragePathChangeResult {
  ok: boolean
  changed: boolean
  from: string | null
  to: string | null
  error?: string
}

export interface DbStatusSnapshot {
  mysql: { ready: boolean; error: string | null; host: string; port: number; database: string }
  influx: {
    ready: boolean
    error: string | null
    url: string
    org: string
    bucket: string
    configured: boolean
  }
  storage: 'mysql' | 'file'
}

export async function apiGetDatabaseSettings(): Promise<{
  settings: DbSettingsPublic
  status: DbStatusSnapshot
  storagePaths?: StoragePathsSnapshot
}> {
  return request('/settings/database')
}

export async function apiSaveDatabaseSettings(body: {
  mysql?: Partial<{
    host: string
    port: number
    user: string
    password: string
    database: string
    fallbackToFile: boolean
  }>
  influx?: Partial<{
    url: string
    token: string
    org: string
    bucket: string
    measurement: string
    required: boolean
  }>
  retention?: Partial<{
    historyDays: number
    alarmDays: number
    logDays: number
  }>
  storagePaths?: Partial<{
    history: string
    mysql: string
    logs: string
  }>
}): Promise<{
  ok: boolean
  mysqlOk: boolean
  influxOk: boolean
  settings: DbSettingsPublic
  status: DbStatusSnapshot
  storagePaths?: StoragePathsSnapshot
  pathResults?: Partial<Record<'history' | 'mysql' | 'logs', StoragePathChangeResult>>
}> {
  return request('/settings/database', {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export async function apiTestDatabaseSettings(body: {
  mysql?: Partial<{
    host: string
    port: number
    user: string
    password: string
    database: string
  }>
  influx?: Partial<{
    url: string
    token: string
    org: string
    bucket: string
  }>
}): Promise<{
  mysql: { ok: boolean; error?: string }
  influx: { ok: boolean; error?: string }
}> {
  return request('/settings/database/test', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function apiPickFolder(body: {
  initial?: string
  title?: string
}): Promise<{ cancelled: boolean; path: string | null }> {
  return request('/settings/database/pick-folder', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

export async function apiListTags(): Promise<{ items: TagMeta[]; values: TagValue[] }> {
  return request('/tags')
}

export async function apiListAlarms(tagId?: string): Promise<{ items: TagAlarmConfig[] }> {
  const q = tagId ? `?tagId=${encodeURIComponent(tagId)}` : ''
  return request(`/alarms${q}`)
}

export async function apiAckAlarm(alarmId: string): Promise<{
  ok: boolean
  removed: boolean
  alarm?: ActiveAlarm
}> {
  return request(`/alarms/${encodeURIComponent(alarmId)}/ack`, { method: 'POST' })
}

export async function apiListActiveAlarms(): Promise<{ items: ActiveAlarm[] }> {
  return request('/alarms/active')
}

export async function apiListAlarmEvents(query?: {
  tagId?: string
  from?: number
  to?: number
  limit?: number
}): Promise<{ items: AlarmEvent[] }> {
  const params = new URLSearchParams()
  if (query?.tagId) params.set('tagId', query.tagId)
  if (query?.from != null) params.set('from', String(query.from))
  if (query?.to != null) params.set('to', String(query.to))
  if (query?.limit != null) params.set('limit', String(query.limit))
  const q = params.toString()
  return request(`/alarms/events${q ? `?${q}` : ''}`)
}

export async function apiCreateAlarm(body: TagAlarmConfig): Promise<TagAlarmConfig> {
  return request('/alarms', { method: 'POST', body: JSON.stringify(body) })
}

export async function apiUpdateAlarm(alarmId: string, body: TagAlarmConfig): Promise<TagAlarmConfig> {
  return request(`/alarms/${encodeURIComponent(alarmId)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })
}

export async function apiDeleteAlarm(alarmId: string): Promise<void> {
  await request(`/alarms/${encodeURIComponent(alarmId)}`, { method: 'DELETE' })
}

export async function apiCreateTag(meta: TagMeta): Promise<TagMeta> {
  return request('/tags', { method: 'POST', body: JSON.stringify(meta) })
}

export async function apiUpdateTag(tagId: string, patch: Partial<TagMeta>): Promise<TagMeta> {
  return request(`/tags/${encodeURIComponent(tagId)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export async function apiDeleteTag(tagId: string): Promise<void> {
  await request(`/tags/${encodeURIComponent(tagId)}`, { method: 'DELETE' })
}

export async function apiListDevices(): Promise<{ items: DeviceMeta[] }> {
  return request('/devices')
}

export async function apiListDeviceStatus(): Promise<{ items: DeviceLinkStatus[] }> {
  return request('/devices/status')
}

export async function apiCreateDevice(meta: DeviceMeta): Promise<DeviceMeta> {
  return request('/devices', { method: 'POST', body: JSON.stringify(meta) })
}

export async function apiUpdateDevice(
  deviceId: string,
  patch: Partial<DeviceMeta>,
): Promise<DeviceMeta> {
  return request(`/devices/${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    body: JSON.stringify(patch),
  })
}

export async function apiDeleteDevice(deviceId: string): Promise<void> {
  await request(`/devices/${encodeURIComponent(deviceId)}`, { method: 'DELETE' })
}

/** 一次性连通性探测（按当前表单协议/通道，无需先保存） */
export async function apiTestDeviceConnection(input: {
  protocol: DeviceMeta['protocol']
  channel?: string
  deviceId?: string
}): Promise<{ ok: boolean; message: string }> {
  return request('/devices/test-connection', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** 立即对全部可探测设备做连通性检测，并返回状态快照 */
export async function apiProbeDevicesNow(): Promise<{
  ok: boolean
  probed: number
  items: DeviceLinkStatus[]
}> {
  return request('/devices/probe-now', { method: 'POST' })
}

export async function apiWriteTag(
  tagId: string,
  value: boolean | number | string | null,
): Promise<{ ok: boolean; message: string; value?: TagValue }> {
  return request(`/tags/${encodeURIComponent(tagId)}/write`, {
    method: 'POST',
    body: JSON.stringify({ value }),
  })
}

export async function apiGetTagHistory(
  tagId: string,
  opts?: { start?: string; stop?: string; limit?: number },
): Promise<{ tagId: string; points: Array<{ tagId: string; time: string; value: number | string | null; quality: string }> }> {
  const q = new URLSearchParams()
  if (opts?.start) q.set('start', opts.start)
  if (opts?.stop) q.set('stop', opts.stop)
  if (opts?.limit) q.set('limit', String(opts.limit))
  const suffix = q.toString() ? `?${q}` : ''
  return request(`/tags/${encodeURIComponent(tagId)}/history${suffix}`)
}

export interface TagHistoryPoint {
  tagId: string
  time: string
  value: number | string | null
  quality?: string | null
}

export interface TagHistoryBatchResult {
  from: string
  to: string
  /** 服务端实陀使用的聚合窗口（如 "30s"）；原始点时为 null */
  window: string | null
  agg: string
  series: Array<{ tagId: string; points: TagHistoryPoint[] }>
}

/**
 * 多变量批量历史查询（历史趋势图元用）。
 *
 * 超时 / 取消由调用方传 signal（公共 `request()` 不设默认超时，
 * 避免影响其它接口）。
 */
export interface PlaybackSnapshot {
  at: number
  values: TagValue[]
  alarms: ActiveAlarm[]
  /** 当前仍存在的报警配置 created_at。旧服务端可能没有这个字段。 */
  alarmConfigCreatedAt?: Record<string, number>
  /** 全部报警配置删除记录。旧服务端可能没有这个字段。 */
  alarmTombstones?: Array<{ alarmId: string; deletedAt: number }>
}

/** Project playback snapshot: last point at/before at; tags without history are omitted. */
export async function apiPlaybackSnapshot(opts: {
  at: number
  tagIds: string[]
  signal?: AbortSignal
}): Promise<PlaybackSnapshot> {
  const q = new URLSearchParams()
  q.set('at', String(Math.round(opts.at)))
  if (opts.tagIds.length) q.set('tagIds', opts.tagIds.join(','))
  return request(`/playback/snapshot?${q.toString()}`, { method: 'GET', signal: opts.signal })
}


export async function apiQueryTagHistory(opts: {
  tagIds: string[]
  start?: string
  stop?: string
  maxPoints?: number
  window?: string | null
  agg?: string
  signal?: AbortSignal
}): Promise<TagHistoryBatchResult> {
  const q = new URLSearchParams()
  q.set('tagIds', opts.tagIds.join(','))
  if (opts.start) q.set('start', opts.start)
  if (opts.stop) q.set('stop', opts.stop)
  if (opts.maxPoints) q.set('maxPoints', String(opts.maxPoints))
  if (opts.window) q.set('window', opts.window)
  if (opts.agg) q.set('agg', opts.agg)
  return request(`/tags/history/batch?${q.toString()}`, { method: 'GET', signal: opts.signal })
}

export function tagsWebSocketUrl(): string {
  const base = import.meta.env.VITE_API_BASE || '/api'
  const tokenQ = API_TOKEN ? `?token=${encodeURIComponent(API_TOKEN)}` : ''
  if (base.startsWith('http')) {
    const u = new URL(base)
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'
    u.pathname = `${u.pathname.replace(/\/$/, '')}/ws/tags`
    u.search = API_TOKEN ? `token=${encodeURIComponent(API_TOKEN)}` : ''
    return u.toString()
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${window.location.host}${base}/ws/tags${tokenQ}`
}

export async function apiUploadResource(
  projectId: string,
  file: File,
): Promise<{
  id: string
  name: string
  kind: 'image' | 'svg' | 'model' | 'other'
  path: string
  mimeType?: string
  size: number
}> {
  const form = new FormData()
  form.append('file', file, file.name)
  const res = await fetch(
    `${API_BASE}/resources/upload?projectId=${encodeURIComponent(projectId)}`,
    {
      method: 'POST',
      body: form,
      headers: {
        ...authHeaders(),
      },
    },
  )
  if (!res.ok) {
    let body: unknown
    try {
      body = await res.json()
    } catch {
      body = undefined
    }
    throw new ApiError(`API ${res.status} /resources/upload`, res.status, body)
  }
  return (await res.json()) as {
    id: string
    name: string
    kind: 'image' | 'svg' | 'model' | 'other'
    path: string
    mimeType?: string
    size: number
  }
}

export type AppLogLevel = 'info' | 'success' | 'warn' | 'error'

export interface AppLogItem {
  id: string
  time: number
  level: AppLogLevel
  source: string
  message: string
}

export interface AppLogListResult {
  items: AppLogItem[]
  total: number
  filePath: string
  sources: string[]
}

export async function apiListLogs(opts?: {
  from?: number
  to?: number
  level?: string
  source?: string
  limit?: number
  offset?: number
}): Promise<AppLogListResult> {
  const q = new URLSearchParams()
  if (opts?.from != null) q.set('from', String(opts.from))
  if (opts?.to != null) q.set('to', String(opts.to))
  if (opts?.level) q.set('level', opts.level)
  if (opts?.source) q.set('source', opts.source)
  if (opts?.limit != null) q.set('limit', String(opts.limit))
  if (opts?.offset != null) q.set('offset', String(opts.offset))
  const qs = q.toString()
  return request(`/logs${qs ? `?${qs}` : ''}`)
}

export async function apiPostLog(entry: {
  id?: string
  time?: number
  level: AppLogLevel
  source?: string
  message: string
}): Promise<{ ok: boolean; item: AppLogItem }> {
  return request('/logs', { method: 'POST', body: JSON.stringify(entry) })
}
