// 使用書簽約日期匯入（2026-12-04）：把秘書交回來的表（Excel／CSV）對到名冊的每一台車。純函式，供名冊頁與測試用。
//
// 來源檔通常是名冊頁「匯出 Excel」那份、在「已繳費」後面的「簽約日期」欄填上日期；也接受秘書自己做的表。
// 對法：
//   - 有車號欄 → 戶號＋車號對到那一台。自行車沒有車牌，用「車種＝自行車」＋「第幾輛」（或車號欄寫的「自行車 第 N 輛」）。
//   - 沒有車號欄、有「車位號」欄（秘書的承諾書清冊，2026-12-07）→ 戶號＋車位號對到那一台；兩個對不起來就列警告（抓打錯）。
//     表頭說明或欄名有「自行車」就只找自行車位、有「機車」就只找機車位（兩種車位號碼會重複）。
//   - 車號、車位號都沒有（或該列空白）→ 這一戶「有車位的車」全部標上（一戶簽一次的記法）。
//   - 戶號可以是「房型-樓層」（H3-6），也可以是門牌寫法：「297-06」或 Excel 自訂格式 000-00 存成的數字 29706（＝297 號 6 樓）。
//   - 簽約日期空白的列不動（不會清掉已標的日期）；要清除請在名冊頁手動改。
//   - 沒有車位的車不標（還沒配到位不會簽使用書，多半是填錯列）→ 列在警告。
import { normalizeHousehold, householdFromDoor } from './household.js'

const pad = (n) => String(n).padStart(2, '0')
const ymd = (y, m, d) => {
  const t = new Date(Date.UTC(y, m - 1, d))
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null
  return `${y}-${pad(m)}-${pad(d)}`
}

// 儲存格 → 'YYYY-MM-DD'；空白回 ''；看不懂回 null。
//   接受：2026/12/3、2026-12-03、2026.12.3、115/12/3（民國）、12/3、12月3日（沒寫年＝defaultYear）、
//         Excel 日期序號（46359）、後面帶時間的（2026/12/3 14:30）。
export function parseSignDate(raw, defaultYear = new Date().getFullYear()) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (/^\d{5}(\.\d+)?$/.test(s)) {
    // Excel 序號：1899-12-30 起算的天數
    const n = Math.floor(+s)
    if (n < 30000 || n > 80000) return null
    const t = new Date(Date.UTC(1899, 11, 30) + n * 86400000)
    return ymd(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate())
  }
  const head = s.replace(/[年月.]/g, '/').replace(/日/g, '').replace(/-/g, '/').split(/[\sT]/)[0]
  let m = head.match(/^(\d{2,4})\/(\d{1,2})\/(\d{1,2})$/)
  if (m) {
    let y = +m[1]
    if (y < 200) y += 1911 // 民國
    return ymd(y, +m[2], +m[3])
  }
  m = head.match(/^(\d{1,2})\/(\d{1,2})$/)
  if (m) return ymd(defaultYear, +m[1], +m[2])
  return null
}

// 戶號儲存格 → { id } 或 { error }。門牌寫法（純數字、或「門牌-樓層」）查對照表換成戶號。
export function signHousehold(cell) {
  const s = String(cell ?? '').trim()
  let m = s.match(/^(\d{1,4})(\d{2})$/) // 29706：Excel 自訂格式 000-00 的原始值
  if (!m) m = s.match(/^(\d{1,4})\s*[-－–之號]\s*(\d{1,2})\s*樓?$/) // 297-06、297號6樓
  if (m) return householdFromDoor(m[1], m[2])
  const id = normalizeHousehold(s)
  return id ? { id } : {}
}
// 一台車佔的車位號碼（數字）：機車 '150、151' → [150,151]；自行車 '17' 或 'B017' → [17]
const seatNums = (v) =>
  String(v?.車位編號 ?? '')
    .split('、')
    .map((x) => parseInt(x.replace(/^B/i, ''), 10))
    .filter((n) => Number.isFinite(n))

const plateKey = (s) => String(s ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '')
const isBike = (v) => v?.車種 === '自行車'

// table：二維陣列（readXlsxRows 或 parseCSV 的結果）。標題列＝第一個含「戶號」的列（前面可以有表頭說明）。
// households：名冊頁載入的整戶資料（vehicles 帶 車號／車種／第幾輛／車位編號／簽約日期）。
// 回傳 { error } 或
//   { items: [{車號, 簽約日期}]（要寫入的：新標＋改日期）, fresh, changed, same,
//     problems: [{ 列, 戶號, 原因 }], 列數（有填日期的列） }
export function matchSignRows(table, households, { defaultYear } = {}) {
  const rows = (table || []).map((r) => (r || []).map((c) => String(c ?? '').trim()))
  const hi = rows.findIndex((r) => r.some((c) => c.includes('戶號')))
  if (hi < 0) return { error: '找不到「戶號」欄。請用名冊頁匯出的檔案，在「簽約日期」欄填日期。' }
  const header = rows[hi]
  const col = (test) => header.findIndex((h) => test(h))
  const c戶 = col((h) => h.includes('戶號'))
  const c簽 = col((h) => /簽約日|簽署日|簽名日|簽約|簽署|使用書|承諾書/.test(h) && !h.includes('期限'))
  const c車號 = col((h) => h.includes('車號') || h.includes('車牌'))
  const c車種 = col((h) => h.includes('車種'))
  const c輛 = col((h) => h.includes('第幾輛') || h.includes('第幾台'))
  const c位 = col((h) => h.includes('車位') && !h.includes('期限') && !h.includes('類型'))
  // 這張表記的是哪種車：看標題列以上（含）的文字。只提到一種才限定，否則兩種都找。
  const headText = rows.slice(0, hi + 1).flat().join(' ')
  const kind = headText.includes('自行車') && !headText.includes('機車') ? 'bike' : headText.includes('機車') && !headText.includes('自行車') ? 'motor' : ''
  const kindOk = (v) => !kind || (kind === 'bike') === isBike(v)
  const kindName = kind === 'bike' ? '自行車' : kind === 'motor' ? '機車' : ''
  if (c簽 < 0) return { error: '找不到「簽約日期」欄（欄名要有「簽約」「簽署」「使用書」或「承諾書」）。' }

  const byHid = new Map(households.map((h) => [h.戶號, h]))
  const picked = new Map() // 車號 → { v, date }（同一台出現兩次，以後面那列為準）
  const problems = []
  let 列數 = 0
  rows.slice(hi + 1).forEach((r, i) => {
    const 列 = hi + 2 + i // Excel 的列號
    const cell = r[c簽] ?? ''
    if (!cell) return
    const hh = signHousehold(r[c戶])
    if (!hh.id && !hh.error) return
    列數++
    const hid = hh.id || r[c戶]
    const bad = (原因) => problems.push({ 列, 戶號: hid, 原因 })
    if (hh.error) return bad(hh.error)
    const date = parseSignDate(cell, defaultYear)
    if (date == null) return bad(`日期看不懂「${cell}」`)
    const h = byHid.get(hid)
    if (!h) return bad('名冊沒有這個戶號')
    const vs = h.vehicles || []
    const plateCell = c車號 >= 0 ? (r[c車號] ?? '') : ''
    let targets
    if (plateCell) {
      const bikeRow = (c車種 >= 0 && r[c車種] === '自行車') || plateCell.includes('自行車')
      if (bikeRow) {
        const n = +(plateCell.match(/第\s*(\d+)\s*[輛台]/)?.[1] || (c輛 >= 0 ? r[c輛] : '') || 0)
        targets = vs.filter((v) => isBike(v) && +v.第幾輛 === n)
        if (!targets.length) return bad(`這一戶沒有第 ${n || '?'} 輛自行車`)
      } else {
        targets = vs.filter((v) => !isBike(v) && plateKey(v.車號) === plateKey(plateCell))
        if (!targets.length) return bad(`這一戶沒有車號 ${plateCell}`)
      }
      if (!targets[0].車位編號) return bad(`${isBike(targets[0]) ? '這台自行車' : plateCell} 沒有車位，不標`)
    } else if (c位 >= 0 && r[c位]) {
      const n = parseInt(r[c位], 10)
      targets = vs.filter((v) => kindOk(v) && seatNums(v).includes(n))
      if (!targets.length) return bad(`這一戶沒有${kindName}車位 ${r[c位]}`)
      if (targets.length > 1) return bad(`這一戶有兩台車的車位都是 ${r[c位]}（機車、自行車各一），請到名冊頁手動標`)
    } else {
      targets = vs.filter((v) => v.車位編號 && kindOk(v))
      if (!targets.length) return bad(`這一戶沒有已配到車位的${kindName || '車'}`)
    }
    for (const v of targets) picked.set(v.車號, { v, date })
  })

  const items = []
  let fresh = 0
  let changed = 0
  let same = 0
  for (const { v, date } of picked.values()) {
    const cur = String(v.簽約日期 ?? '').slice(0, 10)
    if (cur === date) same++
    else {
      if (cur) changed++
      else fresh++
      items.push({ 車號: v.車號, 簽約日期: date })
    }
  }
  return { items, fresh, changed, same, problems, 列數 }
}
