/**
 * MCD4000 变量表导入解析回归。
 * 运行：node --experimental-strip-types --test scripts/mcd4000-var-table.test.ts
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  isMcd4000VarTableText,
  mapMcd4000DataType,
  parseMcd4000VarTable,
} from '../apps/web/src/shared/device/mcd4000VarTable.ts'

const SAMPLE = `[devices]
s7,1,1,network,siemens_s7,lsb,192.168.1.53,S71200,0,1,100

[variables]
1,213,123,FLOAT32,DB2.4
1,3455423,2353,FLOAT32,DB2.8
1,123465,1234565767,INT16,DB2.12
1,56435,34567,UINT16,DB2.0
`

test('识别 MCD4000 表，不以普通 CSV/JSON 为假阳性', () => {
  assert.equal(isMcd4000VarTableText(SAMPLE), true)
  assert.equal(isMcd4000VarTableText('\uFEFF[devices]\n'), true)
  assert.equal(isMcd4000VarTableText('tagId,name,deviceId\nx,y,z'), false)
  assert.equal(isMcd4000VarTableText('{"tags":[]}'), false)
})

test('类型映射：FLOAT32/INT16/UINT16 及未知拒绝', () => {
  assert.deepEqual(mapMcd4000DataType('FLOAT32'), { ok: true, dataType: 'float' })
  assert.deepEqual(mapMcd4000DataType('INT16'), { ok: true, dataType: 'short' })
  assert.deepEqual(mapMcd4000DataType('UINT16'), { ok: true, dataType: 'word' })
  assert.deepEqual(mapMcd4000DataType('REAL'), { ok: true, dataType: 'float' })
  assert.deepEqual(mapMcd4000DataType('DINT'), { ok: true, dataType: 'long' })
  const bad = mapMcd4000DataType('WEIRD42')
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.match(bad.reason, /WEIRD42/)
})

test('样例四变量：name/address/dataType，不导入别名与寄存器', () => {
  const r = parseMcd4000VarTable(SAMPLE)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.skipped.length, 0)
  assert.equal(r.variables.length, 4)
  assert.deepEqual(
    r.variables.map((v) => ({ name: v.name, address: v.address, dataType: v.dataType, deviceSeq: v.deviceSeq })),
    [
      { name: '123', address: '1|123', dataType: 'float', deviceSeq: '1' },
      { name: '2353', address: '1|2353', dataType: 'float', deviceSeq: '1' },
      { name: '1234565767', address: '1|1234565767', dataType: 'short', deviceSeq: '1' },
      { name: '34567', address: '1|34567', dataType: 'word', deviceSeq: '1' },
    ],
  )
})

test('未知类型行跳过并记入 skipped，不静默 float', () => {
  const text = `[devices]
x

[variables]
1,a,good,FLOAT32,DB0
1,b,bad,NOTATYPE,DB1
`
  const r = parseMcd4000VarTable(text)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.variables.length, 1)
  assert.equal(r.variables[0].name, 'good')
  assert.equal(r.skipped.length, 1)
  assert.match(r.skipped[0].reason, /NOTATYPE/)
})

test('缺少 variables 段报错', () => {
  const r = parseMcd4000VarTable('[devices]\nok\n')
  assert.equal(r.ok, false)
})
