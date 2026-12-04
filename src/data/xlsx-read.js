// 極簡 .xlsx 讀取：只取「第一張工作表」的儲存格值，回傳二維陣列。純前端、零相依。
// 用途：名冊頁匯入秘書用 Excel 填的使用書簽約日期（2026-12-04），不想為這個裝整包試算表套件。
// 只做到夠用：字串（共用字串表／行內字串）、數字照原樣回字串；日期儲存格是序號（例 46360），
//   由呼叫端轉（見 sign-import.js parseSignDate）。公式取快取值。不支援 .xls（舊格式）、加密檔。
// xlsx 是 zip：讀尾端的中央目錄找到各檔，內容用瀏覽器內建 DecompressionStream 解開。

const u16 = (v, o) => v.getUint16(o, true)
const u32 = (v, o) => v.getUint32(o, true)

async function inflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

// zip → Map<檔名, () => Promise<string>>
function zipEntries(buf) {
  const bytes = new Uint8Array(buf)
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocd = -1
  for (let i = bytes.length - 22; i >= 0 && i >= bytes.length - 22 - 65535; i--) {
    if (u32(v, i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是 .xlsx 檔（找不到壓縮檔目錄）')
  const count = u16(v, eocd + 10)
  let p = u32(v, eocd + 16)
  const out = new Map()
  const dec = new TextDecoder('utf-8')
  for (let n = 0; n < count; n++) {
    if (u32(v, p) !== 0x02014b50) break
    const method = u16(v, p + 10)
    const compSize = u32(v, p + 20)
    const nameLen = u16(v, p + 28)
    const extraLen = u16(v, p + 30)
    const commentLen = u16(v, p + 32)
    const local = u32(v, p + 42)
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen))
    out.set(name, async () => {
      const start = local + 30 + u16(v, local + 26) + u16(v, local + 28)
      const data = bytes.subarray(start, start + compSize)
      if (method === 0) return dec.decode(data)
      if (method === 8) return dec.decode(await inflateRaw(data))
      throw new Error(`不支援的壓縮方式 ${method}`)
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

const unescapeXml = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')

// <si> 或 <is> 內的文字：串起所有 <t>（多段格式文字），略過注音／假名標註 <rPh>。
const textOf = (xml) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join('')

// 'AB12' → 欄索引 27（0 起算）
function colIndex(ref) {
  let n = 0
  for (const ch of ref.match(/^[A-Z]+/)?.[0] || '') n = n * 26 + (ch.charCodeAt(0) - 64)
  return n - 1
}

// 第一張工作表的檔名：照 workbook.xml 的順序（分頁被拖過時 sheet1.xml 不一定是第一張）。
async function firstSheetPath(files) {
  try {
    const wb = await files.get('xl/workbook.xml')()
    const rid = wb.match(/<sheet\b[^>]*\br:id="([^"]+)"/)?.[1]
    const rels = await files.get('xl/_rels/workbook.xml.rels')()
    const rel = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((r) => r.includes(`Id="${rid}"`))
    const target = rel?.match(/Target="([^"]+)"/)?.[1]
    if (target) {
      const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target
      if (files.has(path)) return path
    }
  } catch {
    /* 落到下面的預設 */
  }
  return [...files.keys()].filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k)).sort()[0]
}

export async function readXlsxRows(arrayBuffer) {
  const files = zipEntries(arrayBuffer)
  const sheetPath = await firstSheetPath(files)
  if (!sheetPath) throw new Error('不是 .xlsx 檔（找不到工作表）')
  const shared = files.has('xl/sharedStrings.xml')
    ? [...(await files.get('xl/sharedStrings.xml')()).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textOf(m[1]))
    : []
  const sheet = await files.get(sheetPath)()
  const rows = []
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = []
    let next = 0
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]
      const inner = cm[2] || ''
      const ref = attrs.match(/\br="([A-Z]+\d+)"/)?.[1]
      const idx = ref ? colIndex(ref) : next
      next = idx + 1
      const type = attrs.match(/\bt="([^"]+)"/)?.[1]
      const raw = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1]
      let val = ''
      if (type === 's') val = shared[+raw] ?? ''
      else if (type === 'inlineStr') val = textOf(inner)
      else if (raw != null) val = unescapeXml(raw)
      row[idx] = val.trim()
    }
    rows.push(Array.from(row, (x) => x ?? ''))
  }
  return rows
}
