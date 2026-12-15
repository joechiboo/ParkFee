// 把誤收回的車位還給某一戶的第 1 輛機車，並可順手補簽約日期、拿掉工作人員標記（2026-12-15）。
//
// 起因：D5-9 原以員工身分登記，12/11 晚上才指派小位並更正成住戶戶號，帳單期限是 12/15；
//   12/15 早上當成逾期未繳收回了。這支把三個動作串成一次（都走既有後端、都寫稽核）：
//   ① assign-seat op=assign      車位指派回第 1 輛機車（已繳費不標）
//   ② update-household（管理員） 拿掉工作人員標記（--staff-off；車輛原樣送回，車位依車號保留）
//   ③ rename-household op=sign   補簽約日期（--sign YYYY-MM-DD）
//
// 用法（預設乾跑，只印現況與打算做的事）：
//   $env:ADMIN_PASSWORD='…'; node scripts/restore-seat.mjs --household D5-9 --seat 289 --type 小 --status 志願小位 --sign 2026-12-14 --staff-off
//   確認後加 --apply
import { readFileSync } from 'node:fs'

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : fallback
}
const hid = String(arg('household', '')).toUpperCase()
const seat = String(arg('seat', ''))
const type = arg('type')
const status = arg('status', '分配')
const signDate = arg('sign')
const staffOff = process.argv.includes('--staff-off')
const apply = process.argv.includes('--apply')
if (!hid || !seat || !type) {
  console.error('用法：node scripts/restore-seat.mjs --household <戶號> --seat <車位> --type <大|小|無障礙> [--status 分配|志願小位] [--sign YYYY-MM-DD] [--staff-off] [--apply]')
  process.exit(2)
}
if (signDate && !/^\d{4}-\d{2}-\d{2}$/.test(signDate)) {
  console.error('--sign 要 YYYY-MM-DD')
  process.exit(2)
}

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
async function call(fn, body) {
  const res = await fetch(`${URL_}/functions/v1/${fn}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: KEY, Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || data?.error) throw new Error(`${fn} 回 ${res.status}：${data?.error || '未知錯誤'}`)
  return data
}

const isBike = (v) => v.車種 === '自行車'
const brief = (v) => `${v.車種}#${v.第幾輛} 車位=${v.車位編號 || '無'} 狀態=${v.配位狀態 || '(空)'} 已繳=${v.已繳費 ? '是' : '否'} 簽約=${v.簽約日期 || '未簽'}`

const { households = [] } = await call('rename-household', { op: 'list', password: PASSWORD })
const h = households.find((x) => String(x.戶號).toUpperCase() === hid)
if (!h) {
  console.error(`找不到戶號 ${hid}`)
  process.exit(1)
}
const vehicles = [...(h.vehicles || [])].sort((a, b) => isBike(a) - isBike(b) || a.第幾輛 - b.第幾輛)
const first = vehicles.find((v) => !isBike(v) && v.第幾輛 === 1)
if (!first) {
  console.error(`${hid} 沒有第 1 輛機車`)
  process.exit(1)
}
const holder = households.flatMap((x) => (x.vehicles || []).map((v) => ({ ...v, 戶號: x.戶號 }))).find((v) => !isBike(v) && String(v.車位編號 || '').split('、').includes(seat))

console.log(`=== 還原車位（${apply ? '套用' : '乾跑，不寫'}）===`)
console.log(`${hid}　工作人員標記：${h.工作人員 ? '有' : '無'}`)
for (const v of vehicles) console.log(`  ${brief(v)}`)
console.log(`車位 ${seat} 目前：${holder ? `由 ${holder.戶號} 第 ${holder.第幾輛} 輛持有` : '空'}`)
if (holder && holder.車號 !== first.車號) {
  console.error(`❌ 車位 ${seat} 已被別台車持有，不能還原`)
  process.exit(1)
}
if (first.車位編號 && first.車位編號 !== seat) {
  console.error(`❌ ${hid} 第 1 輛已經有別的車位（${first.車位編號}），不處理`)
  process.exit(1)
}
console.log('\n打算做：')
console.log(`  ① 車位 ${seat}（${type}）指派給第 1 輛機車，狀態「${status}」，已繳費不標${first.車位編號 === seat ? '（已經在這格，只會重寫狀態）' : ''}`)
console.log(`  ② ${staffOff ? (h.工作人員 ? '拿掉工作人員標記' : '工作人員標記本來就沒有，略過') : '工作人員標記不動'}`)
console.log(`  ③ ${signDate ? `第 1 輛簽約日期設為 ${signDate}` : '簽約日期不動'}`)
if (!apply) {
  console.log('\n乾跑完畢。確認後加 --apply。')
  process.exit(0)
}

await call('assign-seat', { op: 'assign', password: PASSWORD, 車位編號: seat, 車位類型: type, 車號: first.車號, 配位狀態: status, 已繳費: false })
console.log(`\n✓ ① 已指派 ${seat}`)

if (staffOff && h.工作人員) {
  await call('update-household', {
    戶號: hid,
    電話: h.電話 ?? '',
    工作人員: false,
    vehicles: vehicles.map((v) => ({ 車號: v.車號, 車種: v.車種, 身障: !!v.身障, 志願小位: !!v.志願小位, 特徵: v.特徵 ?? '' })),
    admin: { password: PASSWORD },
  })
  console.log('✓ ② 已拿掉工作人員標記')
}
if (signDate) {
  const r = await call('rename-household', { op: 'sign', password: PASSWORD, via: '手動', items: [{ 車號: first.車號, 簽約日期: signDate }] })
  console.log(`✓ ③ 簽約日期已設（標記 ${r.標記} 台）`)
}

const after = (await call('rename-household', { op: 'list', password: PASSWORD })).households.find((x) => String(x.戶號).toUpperCase() === hid)
console.log(`\n完成後：${hid}　工作人員標記：${after.工作人員 ? '有' : '無'}`)
for (const v of [...(after.vehicles || [])].sort((a, b) => isBike(a) - isBike(b) || a.第幾輛 - b.第幾輛)) console.log(`  ${brief(v)}`)
