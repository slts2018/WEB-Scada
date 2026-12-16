/**
 * MCD4000 导出变量表解析（[devices] / [variables]）。
 * 不建设备；变量挂到用户已选的数据中台设备上。
 * 地址落盘为 sensor|field（设备序号|变量名），与 Mcd4000Channel.TagAddr / formatTagAddress('mcd4000') 一致。
 *
 * 故意不依赖 @web-scada/core，便于 node --test 直接跑；类型名与 TAG_DATA_TYPES 对齐。
 */

/** 与 packages/core TAG_DATA_TYPES 对齐 */
export const MCD4000_TAG_DATA_TYPES = [
  'bool',
  'byte',
  'char',
  'short',
  'word',
  'int',
  'long',
  'dword',
  'float',
  'double',
  'llong',
  'qword',
  'string',
] as const

export type Mcd4000TagDataType = (typeof MCD4000_TAG_DATA_TYPES)[number]

export type Mcd4000VarRow = {
  /** 源表「设备序号」，写入 address 的 Sensors 侧 */
  deviceSeq: string
  /** Web_SCADA 变量名 = 源表「变量名」 */
  name: string
  dataType: Mcd4000TagDataType
  /** sensor|field */
  address: string
  /** 源表原始数据类型字符串 */
  sourceType: string
  /** 源文件行号（1-based，含空行） */
  line: number
}

export type Mcd4000SkippedRow = {
  line: number
  reason: string
  raw: string
}

export type Mcd4000ParseOk = {
  ok: true
  variables: Mcd4000VarRow[]
  skipped: Mcd4000SkippedRow[]
}

export type Mcd4000ParseErr = {
  ok: false
  error: string
}

export type Mcd4000ParseResult = Mcd4000ParseOk | Mcd4000ParseErr

/** 去掉 BOM 后，是否以 [devices] 段开头（即 MCD4000 导出表） */
export function isMcd4000VarTableText(text: string): boolean {
  const t = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/^\s+/, '')
  return /^\[devices\]/i.test(t)
}

/**
 * MCD4000 / 西门子常见类型 → Web_SCADA 类型。
 * 无法识别时返回 ok:false；不得静默当 float。
 */
export function mapMcd4000DataType(
  raw: string,
): { ok: true; dataType: Mcd4000TagDataType } | { ok: false; reason: string } {
  const s = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
  if (!s) return { ok: false, reason: '数据类型为空' }

  const table: Record<string, Mcd4000TagDataType> = {
    BOOL: 'bool',
    BOOLEAN: 'bool',
    BOOL8: 'bool',
    BIT: 'bool',
    BYTE: 'byte',
    UINT8: 'byte',
    USINT: 'byte',
    UNSIGNED8: 'byte',
    CHAR: 'char',
    INT8: 'char',
    SINT: 'char',
    INT16: 'short',
    SHORT: 'short',
    INT: 'short',
    INTEGER: 'short',
    DINT16: 'short',
    UINT16: 'word',
    WORD: 'word',
    USHORT: 'word',
    UNSIGNED16: 'word',
    UINT: 'word',
    INT32: 'long',
    LONG: 'long',
    DINT: 'long',
    INTEGER32: 'long',
    UINT32: 'dword',
    DWORD: 'dword',
    ULONG: 'dword',
    UDINT: 'dword',
    UNSIGNED32: 'dword',
    INT64: 'llong',
    LLONG: 'llong',
    LINT: 'llong',
    LONGLONG: 'llong',
    UINT64: 'qword',
    QWORD: 'qword',
    ULINT: 'qword',
    UNSIGNED64: 'qword',
    FLOAT: 'float',
    FLOAT32: 'float',
    REAL: 'float',
    SINGLE: 'float',
    DOUBLE: 'double',
    FLOAT64: 'double',
    LREAL: 'double',
    STRING: 'string',
    STR: 'string',
    WSTRING: 'string',
  }

  const mapped = table[s]
  if (mapped && (MCD4000_TAG_DATA_TYPES as readonly string[]).includes(mapped)) {
    return { ok: true, dataType: mapped }
  }
  const lower = String(raw ?? '').trim().toLowerCase()
  if ((MCD4000_TAG_DATA_TYPES as readonly string[]).includes(lower)) {
    return { ok: true, dataType: lower as Mcd4000TagDataType }
  }
  return { ok: false, reason: '无法识别的数据类型「' + String(raw ?? '').trim() + '」' }
}

function splitCsvLine(line: string): string[] {
  return line.split(',').map((c) => c.trim())
}

/**
 * 解析整表。只读 [variables]；[devices] 仅用于识别格式，不输出设备。
 * 变量列：设备序号,别名,变量名,数据类型,寄存器地址 —— 只用 设备序号、变量名、数据类型。
 */
export function parseMcd4000VarTable(text: string): Mcd4000ParseResult {
  if (!isMcd4000VarTableText(text)) {
    return { ok: false, error: '不是 MCD4000 变量表（须以 [devices] 开头）' }
  }

  const rawLines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
  let section: 'none' | 'devices' | 'variables' | 'other' = 'none'
  const variables: Mcd4000VarRow[] = []
  const skipped: Mcd4000SkippedRow[] = []
  let sawVariables = false

  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1
    const raw = rawLines[i] ?? ''
    const line = raw.trim()
    if (!line) continue

    const sec = line.match(/^\[([^\]]+)\]\s*$/)
    if (sec) {
      const name = sec[1].trim().toLowerCase()
      if (name === 'devices') section = 'devices'
      else if (name === 'variables') {
        section = 'variables'
        sawVariables = true
      } else section = 'other'
      continue
    }

    if (section !== 'variables') continue

    const cells = splitCsvLine(line)
    if (cells.length < 4) {
      skipped.push({
        line: lineNo,
        reason: '列数不足（至少需要 设备序号,别名,变量名,数据类型）',
        raw: line,
      })
      continue
    }
    const deviceSeq = cells[0] ?? ''
    const name = cells[2] ?? ''
    const typeRaw = cells[3] ?? ''
    if (!deviceSeq) {
      skipped.push({ line: lineNo, reason: '设备序号为空', raw: line })
      continue
    }
    if (!name) {
      skipped.push({ line: lineNo, reason: '变量名为空', raw: line })
      continue
    }
    const mapped = mapMcd4000DataType(typeRaw)
    if (!mapped.ok) {
      skipped.push({ line: lineNo, reason: mapped.reason, raw: line })
      continue
    }
    variables.push({
      deviceSeq,
      name,
      dataType: mapped.dataType,
      address: deviceSeq + '|' + name,
      sourceType: typeRaw.trim(),
      line: lineNo,
    })
  }

  if (!sawVariables) {
    return { ok: false, error: '未找到 [variables] 段' }
  }
  if (!variables.length && !skipped.length) {
    return { ok: false, error: '[variables] 段没有可导入的变量行' }
  }
  return { ok: true, variables, skipped }
}
