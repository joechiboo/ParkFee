// 社區幫帳單 ↔ ParkFee 戶號的共用規則：出帳腳本（scripts/build-shequbang-import.mjs）、
// 繳費回查腳本（scripts/import-paid-from-shequbang.mjs）與維護頁「匯入社區幫繳費檔」共用同一份，
// 網頁與 CLI 的判斷不會分岔。純函式、不碰 node:fs，瀏覽器可直接 import。
// 規格見 docs/24；回查作業見 docs/37 §2。
import { parseCSVObjects } from './csv.js'

// 社區幫「帳單列表（頁面標題：管理費列表）→ 下載檔案」的住戶地址把門牌與樓層合併：'H3-297-6樓' → { 門牌:'#H3-297', 樓層:'6' }。
//   之後接 householdIdOf() 得戶號。對不上格式回 null（例如空白或未來改版）。
export function parseBillAddress(addr) {
  const m = String(addr ?? '')
    .trim()
    .match(/^#?([A-Z]+\d+-\d+)-(\d+)樓$/i)
  if (!m) return null
  return { 門牌: `#${m[1].toUpperCase()}`, 樓層: m[2] }
}

// 社區幫下載的 CSV 每格包成 ="值" 防 Excel 吃掉前導 0；解析前先剝掉。
export function stripExcelWrap(text) {
  return String(text).replace(/"=""/g, '"').replace(/"""/g, '"')
}

// 門牌＋樓層 → ParkFee 戶號。
//   #A1-375 + 樓層 2  →  房型 A1、2 樓  →  'A1-2'
//   #H3-297 + 樓層 6  →  房型 H3、6 樓  →  'H3-6'
//   #S6-40  + 樓層 1  →  店面 S6、1 樓  →  'S6-1'
// ⚠️ 2026-11-10 前這裡回的是「棟+樓-房型編號」（A2-1），與住戶實際填的戶號相反，
//    H3 房型 6 樓的住戶（填 H3-6）會被對到 #H6 的 3 樓。當天查現況名單發現並改正，
//    使用者確認「H3 是房型、6 是樓層，建商就這樣定」。
// 1 樓在社區幫整層歸 #S1–#S15 店面門牌；eTag 名冊則寫 E2-01F 這類，兩邊編法不同。
export function householdIdOf(門牌, 樓層) {
  const m = String(門牌 || '')
    .replace(/^#/, '')
    .match(/^([A-Z]+)(\d+)-(\d+)$/)
  if (!m) return null
  // ⚠️ 不能只用 Number.isFinite 擋：Number('') === 0 且為有限值，空白樓層會靜默變成「0 樓」，
  //    產出 A0-1 這種對不到任何戶的假戶號。樓層必須是 ≥ 1 的整數。
  const raw = String(樓層 ?? '').trim()
  if (!/^\d+$/.test(raw)) return null
  const 樓 = Number(raw)
  if (樓 < 1) return null
  return `${m[1]}${Number(m[2])}-${樓}`
}

// 兩輪帳單用不同收費類別：回查時才分得出這筆繳的是哪一輪，同戶第一輪繳了、第二輪沒繳也不會混。
//   2026-11-24 經理指定用字「2027年機車清潔費」（西元、無「位」字）；輪次是我們為了回查加的，使用者同日同意。
//   不給年度時回「機車清潔費第一輪」，回查用「包含」比對，跨年度不用改。
export function roundCategory(round, 西元年度 = '') {
  return `${西元年度 ? `${西元年度}年` : ''}機車清潔費第${round === 2 || round === '2' ? '二' : '一'}輪`
}

// 繳費狀態：未繳＝「未繳費」；已繳＝繳費方式。
//   2026-12-02 截下拉選項只有六個：現金、溢繳沖銷、信用卡、虛擬帳戶、超商繳款、未繳費（沒有「逾期」）。
export const UNPAID = '未繳費'

// 匯出列 → { 已繳戶號:[], 未繳戶號:[], 部分繳:[], 略過:[{列, 原因}], 帳單數 }。
//   - 只看收費類別**包含**該輪類別的帳單：一戶跨月合繳時社區幫可能把多個類別用逗號串在同一列。
//   - 繳費狀態 ≠「未繳費」且非空 ＝ 已繳。
//   - 同戶同輪多張（多登記一台後補開）只要有一張未繳就不算繳清 → 列「部分繳」留給人判斷。
export function paidHouseholdsFrom(rows, { category = roundCategory(1) } = {}) {
  const paid = new Set()
  const unpaid = new Set()
  const skipped = []
  let 帳單數 = 0
  rows.forEach((r, i) => {
    const 類別 = String(r.收費類別 ?? '')
    if (!類別.includes(category)) return // 其他帳單（管理費、汽車清潔費、另一輪）不看，也不算略過
    帳單數++
    const addr = parseBillAddress(r.住戶地址)
    const id = addr ? householdIdOf(addr.門牌, addr.樓層) : null
    if (!id) {
      skipped.push({ 列: i + 2, 原因: `住戶地址對不到戶號：${r.住戶地址 ?? ''}`, 帳單編號: r.帳單編號 ?? '' })
      return
    }
    const 狀態 = String(r.繳費狀態 ?? '').trim()
    if (狀態 && 狀態 !== UNPAID) paid.add(id)
    else unpaid.add(id)
  })
  const partial = [...paid].filter((id) => unpaid.has(id))
  for (const id of partial) paid.delete(id)
  return { 已繳戶號: [...paid].sort(), 未繳戶號: [...unpaid].sort(), 部分繳: partial.sort(), 略過: skipped, 帳單數 }
}

// 已解碼的匯出檔文字 → 列物件。Big5 解碼由呼叫端做（Node 讀 Buffer、瀏覽器讀 ArrayBuffer，都用 TextDecoder('big5')）。
export function parseExportText(text) {
  return parseCSVObjects(stripExcelWrap(text))
}
