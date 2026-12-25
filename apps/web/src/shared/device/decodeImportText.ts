/**
 * 变量表导入文件的文本解码。
 *
 * file.text() 固定按 UTF-8 解码，Excel 在中文 Windows 上另存的 CSV 多为 GBK/GB18030，
 * 中文会被替换成 U+FFFD 并写进变量表。这里按字节判断编码：
 * - 带 UTF-8 BOM（EF BB BF）：按 UTF-8；
 * - 带 UTF-16 BOM（FF FE / FE FF）：按 UTF-16（Excel「Unicode 文本」）；
 * - 其余先按严格 UTF-8（fatal）解码，成功即 UTF-8（程序导出的 CSV/JSON 都是 UTF-8）；
 * - 严格 UTF-8 失败时按 GB18030（兼容 GBK/GB2312）解码。
 *
 * 不依赖其他模块，便于 node --test 直接运行。
 */

export type ImportTextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'gb18030'

export type DecodedImportText = {
  text: string
  encoding: ImportTextEncoding
}

function decodeWith(label: string, bytes: Uint8Array, fatal: boolean): string | null {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes)
  } catch {
    return null
  }
}

/** 按字节识别 UTF-8（含 BOM）/ UTF-16 / GBK、GB18030 并解码为文本。 */
export function decodeImportBytes(input: ArrayBuffer | Uint8Array): DecodedImportText {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)

  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const text = decodeWith('utf-16le', bytes.subarray(2), false)
    if (text !== null) return { text, encoding: 'utf-16le' }
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const text = decodeWith('utf-16be', bytes.subarray(2), false)
    if (text !== null) return { text, encoding: 'utf-16be' }
  }

  const utf8 = decodeWith('utf-8', bytes, true)
  if (utf8 !== null) return { text: utf8, encoding: 'utf-8' }

  const gb = decodeWith('gb18030', bytes, false)
  if (gb !== null) return { text: gb, encoding: 'gb18030' }

  // 极少数环境不支持 gb18030 标签时退回原有行为
  return { text: new TextDecoder('utf-8').decode(bytes), encoding: 'utf-8' }
}

/** 读取导入文件文本，自动识别 UTF-8 与 GBK/GB18030。 */
export async function readImportFileText(file: Blob): Promise<string> {
  const buf = await file.arrayBuffer()
  return decodeImportBytes(buf).text
}
