// 把指定的幾台機車標成已繳費（逐台，不是整戶）（2026-12-15）。
//
// 起因：第一輪已繳費但逾期未簽使用書的車，12/15 收回後回第二輪重抽，不退費——原本繳的 1,200 元
//   就當作重抽到的車位的費用。收回時系統上的已繳費被清掉，重抽到位後要補標回來，
//   否則 12/26 第二輪回查會把它們當成沒繳而再收回一次。
// 為什麼不用繳費檔匯入（op=pay）：那是「整戶已配位的機車都標已繳」，同戶第二輪剛抽到位的
//   第 2 輛也會被標成已繳，變成漏收。這支只標名單上的車號。
// 做法：assign-seat op=assign，車位不變、帶 已繳費:true。後端會把繳費來源記成「櫃台指派」
//   （沒有自訂來源的入口）；這批實際是社區幫第一輪繳的，對照表見 docs/37。
//
// 用法（預設乾跑）：
//   $env:ADMIN_PASSWORD='…'; node scripts/mark-paid-vehicles.mjs --list <名單.csv> --result <配位結果完整版.csv>
//   名單 CSV 要有「戶號,車號」欄；配位結果用來取車位類型（後端指派時要一併帶，否則會被清空）。
//   確認後加 --apply
import { readFileSync } from 'node:fs'
import { parseCSVObjects } from '../src/data/csv.js'

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const listPath = arg('list')
const resultPath = arg('result')
const apply = process.argv.includes('--apply')
if (!listPath || !resultPath) {
  console.error('用法：node scripts/mark-paid-vehicles.mjs --list <名單.csv> --result <配位結果完整版.csv> [--apply]')
  process.exit(2)
}
const readCsv = (p) => parseCSVObjects(readFileSync(p, 'utf8').replace(/^﻿/, ''))
const wanted = readCsv(listPath).filter((r) => r.車號)
const typeOf = new Map(readCsv(resultPath).map((r) => [r.車號, r.車位類型]))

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
  if (!res.ok || data?.error) throw new Error(`後端回 ${res.status}：${data?.error || '未知錯誤'}`)
  return data
}

const { assignments = [] } = await call({ op: 'list' })
const byPlate = new Map()
for (const a of assignments) if (a.車號 && a.車種 !== '自行車' && !byPlate.has(a.車號)) byPlate.set(a.車號, a)

console.log(`=== 逐台補標已繳費（${apply ? '套用' : '乾跑，不寫'}）===`)
const todo = []
for (const w of wanted) {
  const a = byPlate.get(w.車號)
  const type = typeOf.get(w.車號)
  if (!a) console.log(`  ${String(w.戶號).padEnd(7)} ⚠ 目前沒有車位，略過（沒抽到？要另外處理）`)
  else if (a.已繳費) console.log(`  ${String(w.戶號).padEnd(7)} 車位 ${a.車位編號} 已經是已繳，略過`)
  else if (!type) console.log(`  ${String(w.戶號).padEnd(7)} 車位 ${a.車位編號} ⚠ 配位結果檔裡找不到這台的車位類型，略過`)
  else {
    console.log(`  ${String(w.戶號).padEnd(7)} 車位 ${String(a.車位編號).padEnd(5)}（${type}）未繳 → 標已繳`)
    todo.push({ w, a, type })
  }
}
console.log(`要標 ${todo.length} 台／名單 ${wanted.length} 台`)
if (!apply) {
  console.log('\n乾跑完畢。確認後加 --apply。')
  process.exit(0)
}
let ok = 0
for (const { w, a, type } of todo) {
  try {
    await call({ op: 'assign', 車位編號: String(a.車位編號), 車位類型: type, 車號: w.車號, 配位狀態: a.配位狀態 || '分配', 已繳費: true })
    ok++
  } catch (e) {
    console.error(`❌ ${w.戶號} 車位 ${a.車位編號}：${e.message}`)
  }
}
console.log(`\n✅ 已標 ${ok}/${todo.length} 台（繳費來源顯示「櫃台指派」）`)
if (ok !== todo.length) process.exit(1)
