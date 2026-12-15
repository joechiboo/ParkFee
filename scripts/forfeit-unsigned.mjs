// 把「有車位、但還沒簽使用書」的機車收回，並標成「視同放棄」（2026-12-15）。
//
// 為什麼要這支：維護頁「未繳費」批次解除只列未繳的車。已繳費但逾期未簽的車沒有入口，
//   在地圖上點 ✕ 解除又不會留「視同放棄」——第二輪會被當成第 1 輛落空者、排最前面優先補位。
//   這支走同一個後端（assign-seat op=unlock，放棄:true），結果與批次解除相同：
//   車位回到可配池、狀態留「視同放棄」，第二輪與各戶第 2 輛同組重抽。
//
// ⚠️ 解除會一併清掉已繳費／繳費來源／簽約期限，無法復原。
//    2026-12-15 使用者定：已繳的**不退費**，那 1,200 元留作該車第二輪重抽到位後的費用（第二輪出帳以車號排除
//    第一輪開過單的車，本來就不會再開一張）；該戶第 2 輛照常另收。
//    所以套用前先把名單寫到 private/shequbang/（不進 repo）：第二輪發佈後要照這份把已繳費補標回去。
//
// 用法（預設乾跑，只列名單不寫入）：
//   $env:ADMIN_PASSWORD='…'; node scripts/forfeit-unsigned.mjs --keep A1-4
//   $env:ADMIN_PASSWORD='…'; node scripts/forfeit-unsigned.mjs --keep A1-4 --apply
//   --keep 戶號[,戶號…]  要保留、不收回的戶（例：經理同意的特例）
//   --unpaid             連同未繳費的未簽車一起收（預設只收已繳未簽；未繳的走維護頁批次解除也可以）
//   --also 戶號[,戶號…]  另外指定要收回的戶：已簽但**未繳費**的機車（已繳的不收，會警告）
//   --bikes              改處理自行車：有車位、未簽使用書的自行車全部收回（自行車免費，沒有繳費條件）。
//                        加了這個就只處理自行車，不動機車。引擎 12/15 起自行車也認「視同放棄」（併入第 2 輛那組）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const apply = process.argv.includes('--apply')
const withUnpaid = process.argv.includes('--unpaid')
const bikesOnly = process.argv.includes('--bikes')
const keep = new Set(
  String(arg('keep', ''))
    .split(/[,、\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),
)

const also = new Set(
  String(arg('also', ''))
    .split(/[,、\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean),
)

const env = { ...process.env }
try {
  for (const line of readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/)
    if (m && !(m[1] in env)) env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
} catch {
  /* 無 .env 也行 */
}
const URL_ = env.VITE_SUPABASE_URL
const KEY = env.VITE_SUPABASE_ANON_KEY
const PASSWORD = env.ADMIN_PASSWORD
if (!URL_ || !KEY || !PASSWORD) {
  console.error('缺少 VITE_SUPABASE_URL／VITE_SUPABASE_ANON_KEY（.env）或 ADMIN_PASSWORD（環境變數）')
  process.exit(2)
}

async function call(body) {
  const res = await fetch(`${URL_}/functions/v1/assign-seat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ ...body, password: PASSWORD }),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(`後端回 ${res.status}：${data?.error || '未知錯誤'}`)
  return data
}

const { assignments = [] } = await call({ op: 'list' })
// 一台車可能佔兩格（重機）→ 依車號去重，留第一格當解除的入口（後端會兩格一起解）。
const byPlate = new Map()
for (const a of assignments) {
  if (!a.車號 || (a.車種 === '自行車') !== bikesOnly) continue
  if (!byPlate.has(a.車號)) byPlate.set(a.車號, a)
}
const unsigned = [...byPlate.values()].filter((a) => !a.簽約日期)
const kept = unsigned.filter((a) => keep.has(String(a.戶號).toUpperCase()))
const pool = unsigned.filter((a) => !keep.has(String(a.戶號).toUpperCase()))
const picked = pool.filter((a) => bikesOnly || withUnpaid || a.已繳費)
// --also：指定戶的已簽未繳機車（已繳的不動）。
const alsoAll = [...byPlate.values()].filter((a) => also.has(String(a.戶號).toUpperCase()) && !picked.includes(a))
const alsoHit = alsoAll.filter((a) => !a.已繳費 && !keep.has(String(a.戶號).toUpperCase()))
const targets = [...picked, ...alsoHit].sort((x, y) => String(x.戶號).localeCompare(String(y.戶號)))
const skippedUnpaid = pool.filter((a) => !bikesOnly && !withUnpaid && !a.已繳費)

const line = (a) => `  ${String(a.戶號).padEnd(7)} 車位 ${String(a.車位編號).padEnd(5)} ${bikesOnly ? '自行車' : a.已繳費 ? '已繳' : '未繳'}`
console.log(`=== 未簽使用書的${bikesOnly ? '自行車' : '機車'}收回（${apply ? '套用' : '乾跑，不寫'}）===`)
console.log(`有車位、未簽的${bikesOnly ? '自行車' : '機車'} ${unsigned.length} 台`)
if (kept.length) console.log(`保留不收回（--keep）${kept.length} 台：\n${kept.map(line).join('\n')}`)
if (skippedUnpaid.length) console.log(`未繳費、這次不處理（走維護頁批次解除，或加 --unpaid）${skippedUnpaid.length} 台：\n${skippedUnpaid.map(line).join('\n')}`)
console.log(`要收回並標「視同放棄」${targets.length} 台：\n${targets.map(line).join('\n') || '  （無）'}`)
for (const a of alsoAll.filter((x) => !alsoHit.includes(x))) console.log(`⚠ --also 的 ${a.戶號} 車位 ${a.車位編號} 已繳費或在 --keep 內，不收回`)
for (const k of also) if (![...byPlate.values()].some((a) => String(a.戶號).toUpperCase() === k)) console.log(`⚠ --also 的 ${k} 沒有已配位的機車（戶號打錯？）`)
for (const k of keep) if (!unsigned.some((a) => String(a.戶號).toUpperCase() === k)) console.log(`⚠ --keep 的 ${k} 不在未簽名單裡（已簽、沒車位，或戶號打錯？）`)

if (!apply) {
  console.log('\n乾跑完畢。確認名單無誤後加 --apply 寫入（無法復原）。')
  process.exit(0)
}
if (!targets.length) process.exit(0)

// 名單先落地：解除後系統上的已繳費紀錄就沒了，第二輪發佈後要照這份補標。
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
mkdirSync('private/shequbang', { recursive: true })
// 檔名帶時分秒：同一天跑兩次不可互相覆蓋（12/15 第二次執行把第一次的已繳名單蓋掉過，靠備份補回）。
const stamp = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 19).replace(/:/g, '')
const refundPath = `private/shequbang/未簽收回-${today}-${stamp}.csv`
writeFileSync(
  refundPath,
  '﻿戶號,車號,車位,已繳費,繳費來源\n' + targets.map((a) => [a.戶號, a.車號, a.車位編號, a.已繳費 ? '是' : '否', a.繳費來源 || ''].join(',')).join('\n') + '\n',
)
console.log(`\n名單已存 ${refundPath}（含車號，不進 repo）`)

let ok = 0
for (const a of targets) {
  try {
    await call({ op: 'unlock', 車位編號: String(a.車位編號), 車號: a.車號, 放棄: true })
    ok++
  } catch (e) {
    console.error(`❌ ${a.戶號} 車位 ${a.車位編號}：${e.message}`)
  }
}
console.log(`\n✅ 已收回 ${ok}/${targets.length} 台，狀態「視同放棄」。其中已繳 ${targets.filter((a) => a.已繳費).length} 台不退費，第二輪重抽到位後要補標已繳。`)
if (ok !== targets.length) process.exit(1)
