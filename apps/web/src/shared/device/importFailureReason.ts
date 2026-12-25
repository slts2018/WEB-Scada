/**
 * 变量表导入失败原因：把保存接口返回的错误码、HTTP 状态、网络错误和前端判定的缺项
 * 转成客户能看懂的中文，并标明是哪一条变量或设备。
 */

export type ImportFailure = {
  /** 对象类型：变量 / 设备 / 行 */
  kind: '变量' | '设备' | '行'
  /** 变量编号、设备编号，或「第 N 行」 */
  id: string
  /** 名称，可为空 */
  name: string
  /** 中文失败原因 */
  reason: string
}

type ErrorBody = {
  error?: unknown
  detail?: unknown
  message?: unknown
  deviceId?: unknown
}

const CODE_TEXT: Record<string, string> = {
  device_not_found: '设备不存在',
  device_id_required: '未填写设备编号',
  invalid_tag_id: '变量编号格式不正确，只能包含字母、数字、点（.）、下划线（_）和短横线（-）',
  invalid_tag_body: '变量数据不完整，缺少变量编号、名称或数据类型',
  tag_exists: '变量编号已存在',
  tag_not_found: '要更新的变量不存在',
  invalid_device_id: '设备编号格式不正确，只能包含字母、数字、点（.）、下划线（_）和短横线（-）',
  invalid_device_body: '设备数据不完整，缺少设备编号、名称或协议',
  device_exists: '设备编号已存在',
  mysql_unavailable: '数据库不可用，保存失败',
  unauthorized: '没有权限保存，服务器拒绝了请求（未授权）',
  forbidden: '没有权限保存，服务器拒绝了请求',
}

function statusText(status: number): string {
  if (status === 400) return '服务器认为提交的数据不正确'
  if (status === 401 || status === 403) return '没有权限保存，服务器拒绝了请求'
  if (status === 404) return '服务器上找不到要保存的记录或接口'
  if (status === 409) return '与服务器上已有的记录冲突'
  if (status === 413) return '提交的数据过大'
  if (status === 502 || status === 503 || status === 504) return '服务器暂时不可用'
  if (status >= 500) return '服务器内部错误'
  return '服务器拒绝了保存请求'
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function isApiError(err: unknown): err is Error & { status: number; body?: unknown } {
  return (
    err instanceof Error &&
    err.name === 'ApiError' &&
    typeof (err as { status?: unknown }).status === 'number'
  )
}

/** 保存（新建或更新）失败时，根据异常给出中文原因。deviceId 为该条记录所属设备，用于补充说明。 */
export function describeImportSaveError(err: unknown, ctx: { deviceId?: string } = {}): string {
  if (isApiError(err)) {
    const body = (err.body && typeof err.body === 'object' ? err.body : {}) as ErrorBody
    const code = str(body.error)
    const detail = str(body.detail) || str(body.message)
    let text: string
    if (code && CODE_TEXT[code]) {
      text = CODE_TEXT[code]
    } else if (code) {
      text = statusText(err.status) + '（错误码 ' + code + '）'
    } else if (typeof err.body === 'string' && err.body.trim()) {
      text = statusText(err.status) + '：' + err.body.trim().slice(0, 200)
    } else {
      text = statusText(err.status)
    }
    if (code === 'device_not_found' || code === 'device_id_required') {
      const dev = str(body.deviceId) || str(ctx.deviceId)
      if (dev && code === 'device_not_found') text += '（设备编号 ' + dev + '）'
    }
    if (detail && !text.includes(detail)) text += '：' + detail
    return text + '（HTTP ' + err.status + '）'
  }

  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const name = err instanceof Error ? err.name : ''
  if (
    name === 'TypeError' ||
    /failed to fetch|networkerror|load failed|network request failed/i.test(message)
  ) {
    return '无法连接服务器，请确认后端服务已启动且网络正常' + (message ? '（' + message + '）' : '')
  }
  if (name === 'AbortError' || name === 'TimeoutError' || /timeout|timed out/i.test(message)) {
    return '请求服务器超时' + (message ? '（' + message + '）' : '')
  }
  if (message) return '保存失败：' + message
  return '保存失败：未知错误'
}

/** 前端判定：变量缺少必填项时返回原因，否则返回 null。 */
export function missingTagFieldsReason(t: {
  tagId?: unknown
  name?: unknown
  dataType?: unknown
  deviceId?: unknown
}): string | null {
  const miss: string[] = []
  if (!str(t.tagId)) miss.push('变量编号（tagId）')
  if (!str(t.name)) miss.push('名称（name）')
  if (!str(t.dataType)) miss.push('数据类型（dataType）')
  if (!str(t.deviceId)) miss.push('设备编号（deviceId）')
  if (!miss.length) return null
  return '缺少' + miss.join('、') + '，未保存'
}

/** 前端判定：设备缺少必填项时返回原因，否则返回 null。 */
export function missingDeviceFieldsReason(d: { deviceId?: unknown; name?: unknown }): string | null {
  const miss: string[] = []
  if (!str(d.deviceId)) miss.push('设备编号（deviceId）')
  if (!str(d.name)) miss.push('名称（name）')
  if (!miss.length) return null
  return '缺少' + miss.join('、') + '，未保存'
}

/** 变量在提示里的标识：名称（编号）；缺哪个就只显示另一个。 */
export function importItemLabel(f: ImportFailure): string {
  if (f.name && f.id && f.name !== f.id) return f.name + '（' + f.id + '）'
  return f.name || f.id || '（无编号）'
}
