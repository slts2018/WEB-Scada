/**
 * 变量表导入失败原因回归：保存接口错误、网络错误、前端缺项判定都要给出中文原因。
 * 运行：node --experimental-strip-types --test scripts/import-failure-reason.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  describeImportSaveError,
  missingDeviceFieldsReason,
  missingTagFieldsReason,
} from '../apps/web/src/shared/device/importFailureReason.ts'

class ApiError extends Error {
  status: number
  body?: unknown
  constructor(message: string, status: number, body?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

test('设备不存在：中文原因并带设备编号', () => {
  const e = new ApiError('API 400 /tags', 400, { error: 'device_not_found', detail: null, message: null, deviceId: 'dev_mvym7wd9_qa22u' })
  assert.equal(describeImportSaveError(e), '设备不存在（设备编号 dev_mvym7wd9_qa22u）（HTTP 400）')
})

test('设备不存在：响应没带设备编号时用该条变量的设备编号', () => {
  const e = new ApiError('API 400 /tags', 400, { error: 'device_not_found' })
  assert.match(describeImportSaveError(e, { deviceId: 'dev_x' }), /设备不存在（设备编号 dev_x）/)
})

const cases: Array<[string, number, string]> = [
  ['device_id_required', 400, '未填写设备编号'],
  ['invalid_tag_id', 400, '变量编号格式不正确'],
  ['invalid_tag_body', 400, '变量数据不完整'],
  ['tag_exists', 409, '变量编号已存在'],
  ['tag_not_found', 404, '要更新的变量不存在'],
  ['invalid_device_id', 400, '设备编号格式不正确'],
  ['invalid_device_body', 400, '设备数据不完整'],
  ['device_exists', 409, '设备编号已存在'],
  ['mysql_unavailable', 503, '数据库不可用'],
  ['unauthorized', 401, '没有权限保存'],
]
for (const [code, status, text] of cases) {
  test('错误码 ' + code + ' 显示中文', () => {
    const r = describeImportSaveError(new ApiError('x', status, { error: code }))
    assert.ok(r.includes(text), r)
    assert.ok(r.includes('HTTP ' + status), r)
  })
}

test('未知错误码不吞掉，显示错误码和 HTTP 状态', () => {
  const r = describeImportSaveError(new ApiError('x', 400, { error: 'weird_code', detail: 'boom' }))
  assert.ok(r.includes('weird_code'), r)
  assert.ok(r.includes('boom'), r)
  assert.ok(r.includes('HTTP 400'), r)
})

test('没有响应体时按 HTTP 状态说明', () => {
  assert.match(describeImportSaveError(new ApiError('x', 500)), /服务器内部错误（HTTP 500）/)
  assert.match(describeImportSaveError(new ApiError('x', 403)), /没有权限/)
})

test('数据库不可用带后端详情', () => {
  const r = describeImportSaveError(new ApiError('x', 503, { error: 'mysql_unavailable', detail: 'conn refused' }))
  assert.ok(r.includes('数据库不可用') && r.includes('conn refused'), r)
})

test('网络错误', () => {
  const r = describeImportSaveError(new TypeError('Failed to fetch'))
  assert.match(r, /无法连接服务器/)
})

test('其他异常显示原始信息', () => {
  assert.equal(describeImportSaveError(new Error('bad json')), '保存失败：bad json')
})

test('前端缺项判定', () => {
  assert.equal(missingTagFieldsReason({ tagId: 'a', name: 'b', dataType: 'float', deviceId: 'd' }), null)
  assert.equal(missingTagFieldsReason({ tagId: 'a', name: '', dataType: 'float', deviceId: '' }), '缺少名称（name）、设备编号（deviceId），未保存')
  assert.equal(missingDeviceFieldsReason({ deviceId: 'd', name: 'n' }), null)
  assert.equal(missingDeviceFieldsReason({ deviceId: '', name: 'n' }), '缺少设备编号（deviceId），未保存')
})
