/**
 * 工程包导出/导入用的名称处理。
 * safeName 规则与 Java ProjectPackageService.safeName 保持一致。
 */

const IMPORT_SUFFIX_RE = /(?:[\s_]*[(\uFF08]\s*导入\s*[)\uFF09][\s_]*)+$/u

/** 去掉末尾重复的「(导入) / （导入）」及其前的空格、下划线，不误伤名称中间的「导入」。 */
export function stripRepeatedImportSuffix(name: string): string {
  const raw = (name || '').trim()
  if (!raw) return ''
  const next = raw.replace(IMPORT_SUFFIX_RE, '').trim()
  return next
}

export function safeFileStem(name: string, max = 80): string {
  const s = (name || '').replace(/[^\w.\-()\u4e00-\u9fff]+/g, '_')
  return s.length > max ? s.slice(0, max) : s
}

/** 生成下载文件名：safeStem + .webscada.zip */
export function suggestPackageFileName(projectName: string): string {
  let stem = (projectName || '').trim()
  if (stem.toLowerCase().endsWith('.webscada.zip')) {
    stem = stem.slice(0, -'.webscada.zip'.length)
  } else if (stem.toLowerCase().endsWith('.zip')) {
    stem = stem.slice(0, -4)
  }
  const safe = safeFileStem(stem).replace(/^_+|_+$/g, '')
  return `${safe || 'project'}.webscada.zip`
}

/** 从工程包文件名猜测工程名（去扩展名、去重复导入后缀） */
export function projectNameFromPackageFileName(fileName: string): string {
  const base = (fileName || '').replace(/\\/g, '/').split('/').pop() || ''
  let stem = base
  if (stem.toLowerCase().endsWith('.webscada.zip')) {
    stem = stem.slice(0, -'.webscada.zip'.length)
  } else if (stem.toLowerCase().endsWith('.zip')) {
    stem = stem.slice(0, -4)
  }
  return stripRepeatedImportSuffix(stem) || '导入工程'
}

export function defaultExportProjectName(currentName: string): string {
  return stripRepeatedImportSuffix(currentName) || '工程'
}

function readU16(buf: Uint8Array, offset: number) {
  return buf[offset]! | (buf[offset + 1]! << 8)
}

function readU32(buf: Uint8Array, offset: number) {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  )
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('no_decompression_stream')
  }
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  const buf = await new Response(stream).arrayBuffer()
  return new Uint8Array(buf)
}

/** 从工程包中读取 project.json 的 meta.name，失败则返回 undefined。 */
export async function peekProjectPackageName(file: Blob): Promise<string | undefined> {
  try {
    const buf = new Uint8Array(await file.arrayBuffer())
    if (buf.length < 22) return undefined
    let eocd = -1
    const min = Math.max(0, buf.length - 22 - 65535)
    for (let i = buf.length - 22; i >= min; i--) {
      if (readU32(buf, i) === 0x06054b50) {
        eocd = i
        break
      }
    }
    if (eocd < 0) return undefined
    const cdOffset = readU32(buf, eocd + 16)
    const cdSize = readU32(buf, eocd + 12)
    const cdEnd = Math.min(buf.length, cdOffset + cdSize)
    let p = cdOffset
    while (p + 46 <= cdEnd) {
      if (readU32(buf, p) !== 0x02014b50) break
      const method = readU16(buf, p + 10)
      const compSize = readU32(buf, p + 20)
      const nameLen = readU16(buf, p + 28)
      const extraLen = readU16(buf, p + 30)
      const commentLen = readU16(buf, p + 32)
      const localOff = readU32(buf, p + 42)
      const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/')
      p += 46 + nameLen + extraLen + commentLen
      if (name !== 'project.json' && !name.endsWith('/project.json')) continue
      if (localOff + 30 > buf.length) return undefined
      if (readU32(buf, localOff) !== 0x04034b50) return undefined
      const localNameLen = readU16(buf, localOff + 26)
      const localExtraLen = readU16(buf, localOff + 28)
      const dataStart = localOff + 30 + localNameLen + localExtraLen
      const data = buf.subarray(dataStart, dataStart + compSize)
      let jsonBytes: Uint8Array
      if (method === 0) jsonBytes = data
      else if (method === 8) jsonBytes = await inflateRaw(data)
      else return undefined
      const parsed = JSON.parse(new TextDecoder().decode(jsonBytes)) as {
        meta?: { name?: unknown }
      }
      const n = parsed?.meta?.name
      return typeof n === 'string' && n.trim() ? n.trim() : undefined
    }
  } catch {
    return undefined
  }
  return undefined
}
