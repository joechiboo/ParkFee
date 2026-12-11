// 登記名冊：正規化、驗證、去重（每戶限登記一次）、雙管道（線上＋紙本）合併。
// schema（HANDOFF §8 / docs 04）：
//   戶號, 車號, 車種(一般|重機|自行車), 第幾輛, 身障(Y|N), 志願小位(Y|N), 登記時間, 聯絡電話,
//   車位志願(戶層級，分隔的車位編號), 志願落選保底(Y|N), 來源(線上|紙本)
// 車位志願／志願落選保底為「戶層級」：CSV 可只填在第 1 輛列，buildRoster 會傳播到全戶各列。
//
// 設計重點：
//   - 一戶可有多列（第 1、2、3 輛），所以「去重」不是依戶號砍列，
//     而是偵測「同戶的多次送出」（線上 + 紙本各填一次、或重複送）→ 保留最新、列衝突供人工裁決。
//   - 偵測法（穩健、不依賴時間格式）：依檔案順序處理；同戶若再次出現「已看過的第幾輛」
//     即視為新的一次送出 → 旗標衝突，並以較新（檔案後面）那次取代。

import { normalizeTWPlate } from './plate.js'
import { normalizeHousehold, householdProblem } from './household.js'
import { KIND } from '../map/seat-id.js'

export const REGISTRATION_COLUMNS = [
  '戶號',
  '車號',
  '車種',
  '第幾輛',
  '身障',
  '志願小位',
  '登記時間',
  '聯絡電話',
  '車位志願',
  '志願落選保底',
  '社宅',
  '工作人員',
  '來源',
]

export const SOURCE = { ONLINE: '線上', PAPER: '紙本' }

// 戶號正規化/驗證的**單一事實來源**＝ household.js（與註冊 Edge Function normalize.ts 對齊）。
// 此處不再自訂規則，避免「註冊放行、匯入卻擋掉」的不一致（曾因此把 3 碼戶誤判無效）。

// 是/否/Y/N/true/1/勾 → 'Y' or 'N'
export function toYN(v) {
  if (v === true) return 'Y'
  const s = String(v ?? '').trim()
  return /^(y|yes|是|v|✓|true|1|有|需要)$/i.test(s) ? 'Y' : 'N'
}

// 車種文字 → 一般 | 重機 | 自行車
export function normalizeVehicleType(v) {
  const s = String(v ?? '')
  // 自行車要先判：它與機車是不同引擎（distribute-bikes.js 靠此欄篩列），
  // 落到「一般」就會被當機車丟進機車池。
  if (/自行|腳踏|單車|bike/i.test(s)) return KIND.BIKE
  // 注意：一般選項文字也含「250CC」，故不可用 250 判別；以「重 / ↑ / 紅 / 黃」為重機標記。
  return /重|↑|紅|黃/.test(s) ? '重機' : '一般'
}

// 車位志願：陣列或分隔字串（、，,；; 或空白）→ 去空白、去重、保序的車位編號陣列。
export function parseWishes(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(/[、,，;；\s]+/)
  const seen = new Set()
  const out = []
  for (const x of list) {
    const id = String(x).trim()
    if (id && !seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  return out
}

// 正規化單列原始登記資料 → 標準 entry。
export function normalizeRow(raw, fallbackSource = SOURCE.ONLINE) {
  const 第幾輛 = Number(raw.第幾輛) || 1
  const 車種 = normalizeVehicleType(raw.車種)
  const isBike = 車種 === KIND.BIKE
  return {
    戶號: normalizeHousehold(raw.戶號),
    // 自行車無車牌，車號是綁戶號的合成鍵（自行車-<戶號>-<序>）→ 不可跑車牌正規化，會被改壞。
    車號: isBike ? String(raw.車號 ?? '').trim() : normalizeTWPlate(raw.車號),
    車種,
    第幾輛,
    // 無障礙以「人」為單位，僅第 1 輛具該屬性；自行車無此概念。
    身障: !isBike && 第幾輛 === 1 ? toYN(raw.身障) : 'N',
    志願小位: isBike ? 'N' : toYN(raw.志願小位),
    登記時間: String(raw.登記時間 ?? '').trim(),
    聯絡電話: String(raw.聯絡電話 ?? '').trim(),
    車位志願: parseWishes(raw.車位志願), // 戶層級；buildRoster 會傳播到全戶
    志願落選保底: toYN(raw.志願落選保底),
    社宅: toYN(raw.社宅), // 戶層級（社會住宅住戶＝限公益位）；buildRoster 會傳播到全戶
    工作人員: toYN(raw.工作人員), // 社區工作人員：一起登記選位，配位排最後、只撿剩位（辦法伍二（十二））
    來源: raw.來源 || fallbackSource,
    // 物業抽籤前指派（維護頁寫入、export 帶出）：有車位編號＝該車已定位 → distribute 跳過並記入結果。
    車位編號: String(raw.車位編號 ?? '').trim(), // 重機＝兩位頓號分隔
    已繳費: toYN(raw.已繳費),
    配位狀態: String(raw.配位狀態 ?? '').trim(), // 第二輪要認「視同放棄」：引擎據此把這些車併入第 2 輛那組重抽，沒帶會被當成第 1 輛落空者排到最前面
  }
}

// 驗證單列，回傳 { errors:[], warnings:[] }。
export function validateRow(e) {
  const errors = []
  const warnings = []
  const hidProblem = householdProblem(e.戶號)
  if (hidProblem) errors.push(`戶號有誤：「${e.戶號}」— ${hidProblem}`)
  if (!e.車號) errors.push('車號為空')
  if (!['一般', '重機', KIND.BIKE].includes(e.車種)) errors.push(`車種非法：「${e.車種}」`)
  if (!Number.isInteger(e.第幾輛) || e.第幾輛 < 1) errors.push(`第幾輛非法：「${e.第幾輛}」`)
  if (e.車種 === '重機' && e.志願小位 === 'Y')
    warnings.push(`${e.戶號} 重機勾選志願小位：重機佔雙大位、不適用志願小位，請受理人員確認`)
  if (e.車種 === '重機' && e.身障 === 'Y')
    warnings.push(`${e.戶號} 重機勾選無障礙：請確認是否應改一般車種`)
  return { errors, warnings }
}

// 由「已正規化的長表列」建立名冊。
// 回傳 { entries, conflicts, invalid, warnings }。
export function buildRoster(rows) {
  // normalizeRow 為冪等，重複正規化安全；統一在此正規化以簡化呼叫端。
  const normalized = rows.map((r) => normalizeRow(r, r.來源 || SOURCE.ONLINE))

  const invalid = []
  const warnings = []
  const valid = []
  for (const e of normalized) {
    const { errors, warnings: w } = validateRow(e)
    warnings.push(...w)
    if (errors.length) invalid.push({ entry: e, errors })
    else valid.push(e)
  }

  // 依檔案順序去重：同戶再次出現「已看過的第幾輛」→ 視為新一次送出，取代舊的、列衝突。
  // ⚠️ 判重的鍵要含車種類別：機車類與自行車的「第幾輛」是**各自從 1 起算**的獨立序列
  //    （辦法伍三(四)、migration 0009 的唯一索引亦然）。若只看第幾輛，同戶登記
  //    「機車第 1 輛 + 自行車第 1 輛」會被誤判成重複送出，把機車那列整個清掉。
  const seq = (e) => (e.車種 === KIND.BIKE ? 'B' : 'M') + e.第幾輛
  const groups = new Map() // 戶號 -> { rows:[], seen:Set }
  const conflicts = []
  for (const e of valid) {
    let g = groups.get(e.戶號)
    if (!g) {
      g = { rows: [], seen: new Set() }
      groups.set(e.戶號, g)
    }
    if (g.seen.has(seq(e))) {
      // 新一次送出 → 記錄衝突，並以新送出取代舊的
      conflicts.push({ 戶號: e.戶號, 說明: '同戶多次登記（線上/紙本重複或重送），已採用最新一次' })
      g.rows = []
      g.seen = new Set()
    }
    g.rows.push(e)
    g.seen.add(seq(e))
  }

  // 車位志願／志願落選保底為戶層級：CSV 可能只填在第 1 輛列 → 傳播到全戶各列，
  // 引擎才吃得到（同戶多車各自帶同一份志願，依順序號跨輪共用）。
  const entries = []
  for (const g of groups.values()) {
    const wishes = g.rows.find((r) => r.車位志願.length)?.車位志願 ?? []
    const fallback = g.rows.some((r) => r.志願落選保底 === 'Y') ? 'Y' : 'N'
    const social = g.rows.some((r) => r.社宅 === 'Y') ? 'Y' : 'N'
    // 工作人員亦為戶層級：同一人多台車時，紙本／CSV 可能只在第 1 列勾選 →
    // 不傳播的話第 2 台會被當住戶配位（提前占位、且會被收費），故與社宅同處理。
    const staff = g.rows.some((r) => r.工作人員 === 'Y') ? 'Y' : 'N'
    for (const r of g.rows) {
      r.車位志願 = wishes
      r.志願落選保底 = fallback
      r.社宅 = social
      r.工作人員 = staff
    }
    entries.push(...g.rows)
  }
  return { entries, conflicts, invalid, warnings }
}

// 合併線上＋紙本兩來源（各自為已 parse 的原始列陣列），標註來源後交給 buildRoster。
export function mergeChannels(onlineRows = [], paperRows = []) {
  const tagged = [
    ...onlineRows.map((r) => normalizeRow(r, SOURCE.ONLINE)),
    ...paperRows.map((r) => normalizeRow(r, SOURCE.PAPER)),
  ]
  return buildRoster(tagged)
}
