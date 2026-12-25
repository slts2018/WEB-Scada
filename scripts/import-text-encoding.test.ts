/**
 * 变量表导入编码识别回归：GBK/GB18030 与 UTF-8（含 BOM）。
 * 运行：node --experimental-strip-types --test scripts/import-text-encoding.test.ts
 * 可选：在设置环境变量 GBK_SAMPLE 指向 GBK 样本 CSV，校验该样本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { decodeImportBytes } from '../apps/web/src/shared/device/decodeImportText.ts'
import { isMcd4000VarTableText, parseMcd4000VarTable } from '../apps/web/src/shared/device/mcd4000VarTable.ts'

const ascii = (s: string) => Array.from(new TextEncoder().encode(s))

// GBK：「管汇压力 底弯」「西伯乐斯模拟」
const GBK_NAME = [0xb9, 0xdc, 0xbb, 0xe3, 0xd1, 0xb9, 0xc1, 0xa6, 0x20, 0xb5, 0xd7, 0xcd, 0xe4]
const GBK_GROUP = [0xce, 0xf7, 0xb2, 0xae, 0xc0, 0xd6, 0xcb, 0xb9, 0xc4, 0xa3, 0xc4, 0xe2]
const GBK_ROW = [...ascii('sim.x,'), ...GBK_NAME, 0x2c, ...GBK_GROUP]

test('GBK 字节按 GB18030 解码，中文不乱码', () => {
  const r = decodeImportBytes(new Uint8Array(GBK_ROW))
  assert.equal(r.encoding, 'gb18030')
  assert.equal(r.text, 'sim.x,管汇压力 底弯,西伯乐斯模拟')
  assert.equal(r.text.includes('\uFFFD'), false)
})

test('旧行为（按 UTF-8 解码）会把同一段 GBK 变成 U+FFFD', () => {
  const old = new TextDecoder('utf-8').decode(new Uint8Array(GBK_ROW))
  assert.equal(old.includes('\uFFFD'), true)
})

test('UTF-8 无 BOM 保持 UTF-8', () => {
  const text = 'sim.x,管汇压力 底弯,西伯乐斯模拟,储冷罐01液位'
  const r = decodeImportBytes(new TextEncoder().encode(text))
  assert.equal(r.encoding, 'utf-8')
  assert.equal(r.text, text)
})

test('UTF-8 带 BOM（程序导出格式）：去掉 BOM 且中文正确', () => {
  const body = new TextEncoder().encode('"tagId","name","group"\n"a","储冷罐01液位","西伯乐斯模拟"')
  const r = decodeImportBytes(new Uint8Array([0xef, 0xbb, 0xbf, ...body]))
  assert.equal(r.encoding, 'utf-8')
  assert.equal(r.text.charCodeAt(0), 0x22)
  assert.equal(r.text.includes('储冷罐01液位'), true)
  assert.equal(r.text.includes('西伯乐斯模拟'), true)
})

test('纯 ASCII 与空文件按 UTF-8', () => {
  assert.deepEqual(decodeImportBytes(new TextEncoder().encode('tagId,name\n')), {
    text: 'tagId,name\n',
    encoding: 'utf-8',
  })
  assert.deepEqual(decodeImportBytes(new Uint8Array()), { text: '', encoding: 'utf-8' })
})

test('GBK 的 MCD4000 表仍能识别并解析中文变量名', () => {
  const bytes = new Uint8Array([
    ...ascii('[devices]\r\n1,a\r\n\r\n[variables]\r\n1,'),
    0xb1, 0xf0, 0xc3, 0xfb, // 别名
    0x2c,
    ...GBK_NAME.slice(0, 8), // 管汇压力
    ...ascii(',FLOAT32,DB2.4\r\n'),
  ])
  const r = decodeImportBytes(bytes)
  assert.equal(r.encoding, 'gb18030')
  assert.equal(isMcd4000VarTableText(r.text), true)
  const parsed = parseMcd4000VarTable(r.text)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.variables.length, 1)
    assert.equal(parsed.variables[0].name, '管汇压力')
    assert.equal(parsed.variables[0].address, '1|管汇压力')
    assert.equal(parsed.variables[0].dataType, 'float')
  }
})

test('UTF-8 的 MCD4000 表（含 BOM）识别不变', () => {
  const text = '[devices]\n1,a\n\n[variables]\n1,别名,管汇压力,INT16,DB2.4\n'
  for (const bytes of [
    new TextEncoder().encode(text),
    new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]),
  ]) {
    const r = decodeImportBytes(bytes)
    assert.equal(r.encoding, 'utf-8')
    assert.equal(isMcd4000VarTableText(r.text), true)
    const parsed = parseMcd4000VarTable(r.text)
    assert.equal(parsed.ok, true)
    if (parsed.ok) {
      assert.equal(parsed.variables[0].name, '管汇压力')
      assert.equal(parsed.variables[0].dataType, 'short')
    }
  }
})

test('UTF-8 JSON 导入内容不变', () => {
  const json = '{"tags":[{"tagId":"a","name":"储冷罐01液位","group":"西伯乐斯模拟"}]}'
  for (const bytes of [
    new TextEncoder().encode(json),
    new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(json)]),
  ]) {
    const r = decodeImportBytes(bytes)
    assert.equal(r.encoding, 'utf-8')
    assert.equal(JSON.parse(r.text).tags[0].name, '储冷罐01液位')
  }
})

const samplePath = process.env.GBK_SAMPLE
if (samplePath && fs.existsSync(samplePath)) {
  test('用户 GBK 样本：名称、分组解码正确', () => {
    const bytes = new Uint8Array(fs.readFileSync(samplePath))
    assert.equal(new TextDecoder('utf-8').decode(bytes).includes('\uFFFD'), true)
    const r = decodeImportBytes(bytes)
    assert.equal(r.encoding, 'gb18030')
    for (const s of ['管汇压力 底弯', '西伯乐斯模拟', '储冷罐01液位', '储冷罐主管流量', '管汇压力 后右']) {
      assert.equal(r.text.includes(s), true, s)
    }
    assert.equal(r.text.includes('\uFFFD'), false)
    assert.equal(r.text.split(/\r?\n/).filter(Boolean).length, 19)
  })
}
