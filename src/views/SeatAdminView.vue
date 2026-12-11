<script setup>
// 物業：車位指派／鎖定維護。抽籤前用來確定「保留．志願小位．無障礙」並登打繳費。
// 安全分流：車位 id → locked_seat（公開，選位/抽籤排除）；戶號/車號/繳費 → vehicle（RLS deny-all）。
// 點地圖車位 → 右側表單填車號/類型/繳費 → 指派（鎖定）；已鎖定者可解除。
import { ref, computed, watch, onMounted } from 'vue'
import SeatMap from '../components/SeatMap.vue'
import { motorSeats, bikeSeats } from '../map/seats.js'
import { heavyPartners } from '../map/heavy-pair.js'
import { KIND, compareSeatId, displaySeatId, normalizeSeatInput } from '../map/seat-id.js'
import { lockedSeats, refreshLocked, listAssignments, assignSeat, unlockSeat, batchLock, markPaid, signVehicles, AssignNeedsConfirm } from '../store/locked.js'
import { paidHouseholdsFrom, parseExportText, roundCategory } from '../data/shequbang.js'
import { sessionHousehold } from '../store/session.js'
import { isAdmin } from '../store/roles.js'

const admin = computed(() => isAdmin(sessionHousehold.value))
const seats = motorSeats()
// 自行車位也畫在同一張圖上，只能看、不能改（2026-12-03）：指派／解除／換位的表單與後端都只認機車位，
// 自行車換位規則也還沒定（辦法伍三沒有換位條文）。純鎖定／解除仍走下方「批次鎖定」（車種選自行車）。
const bikes = bikeSeats()
const mapSeats = [...seats, ...bikes]
const isBikeSeat = (s) => s?.type === KIND.BIKE

const lockedIds = computed(() => [...lockedSeats.value])
const isLocked = (id) => lockedSeats.value.has(String(id))
const saving = ref(false)
const err = ref('')

const assignments = ref([]) // 管理員專屬：[{車位編號,戶號,車號,車種,配位狀態,已繳費,繳費來源,簽約期限}]
const assignMap = computed(() => {
  const m = new Map()
  for (const a of assignments.value) m.set(String(a.車位編號), a)
  return m
})

const selected = ref(null) // 目前點選的車位物件
// 簽約日期：使用書簽約日（''＝未簽）。跟已繳費一樣按「更新指派」才寫入；名冊頁也能改（同一個欄位）。
const form = ref({ 車號: '', 車種: '一般', 配對車位: '', 配位狀態: '', 已繳費: false, 簽約日期: '' })
const todayYmd = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
const signDay = (d) => {
  const m = String(d || '').match(/^\d{4}-(\d{2})-(\d{2})/)
  return m ? `${+m[1]}/${+m[2]}` : ''
}
const formSigned = computed({
  get: () => !!form.value.簽約日期,
  set: (on) => (form.value.簽約日期 = on ? form.value.簽約日期 || todayYmd() : ''),
})

// 重機占相鄰兩個大位：候選＝主格實體相鄰的大位，且沒鎖、沒人佔（同一台車原本的格除外）。
const isHeavyForm = computed(() => form.value.車種 === '重機')
const partnerOptions = computed(() => {
  if (!selected.value || !isHeavyForm.value) return []
  const plate = form.value.車號.trim().toUpperCase()
  return heavyPartners(selected.value, seats, (id) => {
    const a = assignMap.value.get(id)
    if (a?.車號 && a.車號 === plate) return true
    return !a && !isLocked(id)
  })
})
const heavyBlocked = computed(() => isHeavyForm.value && (!form.value.車號.trim() || !form.value.配對車位))
const heavyHint = computed(() => {
  if (!isHeavyForm.value || !selected.value) return ''
  if (selected.value.type !== '大' || selected.value.public) return '重機只能指派一般大位，請改點大位。'
  if (!partnerOptions.value.length) return '這格旁邊沒有可用的相鄰大位，請改點其他大位。'
  return ''
})
function onKindChange() {
  form.value.配對車位 = ''
  if (isHeavyForm.value) form.value.配位狀態 = '分配'
}

// 佔用 = 物業鎖定(locked) ∪ 抽籤分配(!locked)。
// 2026-12-01 第一輪已發佈：抽籤分配的格子視同正式配位，可解除（住戶放棄）、可換位（伍二（十三），每次 100 元）。
const isBikeRow = (a) => a.車種 === '自行車' // 自行車配位只列在清單，不在這頁改（免費、不走繳費釋出）
const lotteryCount = computed(() => assignments.value.filter((a) => !a.locked && !isBikeRow(a)).length)
const selectedAssign = computed(() => (selected.value ? assignMap.value.get(String(selected.value.id)) : null))
const selectedIsLottery = computed(() => !!selectedAssign.value && !selectedAssign.value.locked)
const selectedHeld = computed(() => !!selectedAssign.value?.車號)
const selectedIsBike = computed(() => isBikeSeat(selected.value))
// 把這格改指派給另一台車時，原持有人的簽約日期不能跟著帶給新車 → 車號一改就清掉（要標再自己勾）。
const plateKeyOf = (x) => String(x ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '')
watch(
  () => form.value.車號,
  (now) => {
    const held = selectedAssign.value?.車號
    if (held && plateKeyOf(now) !== plateKeyOf(held)) form.value.簽約日期 = ''
  },
)
// 自行車沒有車牌，車號是內部鍵「自行車-<戶號>-<序>」→ 顯示成「第 N 輛（特徵）」。
function bikeLabel(a) {
  const n = String(a?.車號 ?? '').split('-').pop()
  return `自行車 第 ${n} 輛${a?.特徵 ? `（${a.特徵}）` : ''}`
}
const bikeHeldCount = computed(() => assignments.value.filter((a) => isBikeRow(a) && a.車號).length)
const bikeRentable = bikes.filter((b) => !b.public).length

// ── 換位：把持有這格的車搬到另一個空位，狀態與繳費原樣帶過去（後端指派同一車號會自動放掉舊格）──
const moveTarget = ref('')
const moveTargetSeat = computed(() => {
  const id = normalizeSeatInput(moveTarget.value)
  return id ? seats.find((s) => String(s.id) === id) || null : null
})
const moveProblem = computed(() => {
  if (!moveTarget.value.trim()) return ''
  const t = moveTargetSeat.value
  if (!t) return '沒有這個機車位編號'
  if (String(t.id) === String(selected.value?.id)) return '跟目前車位相同'
  const h = assignMap.value.get(String(t.id))
  if (h) return `車位 ${t.id} 已由 ${h.戶號 || '—'}（${h.車號 || '保留位'}）持有`
  if (isLocked(t.id)) return `車位 ${t.id} 已鎖定（動線、維修、公益等），不能換過去`
  return ''
})
async function doMove() {
  const a = selectedAssign.value
  const t = moveTargetSeat.value
  if (!a?.車號 || !t || moveProblem.value) return
  if (!window.confirm(`把 ${a.戶號}（${a.車號}）從車位 ${selected.value.id} 換到 ${t.id}？\n\n狀態「${a.配位狀態 || '分配'}」、${a.已繳費 ? '已繳費' : '未繳費'}照舊帶過去。\n換位費 100 元請先收、開收據。`)) return
  err.value = ''
  saving.value = true
  try {
    await assignSeat({
      車位編號: String(t.id),
      車位類型: t.type,
      車位公益: !!t.public,
      車號: a.車號,
      配位狀態: a.配位狀態 || '分配',
      已繳費: !!a.已繳費,
    })
    await refreshLocked()
    await reloadAssignments()
    moveTarget.value = ''
    selected.value = null
  } catch (e) {
    if (e instanceof AssignNeedsConfirm) err.value = e.message
    else err.value = e?.message || '換位失敗'
  } finally {
    saving.value = false
  }
}

const STATUS_OPTIONS = ['志願小位', '無障礙', '保留', '維修', '分配']

// ── 未繳費／逾期批次解除（12/11 晚上 8 點繳費截止後，把第一輪中籤與志願小位沒繳的釋出，第二輪才配得到）──
// 一台車只列一次（重機兩格同車號）；解除走 unlockSeat（後端一併清車位、繳費、簽約期限並稽核）。
const todayStr = computed(() => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10))
const unpaid = computed(() => {
  const seen = new Set()
  const out = []
  for (const a of [...assignments.value].sort((x, y) => compareSeatId(x.車位編號, y.車位編號))) {
    if (!a.車號 || a.已繳費 || isBikeRow(a) || seen.has(a.車號)) continue
    seen.add(a.車號)
    out.push(a)
  }
  return out
})
const overdueOnly = ref(true)
const isOverdue = (a) => !!a.簽約期限 && a.簽約期限 < todayStr.value
const unpaidShown = computed(() => (overdueOnly.value ? unpaid.value.filter(isOverdue) : unpaid.value))
const unpaidPicked = ref(new Set())
const releaseMsg = ref('')
function toggleUnpaid(plate) {
  const next = new Set(unpaidPicked.value)
  if (next.has(plate)) next.delete(plate)
  else next.add(plate)
  unpaidPicked.value = next
}
function pickAllUnpaid() {
  unpaidPicked.value = new Set(unpaidShown.value.map((a) => a.車號))
}
function clearUnpaid() {
  unpaidPicked.value = new Set()
}
async function releaseUnpaid() {
  const targets = unpaidShown.value.filter((a) => unpaidPicked.value.has(a.車號))
  if (!targets.length) return
  if (!confirm(`確定解除 ${targets.length} 台未繳費車輛的車位？車位回到可配池，這些車視同放棄這次中籤的車位，第二輪與各戶第 2 輛同一組重抽（不保證抽回原位），無法復原。`)) return
  err.value = ''
  releaseMsg.value = ''
  saving.value = true
  let done = 0
  const failed = []
  for (const a of targets) {
    try {
      await unlockSeat(a.車位編號, a.車號, { 放棄: true })
      done++
    } catch (e) {
      failed.push(`${a.車號}：${e?.message || '失敗'}`)
    }
  }
  await reloadAssignments()
  unpaidPicked.value = new Set()
  releaseMsg.value = `已解除 ${done} 台${failed.length ? `；失敗 ${failed.length} 台：${failed.join('、')}` : ''}`
  saving.value = false
}
// ── 匯入社區幫繳費檔（2026-12-02）：秘書/管理員在網頁上做 scripts/import-paid-from-shequbang.mjs 的事 ──
// 社區幫「帳單列表 → 收費類別選該輪 → 下載檔案」的 Big5 CSV → 預覽（跟系統配位逐戶對）→ 確認才寫。
// 規則與 CLI 共用 src/data/shequbang.js；寫入走 assign-seat op=pay（只標已配位、還沒繳的機車，已繳者不蓋來源）。
const payRound = ref(new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10) >= '2026-12-16' ? 2 : 1)
const payFileName = ref('')
const payRows = ref(null) // 匯出檔解析後的列；null＝還沒選檔
const payMsg = ref('')
const payErr = ref('')
async function onPayFile(e) {
  const file = e.target.files?.[0]
  e.target.value = '' // 同一個檔再選一次也觸發
  payMsg.value = ''
  payErr.value = ''
  payRows.value = null
  payFileName.value = ''
  if (!file) return
  try {
    const text = new TextDecoder('big5').decode(await file.arrayBuffer())
    const rows = parseExportText(text)
    if (!rows.length || !('繳費狀態' in rows[0]) || !('住戶地址' in rows[0])) {
      payErr.value = '這不是社區幫「帳單列表 → 下載檔案」的匯出檔（找不到 住戶地址／繳費狀態 欄）。「對帳單下載」的檔案不能用。'
      return
    }
    payRows.value = rows
    payFileName.value = file.name
  } catch (x) {
    payErr.value = `讀檔失敗：${x?.message || x}`
  }
}
const payCategory = computed(() => roundCategory(payRound.value))
// 預覽：社區幫的已繳／未繳戶，對照系統每戶「已配位的機車」（一台只算一次；自行車不收這筆）
const payPreview = computed(() => {
  if (!payRows.value) return null
  const r = paidHouseholdsFrom(payRows.value, { category: payCategory.value })
  const other = payRows.value.filter((x) => String(x.收費類別 ?? '').includes(roundCategory(payRound.value === 1 ? 2 : 1))).length
  const cars = new Map() // 戶號 → [{車號, 已繳費}]
  const seen = new Set()
  for (const a of assignments.value) {
    if (!a.車號 || !a.戶號 || isBikeRow(a) || seen.has(a.車號)) continue
    seen.add(a.車號)
    if (!cars.has(a.戶號)) cars.set(a.戶號, [])
    cars.get(a.戶號).push(a)
  }
  const billed = new Set([...r.已繳戶號, ...r.未繳戶號, ...r.部分繳])
  const willMark = [] // 社區幫已繳、系統還有未繳的車 → 這次會標
  const already = [] // 社區幫已繳、系統也已標過
  for (const id of r.已繳戶號) {
    const list = cars.get(id) || []
    const todo = list.filter((a) => !a.已繳費)
    if (todo.length) willMark.push({ 戶號: id, 台數: todo.length })
    else if (list.length) already.push(id)
  }
  const noSeat = [...billed].filter((id) => !cars.has(id)).sort() // 社區幫有帳單，系統沒配位
  // 系統有配位、還沒繳，這份檔卻沒有這戶的帳單 → 可能漏開帳單（第二輪時第一輪已繳的車不會出現在這裡）
  const noBill = [...cars.entries()]
    .filter(([id, list]) => !billed.has(id) && list.some((a) => !a.已繳費))
    .map(([id]) => id)
    .sort()
  return { ...r, other, willMark, willMarkCars: willMark.reduce((s, x) => s + x.台數, 0), already, noSeat, noBill }
})
async function applyPaid() {
  const p = payPreview.value
  if (!p || !p.已繳戶號.length) return
  const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
  const 來源 = `社區幫第${payRound.value === 2 ? '二' : '一'}輪 ${today}`
  if (!confirm(`把社區幫已繳的 ${p.已繳戶號.length} 戶標成已繳費？\n預計新標 ${p.willMark.length} 戶／${p.willMarkCars} 台；已標過的不會重複。\n來源記「${來源}」，標錯可由管理員撤回。`)) return
  payErr.value = ''
  payMsg.value = ''
  saving.value = true
  try {
    const d = await markPaid(p.已繳戶號, 來源)
    await reloadAssignments()
    payMsg.value = `✅ 已標記 ${d.戶數} 戶／${d.台數} 台（來源「${來源}」）${d.查無戶號?.length ? `；系統沒有已配位機車的戶：${d.查無戶號.join('、')}` : ''}`
  } catch (x) {
    payErr.value = x?.message || '標記失敗'
  } finally {
    saving.value = false
  }
}

function defaultStatus(s) {
  if (s.type === '無障礙') return '無障礙'
  if (s.type === '小') return '志願小位'
  return '保留'
}

onMounted(async () => {
  await refreshLocked()
  await reloadAssignments()
})

async function reloadAssignments() {
  try {
    assignments.value = await listAssignments()
  } catch (e) {
    err.value = e?.message || '讀取指派失敗'
  }
}

// ── 批次鎖定／解除（動線/結構/整區）：支援範圍語法。純鎖定(只存 id)、可再批次解除。──
//
// ⚠️ 車種切換是必要的，不是方便功能：機車 1–655 與自行車 1–164 的地面號碼有 155 個重複，
//    打「12」在兩種車都是合法編號。若不指定車種，想鎖自行車 12 會**安靜地鎖到機車 12**——
//    既有的「不存在編號」提示救不了，因為那些號碼在機車池裡確實存在。
const batchKind = ref(KIND.MOTOR)
const batchSeatIds = computed(
  () => new Set((batchKind.value === KIND.BIKE ? bikeSeats() : seats).map((s) => String(s.id))),
)
const batchInput = ref('')
const batchMsg = ref('')

// 解析輸入：範圍 423-438 / 423–438 / 423~438，加逗號/空白/換行分隔的單號，混用皆可。
// 使用者一律打地面看到的數字；依 batchKind 正規化（自行車 12 → B012）。
function parseSeatInput(text, kind = batchKind.value) {
  const nums = new Set()
  const rest = String(text).replace(/(\d+)\s*[-–—~〜至到]\s*(\d+)/g, (_, a, b) => {
    let x = +a
    let y = +b
    if (x > y) [x, y] = [y, x]
    for (let i = x; i <= y; i++) nums.add(String(i))
    return ' '
  })
  for (const m of rest.match(/\d+/g) || []) nums.add(m)
  return [...nums].map((n) => normalizeSeatInput(n, kind)).filter(Boolean)
}
const parsedValid = computed(() =>
  parseSeatInput(batchInput.value).filter((id) => batchSeatIds.value.has(id)),
)

// mode：'lock' 加入鎖定、'unlock' 從鎖定移除；後端只動這幾格，不影響住戶剛鎖定的格。
async function runBatch(mode) {
  batchMsg.value = ''
  const parsed = parseSeatInput(batchInput.value)
  const valid = parsed.filter((id) => batchSeatIds.value.has(id))
  const unknown = parsed.filter((id) => !batchSeatIds.value.has(id)).map(displaySeatId)
  if (!valid.length) {
    batchMsg.value = '沒讀到有效車位編號'
    return
  }
  saving.value = true
  try {
    const { skipped } = await batchLock(mode, valid)
    await refreshLocked()
    await reloadAssignments()
    batchMsg.value =
      `${mode === 'lock' ? '已鎖定' : '已解除'} ${valid.length - skipped.length} 格` +
      (skipped.length ? `（${skipped.map(displaySeatId).join('、')} 已掛車，未解除；請單格解除）` : '') +
      (unknown.length ? `（略過 ${unknown.length} 個不存在：${unknown.slice(0, 8).join('、')}）` : '')
    batchInput.value = ''
  } catch (e) {
    batchMsg.value = e?.message || '操作失敗'
  } finally {
    saving.value = false
  }
}

function selectSeat(s) {
  err.value = ''
  selected.value = s
  moveTarget.value = ''
  if (isBikeSeat(s)) return // 自行車位只顯示，不帶表單
  const a = assignMap.value.get(String(s.id))
  // 這台車若已佔兩格，帶出另一格，改繳費時不用重選。
  const other = a?.車號
    ? assignments.value.find((x) => x.車號 === a.車號 && String(x.車位編號) !== String(s.id))
    : null
  form.value = {
    車號: a?.車號 || '',
    車種: a?.車種 || '一般',
    配對車位: other ? String(other.車位編號) : '',
    配位狀態: a?.配位狀態 || defaultStatus(s),
    已繳費: !!a?.已繳費,
    簽約日期: a?.簽約日期 ? String(a.簽約日期).slice(0, 10) : '',
  }
}

async function doAssign(強制 = false) {
  if (!selected.value) return
  err.value = ''
  saving.value = true
  try {
    await assignSeat({
      車位編號: String(selected.value.id),
      車位類型: isHeavyForm.value ? '大、大' : selected.value.type,
      ...(isHeavyForm.value ? { 配對車位: form.value.配對車位 } : {}),
      車位公益: !!selected.value.public, // 後端據此比對該戶社宅旗標（公益位＝社宅戶專用）
      車號: form.value.車號.trim().toUpperCase(),
      配位狀態: form.value.配位狀態,
      已繳費: form.value.已繳費,
      ...(強制 ? { 強制: true } : {}),
    })
    await reloadAssignments()
    // 使用書簽約日期：指派寫完後，跟資料庫現況不同才另外寫（車號用資料庫實際存的那個）。
    const held = assignMap.value.get(String(selected.value.id))
    const want = form.value.簽約日期 || ''
    if (held?.車號 && String(held.簽約日期 || '').slice(0, 10) !== want) {
      await signVehicles([{ 車號: held.車號, 簽約日期: want || null }], '維護頁')
      await reloadAssignments()
    }
    selected.value = null
  } catch (e) {
    if (e instanceof AssignNeedsConfirm) {
      // 公益位／社宅戶不相符：不直接擋，但要物業明確確認一次（可能是例外情形）
      if (window.confirm(`${e.message}\n\n仍要指派嗎？`)) {
        saving.value = false
        return doAssign(true)
      }
      err.value = ''
    } else {
      err.value = e?.message || '指派失敗'
    }
  } finally {
    saving.value = false
  }
}

async function doUnlock(seatId) {
  err.value = ''
  saving.value = true
  try {
    const a = assignMap.value.get(String(seatId))
    if (a?.車號 && !window.confirm(`解除 ${a.戶號 || ''}（${a.車號}）的車位 ${seatId}？\n\n繳費狀態會一併清除，車位回到可配池。\n要換到別格請改用下方「換位」，不要先解除。`)) {
      saving.value = false
      return
    }
    await unlockSeat(seatId, a?.車號 || '')
    await reloadAssignments()
    if (selected.value && String(selected.value.id) === String(seatId)) selected.value = null
  } catch (e) {
    err.value = e?.message || '解除失敗'
  } finally {
    saving.value = false
  }
}

function typeFill(s) {
  if (s.public) return 'rgba(234,179,8,.55)' // 公益位（社宅戶專用）
  if (s.type === '大') return 'rgba(245,158,11,.45)'
  if (s.type === '小') return 'rgba(139,92,246,.6)'
  return 'rgba(148,163,184,.4)'
}
function typeStroke(s) {
  if (s.public) return '#a16207'
  if (s.type === '大') return '#d97706'
  if (s.type === '小') return '#6d28d9'
  return '#64748b'
}
const LEGEND = [
  { fill: '#ef4444', stroke: '#b91c1c', text: '已配給住戶（抽籤分配、志願小位、指派）' },
  { fill: '#1e293b', stroke: '#000', text: '鎖定不可配（動線、維修、保留）' },
  { fill: '#1e293b', stroke: '#ca8a04', thick: true, text: '公益位（已鎖定）' },
  { fill: 'rgba(245,158,11,.45)', stroke: '#d97706', text: '空的大位' },
  { fill: 'rgba(139,92,246,.6)', stroke: '#6d28d9', text: '空的小位' },
  { fill: 'rgba(148,163,184,.4)', stroke: '#64748b', text: '空的無障礙位' },
  { fill: 'rgba(14,165,233,.45)', stroke: '#0369a1', text: '空的自行車位（自行車位只能看，紅／黑意思相同）' },
]
function decorateBike(s) {
  const a = assignMap.value.get(String(s.id))
  const isHeld = !!a?.車號
  const isLk = !isHeld && (!!a || isLocked(s.id))
  const sel = selected.value && String(selected.value.id) === String(s.id)
  return {
    fill: isHeld ? '#ef4444' : isLk ? '#1e293b' : 'rgba(14,165,233,.45)',
    stroke: sel ? '#2563eb' : s.public ? '#ca8a04' : isHeld ? '#b91c1c' : isLk ? '#000' : '#0369a1',
    strokeWidth: sel ? 2.6 : s.public ? 2.4 : 0.8,
    r: 4.2,
    fontSize: 3.8,
    text: displaySeatId(s.id), // 地面漆的號碼（B017 → 17）
    textFill: isHeld || isLk ? '#fff' : '#0f172a',
    clickable: true,
  }
}
function decorate(s) {
  if (isBikeSeat(s)) return decorateBike(s)
  const a = assignMap.value.get(String(s.id))
  // 2026-12-02 配色：紅＝已配給住戶（有車：抽籤分配、志願小位、指派）；黑＝鎖定不可配（沒掛車：動線、維修、公益、保留）。
  // 公益位鎖定後是黑底，仍留金色粗框辨識。
  const isHeld = !!a?.車號
  const isLk = !!a && !isHeld
  const sel = selected.value && String(selected.value.id) === String(s.id)
  return {
    fill: isHeld ? '#ef4444' : isLk ? '#1e293b' : typeFill(s),
    stroke: sel ? '#2563eb' : s.public ? '#ca8a04' : isHeld ? '#b91c1c' : isLk ? '#000' : typeStroke(s),
    strokeWidth: sel ? 2.6 : s.public ? 2.4 : 0.8,
    r: s.type === '小' ? 6 : 7,
    fontSize: s.type === '小' ? 5 : 5.5,
    text: s.id,
    textFill: a ? '#fff' : '#0f172a',
    clickable: true, // 物業可點任何格
  }
}
</script>

<template>
  <section class="mx-auto">
    <div class="flex items-baseline justify-between">
      <h1 class="text-2xl font-bold">車位指派維護</h1>
      <RouterLink to="/me" class="text-sm text-slate-500 hover:underline">← 回我的登記</RouterLink>
    </div>

    <!-- 非管理員 -->
    <div v-if="!admin" class="mt-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800">
      需<b>管理員</b>權限。請以管理員帳號<RouterLink to="/me" class="underline">登入</RouterLink>（戶號 admin）。
    </div>

    <template v-else>
      <p class="mt-1 text-sm text-slate-500">
        點車位 → 右側填<b>車號/類型/繳費</b> → <b>指派（鎖定）</b>。指派者<b>不進抽籤、選位頁不可選</b>。
        抽籤前用來確定<b>志願小位／無障礙</b>（先繳費）與<b>保留位</b>；重機不抽籤，事後在這裡指派<b>相鄰兩個大位</b>。
        目前鎖定 <b>{{ lockedIds.length }}</b> 格<span v-if="lotteryCount"> · 抽籤已分 <b class="text-rose-600">{{ lotteryCount }}</b> 格</span>。
        住戶要<b>換位</b>：點他現在的車位 → 下方「換位」填新車位（每次 100 元，先收費）。
        自行車位（藍色小圓）已配 <b>{{ bikeHeldCount }}</b>／{{ bikeRentable }} 格，點了可看是哪一戶，<b>不能在這頁改</b>。
        <span v-if="saving" class="text-slate-400">· 處理中…</span>
        <span v-if="err" class="text-rose-600">· {{ err }}</span>
      </p>
      <p class="mt-1 text-xs text-slate-400">
        🔒 車號與繳費資料其他住戶查不到；地圖只會顯示哪些車位已被選走。
      </p>

      <div class="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
        <span class="font-medium">圖例</span>
        <span v-for="l in LEGEND" :key="l.text" class="inline-flex items-center gap-1">
          <span class="inline-block size-3 rounded-full border" :style="{ background: l.fill, borderColor: l.stroke, borderWidth: l.thick ? '2px' : '1px' }"></span>{{ l.text }}
        </span>
      </div>

      <div class="mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        <SeatMap :seats="mapSeats" :decorate="decorate" @seat-click="selectSeat" />

        <aside class="space-y-4">
          <!-- 指派表單 -->
          <div class="rounded-lg border border-slate-200 bg-white p-4">
            <div v-if="!selected" class="text-sm text-slate-400">點地圖上的車位開始指派。</div>
            <!-- 自行車位：只顯示，不能改 -->
            <template v-else-if="selectedIsBike">
              <div class="flex items-center justify-between">
                <div class="font-semibold">
                  自行車位 <span class="font-mono text-sky-600">{{ displaySeatId(selected.id) }}</span>
                  <span v-if="selected.public" class="ml-1 text-xs text-slate-400">公益</span>
                </div>
                <span v-if="selectedHeld" class="rounded bg-rose-100 px-2 py-0.5 text-xs text-rose-700">已配給住戶</span>
                <span v-else-if="isLocked(selected.id)" class="rounded bg-slate-800 px-2 py-0.5 text-xs text-white">已鎖定</span>
                <span v-else class="rounded bg-sky-100 px-2 py-0.5 text-xs text-sky-700">空位</span>
              </div>
              <div v-if="selectedHeld" class="mt-2 rounded border border-slate-200 bg-slate-50 px-2 py-1.5 text-sm">
                <div><b>{{ selectedAssign.戶號 }}</b> · {{ bikeLabel(selectedAssign) }} · {{ selectedAssign.配位狀態 || '分配' }}</div>
                <div class="text-xs text-emerald-700">自行車免費，不用繳費</div>
                <div class="text-xs" :class="selectedAssign.簽約日期 ? 'text-teal-700' : 'text-slate-500'">
                  使用書{{ selectedAssign.簽約日期 ? `已簽（${signDay(selectedAssign.簽約日期)}）` : '未簽' }}（要改請到名冊頁）
                </div>
              </div>
              <p v-else-if="selected.public" class="mt-2 text-xs text-slate-500">公益位（114–118），由社宅單位自行安排。</p>
              <p class="mt-3 text-xs text-slate-400">
                自行車位在這頁只能看，不能指派、解除或換位。要鎖定／解除空位，請用下方「批次鎖定」並把車種選成自行車。
              </p>
            </template>
            <template v-else>
              <div class="flex items-center justify-between">
                <div class="font-semibold">
                  車位 <span class="font-mono text-blue-600">{{ selected.id }}</span>
                  <span class="ml-1 text-xs text-slate-400">{{ selected.type }}{{ selected.public ? '·公益' : '' }}</span>
                </div>
                <span
                  v-if="isLocked(selected.id)"
                  class="rounded bg-slate-800 px-2 py-0.5 text-xs text-white"
                >已鎖定</span>
                <span
                  v-else-if="selectedIsLottery"
                  class="rounded bg-rose-100 px-2 py-0.5 text-xs text-rose-700"
                >抽籤已分</span>
              </div>

              <div v-if="selectedHeld" class="mt-2 rounded border border-slate-200 bg-slate-50 px-2 py-1.5 text-sm">
                <div><b>{{ selectedAssign.戶號 }}</b> · <span class="font-mono">{{ selectedAssign.車號 }}</span> · {{ selectedAssign.配位狀態 || '分配' }}</div>
                <div class="text-xs" :class="selectedAssign.已繳費 ? 'text-emerald-700' : 'text-amber-700'">
                  {{ selectedAssign.已繳費 ? `已繳費${selectedAssign.繳費來源 ? '（' + selectedAssign.繳費來源 + '）' : ''}` : '未繳費' }}
                  <span v-if="selectedAssign.簽約期限" class="text-slate-500"> · 期限 {{ selectedAssign.簽約期限 }}</span>
                </div>
                <div class="text-xs" :class="selectedAssign.簽約日期 ? 'text-teal-700' : 'text-slate-500'">
                  使用書{{ selectedAssign.簽約日期 ? `已簽（${signDay(selectedAssign.簽約日期)}）` : '未簽' }}
                </div>
              </div>

              <label class="mt-3 block text-xs font-medium text-slate-600">車號（選填，留空＝純保留位）</label>
              <input
                v-model="form.車號"
                placeholder="例 ABC-1234"
                class="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm uppercase"
              />

              <div class="mt-3 grid grid-cols-2 gap-2">
                <div>
                  <label class="block text-xs font-medium text-slate-600">車種</label>
                  <select v-model="form.車種" class="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-sm" @change="onKindChange">
                    <option>一般</option>
                    <option>重機</option>
                  </select>
                </div>
                <div>
                  <label class="block text-xs font-medium text-slate-600">類型/狀態</label>
                  <select v-model="form.配位狀態" class="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 text-sm">
                    <option v-for="s in STATUS_OPTIONS" :key="s">{{ s }}</option>
                  </select>
                </div>
              </div>

              <div v-if="isHeavyForm" class="mt-3">
                <label class="block text-xs font-medium text-slate-600">相鄰大位（重機占兩格，須填車號）</label>
                <select v-model="form.配對車位" class="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm">
                  <option value="">請選擇</option>
                  <option v-for="id in partnerOptions" :key="id" :value="id">{{ id }}</option>
                </select>
                <p v-if="heavyHint" class="mt-1 text-xs text-rose-600">{{ heavyHint }}</p>
              </div>

              <label class="mt-3 flex items-center gap-2 text-sm text-slate-700">
                <input v-model="form.已繳費" type="checkbox" class="size-4" />
                已繳費
              </label>
              <label class="mt-2 flex flex-wrap items-center gap-2 text-sm text-slate-700" :class="form.車號.trim() ? '' : 'opacity-40'">
                <input v-model="formSigned" type="checkbox" class="size-4" :disabled="!form.車號.trim()" />
                已簽使用書
                <input v-if="formSigned" v-model="form.簽約日期" type="date" class="rounded border border-slate-300 px-1.5 py-0.5 text-xs" />
              </label>

              <p v-if="selected.public" class="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-800">
                ⚠️ <b>公益設施車位</b>——依辦法伍二（二）限<b>社會住宅承租戶</b>承租。指派非社宅戶時會再次確認。
              </p>
              <p v-if="selectedIsLottery" class="mt-2 rounded bg-amber-50 px-2 py-1 text-xs text-amber-700">
                此位為<b>抽籤分配</b>給 {{ selectedAssign.戶號 }}。櫃台收費可勾「已繳費」後按「更新指派」。
              </p>

              <div class="mt-4 flex gap-2">
                <button
                  class="flex-1 rounded bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
                  :disabled="saving || heavyBlocked"
                  @click="doAssign()"
                >{{ isLocked(selected.id) || selectedHeld ? '更新指派' : '指派並鎖定' }}</button>
                <button
                  v-if="isLocked(selected.id) || selectedIsLottery"
                  class="rounded border border-rose-300 px-3 py-2 text-sm text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                  :disabled="saving"
                  @click="doUnlock(selected.id)"
                >解除</button>
              </div>

              <div v-if="selectedHeld && selectedAssign.車種 !== '重機'" class="mt-4 border-t border-slate-200 pt-3">
                <div class="text-xs font-medium text-slate-600">換位（每次 100 元，先收費開收據）</div>
                <div class="mt-1 flex gap-2">
                  <input
                    v-model="moveTarget"
                    placeholder="新車位編號"
                    inputmode="numeric"
                    class="w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm"
                    @keyup.enter="doMove"
                  />
                  <button
                    class="shrink-0 rounded bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                    :disabled="saving || !moveTargetSeat || !!moveProblem"
                    @click="doMove"
                  >換位</button>
                </div>
                <p v-if="moveProblem" class="mt-1 text-xs text-rose-600">{{ moveProblem }}</p>
                <p v-else-if="moveTargetSeat" class="mt-1 text-xs text-slate-500">
                  {{ selected.id }}（{{ selected.type }}）→ {{ moveTargetSeat.id }}（{{ moveTargetSeat.type }}）；狀態與繳費照舊
                </p>
                <p class="mt-1 text-xs text-slate-400">兩戶互換：先把一戶換到空位，另一戶換進來，再換回去。</p>
              </div>
              <p v-else-if="selectedHeld" class="mt-3 text-xs text-slate-400">重機占兩格，換位請直接點新的大位重新指派（選相鄰大位）。</p>
            </template>
          </div>

          <!-- 批次鎖定／解除：動線/結構/整區保留 -->
          <div class="rounded-lg border border-rose-200 bg-rose-50/40 p-4">
            <div class="font-semibold text-rose-800">批次鎖定／解除（動線／結構／整區）</div>
            <p class="mt-1 text-xs text-slate-500">
              支援<b>範圍</b>：<code class="rounded bg-white px-1">423-438</code>；單號 <code class="rounded bg-white px-1">300 302</code>；混用皆可（逗號/空白/換行/、）。鎖定＝不給選；解除＝放回可選。
            </p>
            <div class="mt-2 flex items-center gap-2">
              <span class="text-xs font-medium text-slate-600">車種</span>
              <label
                v-for="k in [KIND.MOTOR, KIND.BIKE]"
                :key="k"
                class="cursor-pointer rounded border px-2 py-1 text-xs"
                :class="batchKind === k ? 'border-rose-500 bg-rose-100 font-semibold text-rose-800' : 'border-slate-300 bg-white text-slate-600'"
              >
                <input v-model="batchKind" type="radio" :value="k" class="hidden" />{{ k }}
              </label>
              <span class="text-xs text-slate-500">
                機車 1–655、自行車 1–164 <b class="text-rose-700">號碼會重複</b>，請先選對車種
              </span>
            </div>
            <textarea
              v-model="batchInput"
              rows="2"
              placeholder="例 423-438, 300 302, 477–488"
              class="mt-2 w-full rounded border border-slate-300 px-2 py-1.5 font-mono text-sm"
            ></textarea>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <button
                class="rounded bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50"
                :disabled="saving || !parsedValid.length"
                @click="runBatch('lock')"
              >批次鎖定</button>
              <button
                class="rounded border border-rose-400 px-3 py-1.5 text-sm font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
                :disabled="saving || !parsedValid.length"
                @click="runBatch('unlock')"
              >批次解除</button>
              <span v-if="parsedValid.length" class="text-xs text-slate-500">解析到 {{ parsedValid.length }} 格</span>
              <span v-if="batchMsg" class="text-xs text-slate-700">{{ batchMsg }}</span>
            </div>
          </div>

          <!-- 匯入社區幫繳費檔：把社區幫已繳的戶標進系統（批次解除未繳之前先做） -->
          <div class="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
            <div class="font-semibold text-emerald-800">匯入社區幫繳費檔</div>
            <p class="mt-1 text-xs text-emerald-700">
              社區幫「繳管理費 → 帳單列表」→ 清除條件 → 收費類別選該輪 →「下載檔案」，把檔案選進來。先看預覽，確認後才寫入；可重複匯入，已標過的不會重複。
            </p>
            <div class="mt-2 flex flex-wrap items-center gap-3 text-xs text-emerald-900">
              <label class="inline-flex items-center gap-1"><input v-model="payRound" type="radio" :value="1" class="size-3.5" />第一輪</label>
              <label class="inline-flex items-center gap-1"><input v-model="payRound" type="radio" :value="2" class="size-3.5" />第二輪</label>
              <input type="file" accept=".csv,text/csv" class="text-xs" @change="onPayFile" />
            </div>
            <p v-if="payErr" class="mt-2 text-xs text-rose-600">{{ payErr }}</p>
            <div v-if="payPreview" class="mt-2 space-y-1 rounded bg-white p-2 text-xs text-slate-700">
              <div class="text-slate-500">{{ payFileName }}・「{{ payCategory }}」帳單 {{ payPreview.帳單數 }} 張</div>
              <p v-if="!payPreview.帳單數" class="text-rose-600">
                檔案裡沒有「{{ payCategory }}」的帳單<template v-if="payPreview.other">（另一輪有 {{ payPreview.other }} 張，輪次選錯了？）</template>。
              </p>
              <template v-else>
                <div>
                  社區幫已繳 <b class="text-emerald-700">{{ payPreview.已繳戶號.length }}</b> 戶、未繳 <b>{{ payPreview.未繳戶號.length }}</b> 戶
                </div>
                <div>
                  → 這次會新標 <b class="text-emerald-700">{{ payPreview.willMark.length }}</b> 戶／{{ payPreview.willMarkCars }} 台<span v-if="payPreview.already.length" class="text-slate-500">；已標過 {{ payPreview.already.length }} 戶</span>
                </div>
                <div v-if="payPreview.部分繳.length" class="text-amber-700">⚠ 同戶多張部分未繳（不標，請人工看）：{{ payPreview.部分繳.join('、') }}</div>
                <div v-if="payPreview.略過.length" class="text-amber-700">
                  ⚠ 住戶地址對不到戶號 {{ payPreview.略過.length }} 列：{{ payPreview.略過.map((s) => s.帳單編號 + ' ' + s.原因).join('；') }}
                </div>
                <div v-if="payPreview.noSeat.length" class="text-amber-700">⚠ 社區幫有帳單、系統沒有配位的戶（帳單開錯或車位已解除？）：{{ payPreview.noSeat.join('、') }}</div>
                <div v-if="payPreview.noBill.length" class="text-amber-700">⚠ 系統有配位未繳、這份檔沒有帳單的戶（漏開帳單？）：{{ payPreview.noBill.join('、') }}</div>
                <button
                  class="mt-1 rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-40"
                  :disabled="saving || !payPreview.willMark.length"
                  @click="applyPaid"
                >
                  標記已繳費（{{ payPreview.willMark.length }} 戶）
                </button>
              </template>
            </div>
            <p v-if="payMsg" class="mt-2 text-xs text-slate-700">{{ payMsg }}</p>
          </div>

          <!-- 未繳費／逾期批次解除：12/11 繳費截止後釋出，第二輪才配得到 -->
          <div v-if="unpaid.length" class="rounded-lg border border-amber-200 bg-amber-50 p-4">
            <div class="font-semibold text-amber-800">未繳費 <span class="text-amber-600">({{ unpaid.length }} 台)</span></div>
            <p class="mt-1 text-xs text-amber-700">
              繳費截止後，勾選要釋出的車輛按「批次解除」：車位回到可配池，這些車列「視同放棄」，第二輪與各戶第 2 輛同一組重抽（2026-12-09 定）。
              解除無法復原，請先核對社區幫入帳。
            </p>
            <label class="mt-2 inline-flex items-center gap-1 text-xs text-amber-800">
              <input v-model="overdueOnly" type="checkbox" class="size-3.5" /> 只列簽約期限已過（今天 {{ todayStr }}）
            </label>
            <div class="mt-2 max-h-56 space-y-1 overflow-y-auto">
              <label v-for="a in unpaidShown" :key="a.車號" class="flex items-center gap-2 rounded bg-white px-2 py-1 text-xs">
                <input type="checkbox" class="size-3.5" :checked="unpaidPicked.has(a.車號)" @change="toggleUnpaid(a.車號)" />
                <span class="font-mono font-semibold">{{ displaySeatId(a.車位編號) }}</span>
                <span class="text-slate-600">{{ a.戶號 }}</span>
                <span class="font-mono text-slate-500">{{ a.車號 }}</span>
                <span v-if="a.配位狀態" class="text-slate-400">·{{ a.配位狀態 }}</span>
                <span class="ml-auto" :class="isOverdue(a) ? 'text-rose-600' : 'text-slate-400'">{{ a.簽約期限 ? '期限 ' + a.簽約期限 : '無期限' }}</span>
              </label>
              <p v-if="!unpaidShown.length" class="text-xs text-slate-500">沒有符合的車輛。</p>
            </div>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <button class="rounded border border-amber-400 px-2 py-1 text-xs text-amber-800 hover:bg-amber-100" @click="pickAllUnpaid">全選列出的</button>
              <button class="rounded border border-slate-300 px-2 py-1 text-xs text-slate-600 hover:bg-slate-100" @click="clearUnpaid">清除勾選</button>
              <button
                class="rounded bg-rose-600 px-3 py-1 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-40"
                :disabled="saving || !unpaidPicked.size"
                @click="releaseUnpaid"
              >
                批次解除選取（{{ unpaidPicked.size }}）
              </button>
            </div>
            <p v-if="releaseMsg" class="mt-2 text-xs text-slate-700">{{ releaseMsg }}</p>
          </div>

          <!-- 已指派清單 -->
          <div class="rounded-lg border border-slate-200 bg-white p-4">
            <div class="font-semibold">已佔用 <span class="text-slate-400">(鎖定 {{ lockedIds.length }} · 抽籤 {{ lotteryCount }})</span></div>
            <div v-if="assignments.length" class="mt-3 space-y-1.5">
              <div
                v-for="a in [...assignments].sort((x, y) => compareSeatId(x.車位編號, y.車位編號))"
                :key="a.車位編號"
                class="flex items-center justify-between rounded bg-slate-50 px-2 py-1 text-xs"
              >
                <button class="text-left hover:underline" @click="selectSeat(mapSeats.find((s) => String(s.id) === String(a.車位編號)) || { id: a.車位編號 })">
                  <span class="font-mono font-semibold" :class="a.車號 ? 'text-rose-600' : 'text-slate-900'">{{ displaySeatId(a.車位編號) }}</span>
                  <span v-if="String(a.車位編號).startsWith('B')" class="ml-1 rounded bg-sky-100 px-1 text-[10px] text-sky-700">自行車</span>
                  <span v-if="!a.locked" class="ml-1 text-rose-600">抽</span>
                  <span v-if="a.戶號" class="ml-1 text-slate-600">{{ a.戶號 }}</span>
                  <span v-if="a.車號" class="ml-1 font-mono text-slate-400">{{ isBikeRow(a) ? bikeLabel(a) : a.車號 }}</span>
                  <span v-if="a.配位狀態" class="ml-1 text-slate-400">·{{ a.配位狀態 }}</span>
                  <span v-if="a.已繳費" class="ml-1 text-emerald-600" :title="a.繳費來源 || ''">✓繳<template v-if="a.繳費來源">·{{ a.繳費來源 }}</template></span>
                  <span v-else-if="a.車號 && !isBikeRow(a)" class="ml-1 text-amber-500">未繳</span>
                  <span v-if="a.簽約日期" class="ml-1 text-teal-600">✓簽 {{ signDay(a.簽約日期) }}</span>
                </button>
                <button v-if="a.locked" class="text-slate-400 hover:text-rose-600" @click="doUnlock(a.車位編號)">✕</button>
              </div>
            </div>
            <p v-else class="mt-3 text-sm text-slate-400">尚無鎖定。</p>
          </div>
        </aside>
      </div>
    </template>
  </section>
</template>
