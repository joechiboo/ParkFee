<script setup>
import { ref, computed, onMounted, watch } from 'vue'
import { distribute, VIA } from '../lottery/distribute.js'
import { distributeBikes, BIKE_VIA } from '../lottery/distribute-bikes.js'
import { motorSeats, bikeSeats } from '../map/seats.js'
import { displaySeatId, displaySeatIds } from '../map/seat-id.js'
import { buildRoster, REGISTRATION_COLUMNS } from '../data/registry.js'
import { toCSV } from '../data/csv.js'
import { importedRoster, importInfo, setImportedRoster } from '../store/roster.js'
import { mergedResultCSV, mergedResultRows } from '../export/result.js'
import { sampleRoster } from '../data/sample.js'
import { lockedSeats, refreshLocked } from '../store/locked.js'
import { publishResult, listRoster } from '../store/db.js'
import { sessionHousehold, adminAuth } from '../store/session.js'
import { isAdmin } from '../store/roles.js'

// ── 資料：示範用 20 戶樣本（正式版改接 Supabase 全名冊 → buildRoster → distribute）──
const seats = motorSeats() // 含公益位（社宅戶用，引擎內分流）；抽籤時再扣掉鎖定（lockedSeats，物業維護頁設定）
onMounted(refreshLocked) // 載入雲端最新鎖定
// 模擬規模（2026-08-17 決議）：277 戶 ≈ 401 台，貼近實際使用 ~400、供每月抽籤演練。
const SAMPLE_N = 277
// 志願池：全場大/小位（排除公益）；社宅戶志願另指公益位。志願用確定性散佈，仍有重疊 → 看得到落選/電腦選號。
const wishPool = seats
  .filter((s) => !s.public && (s.type === '大' || s.type === '小'))
  .map((s) => String(s.id))
const publicPool = seats.filter((s) => s.public).map((s) => String(s.id))

function buildSampleRegs() {
  const { entries } = buildRoster(sampleRoster(SAMPLE_N))
  const byHouse = new Map()
  let k = 0
  for (const e of entries) {
    if (!byHouse.has(e.戶號)) {
      const pool = e.社宅 === 'Y' ? publicPool : wishPool
      const w = []
      for (let j = 0; j < 8; j++) w.push(pool[(k * 37 + j * 53) % pool.length])
      byHouse.set(e.戶號, [...new Set(w)])
      k++
    }
  }
  return entries.map((e) => ({ ...e, 車位志願: byHouse.get(e.戶號) }))
}
const sampleRegs = buildSampleRegs()
// 名冊：dev 匯入真實名冊則用它，否則用範例 demo（鄰居可試跑看演算法）。
const usingImport = computed(() => !!importedRoster.value)
const registrations = computed(() => importedRoster.value ?? sampleRegs)
const source = computed(() => (usingImport.value ? importInfo.value || '匯入名冊' : `${SAMPLE_N} 戶樣本`))
const houseCount = computed(() => new Set(registrations.value.map((r) => r.戶號)).size)

// ── 從 Supabase 直接載入真實名冊（管理員）──
// 原本只能「export-roster.mjs 產 CSV → /dev 匯入」兩步，且需 service_role（不該帶出門）。
// 這裡走 list-roster Edge Function，管理員密碼即可 → 12/1 當天物業自己按一顆鈕就行。
const loadingRoster = ref(false)
const rosterErr = ref('')
// 本次載入的原始名冊列（存證＋重跑用，2026-11-27）：雲端名冊會在發佈後帶著結果，
// 發佈後要重來或事後驗算，必須用「抽籤前」這一份；/dev「④ 匯入真實名冊」可原樣匯回。
const loadedRows = ref(null)
const loadedAt = ref(null)
async function loadFromCloud() {
  rosterErr.value = ''
  loadingRoster.value = true
  try {
    const { rows, 戶數, 台數 } = await listRoster(adminAuth())
    if (!rows?.length) {
      rosterErr.value = '目前沒有任何登記資料'
      return
    }
    const { entries, invalid, conflicts } = buildRoster(rows)
    loadedRows.value = rows
    loadedAt.value = new Date()
    setImportedRoster(
      entries,
      `線上即時名冊 · ${戶數} 戶 / ${台數} 台` +
        (invalid.length ? ` · ⚠️ ${invalid.length} 筆無效` : '') +
        (conflicts.length ? ` · ⚠️ ${conflicts.length} 筆衝突` : ''),
    )
    result.value = null // 換名冊 → 先前結果作廢，避免對照到舊資料
    bikeResult.value = null
  } catch (e) {
    rosterErr.value = e?.message || '載入失敗（需管理員登入）'
  } finally {
    loadingRoster.value = false
  }
}

// 下載本次名冊 CSV（欄位同 export-roster.mjs，可在 /dev 匯回）。檔名帶載入時間，與抽籤紀錄的執行時間對照。
const ROSTER_DL_COLUMNS = [...REGISTRATION_COLUMNS, '車位編號', '已繳費', '配位狀態']
function downloadRoster() {
  if (!loadedRows.value) return
  const t = loadedAt.value || new Date()
  const p = (n) => String(n).padStart(2, '0')
  const stamp = `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}`
  const blob = new Blob(['﻿' + toCSV(loadedRows.value, ROSTER_DL_COLUMNS)], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = `抽籤名冊-${stamp}.csv`
  a.click()
  URL.revokeObjectURL(a.href)
}

// ── 抽籤狀態 ──
const seed = ref('2027樂菲莊園機車車位抽籤')
// 兩輪抽籤、兩輪收費（2026-11-05）：'all'＝一次跑完（每月演練、demo）；
// '1'＝12/1 第一輪只抽每戶第 1 輛一般機車；'2'＝12/15 第二輪：第 1 輛落空者電腦補位 → 第 2 輛起 → 重機 → 工作人員。
// 第二輪名冊要用第一輪發佈後重新匯出的（中籤者帶車位編號走 preset），發佈走 merge 不清第一輪。
const stage = ref('all')
const seqStart = ref(0) // 第二輪：順序號接續第一輪最後一號（第一輪結果 summary.順序號迄）
const bikeSeqStart = ref(0) // 第二輪：自行車順序號接續第一輪最後一號（自行車與機車各有一套順序號）
// 第二輪：第 2 輛起的電腦補位先取小位。tower-priority 只排了大位，不開的話 400 台名冊演練重機只配到 1/18
// （2026-11-03 scripts/simulate-two-stage.mjs）；開了 17/18、一般機車仍全部有位。待管委會定，先預設開。
const extraSmallFirst = ref(true)
// 第二輪只抽住戶的一般機車，重機與工作人員另排一梯（2026-12-15 使用者定）。預設開。
const residentsOnly = ref(true)
const result = ref(null)
// 自行車另跑一支引擎（辦法伍三：直接抽車位、不填志願）。刻意不與機車合併，
// 讓 12/1 機車抽籤的程式路徑完全不受自行車影響 —— 見 distribute-bikes.js 檔頭。
const bikeResult = ref(null)
const history = ref([])

function run() {
  const runAt = new Date().toISOString()
  const r = distribute({
    registrations: registrations.value,
    seats: seats.filter((s) => !lockedSeats.value.has(String(s.id))), // 扣掉鎖定車位
    seed: seed.value || 'parkfee',
    runAt,
    stage: stage.value,
    seqStart: stage.value === '2' ? Number(seqStart.value) || 0 : 0,
    extraSmallFirst: stage.value === '2' && extraSmallFirst.value,
    residentsOnly: stage.value === '2' && residentsOnly.value,
  })
  result.value = r
  // 種子由同一個輸入衍生 → 一組種子可重現兩邊，但兩邊的亂數流互不干擾。
  // 自行車比照機車分兩輪（2026-11-24）：第一輪只抽每戶第 1 輛，第 2 輛起列「待第二輪」；
  // 第二輪用重新匯出的名冊（第一輪抽中者帶車位編號＝免抽），順序號另外接續（自行車有自己的順序號）。
  bikeResult.value = distributeBikes({
    registrations: registrations.value,
    seats: bikeSeats().filter((s) => !lockedSeats.value.has(String(s.id))),
    seed: (seed.value || 'parkfee') + '｜自行車',
    runAt,
    stage: stage.value,
    seqStart: stage.value === '2' ? Number(bikeSeqStart.value) || 0 : 0,
  })
  history.value.unshift({
    seed: r.seed,
    seedHash: r.seedHash,
    runAt: r.runAt,
    assigned: r.summary.assigned,
    lost: r.summary.落選,
  })
  // 寫給 demo/result.html（配位結果地圖）讀：同網域 localStorage、資料不出瀏覽器。
  try {
    localStorage.setItem(
      'parkfee_alloc_result_v1',
      JSON.stringify({ seed: r.seed, runAt: r.runAt, summary: r.summary, assigned: r.assigned, 落選: r.落選 }),
    )
  } catch {
    /* 空間不足等就略過，不影響抽籤 */
  }
}
const resultMapUrl = import.meta.env.BASE_URL + 'demo/result.html'

// 戶號顯示開關（2026-10-14 經理：戶號非個資、可公開；使用者定：預設仍隱藏、可點開、重整即復原）。
//   連動：機車各表加戶號欄、公告版 CSV 帶戶號欄、demo/result.html 點格子顯示戶號（經 localStorage 旗標）。
const SHOW_HH_KEY = 'parkfee_show_household_v1'
const showHousehold = ref(false)
watch(
  showHousehold,
  (v) => {
    try {
      localStorage.setItem(SHOW_HH_KEY, v ? '1' : '0')
    } catch {
      /* 寫不進就算了，地圖頁維持隱藏 */
    }
  },
  { immediate: true }, // 進頁即寫 0：確保地圖頁不會沿用上次殘留的「顯示」
)
function redraw() {
  // 重抽＝換新種子重跑（結果不同、仍可重現）。監察用：歷次種子/時間都留存於下方紀錄。
  seed.value = '重抽-' + new Date().toISOString().slice(0, 19).replace('T', ' ')
  run()
}

const fmtTime = (iso) => (iso ? iso.slice(0, 19).replace('T', ' ') : '')

// 配位結果分兩組：
//   抽籤分發＝真的抽順序號的一般機車，依輪次→順序號排序 = 主結果。
//   免抽已定＝志願小位 / 無障礙（登記時已選位繳費、抽籤前確定），另列、不混入。
const lotteryRows = computed(() =>
  (result.value?.assigned ?? [])
    .filter((a) => a.配位方式 === VIA.WISH)
    .sort((x, y) => x.輪次 - y.輪次 || (x.順序號 ?? 0) - (y.順序號 ?? 0)),
)
const presetRows = computed(() =>
  (result.value?.assigned ?? []).filter((a) => a.配位方式 !== VIA.WISH && a.配位方式 !== VIA.COMPUTER),
)
// 電腦選位：志願落空+勾電腦選號者，系統自動配本棟靠電梯剩位。另列、依順序號。
const computerRows = computed(() =>
  (result.value?.assigned ?? [])
    .filter((a) => a.配位方式 === VIA.COMPUTER)
    .sort((x, y) => (x.順序號 ?? 0) - (y.順序號 ?? 0)),
)
// 自行車：抽籤配出的依順序號排；物業指派的另列。落選者順序號即候補序。
const bikeRows = computed(() =>
  (bikeResult.value?.assigned ?? [])
    .filter((a) => a.配位方式 === BIKE_VIA.DRAW)
    .sort((x, y) => x.輪次 - y.輪次 || (x.順序號 ?? 0) - (y.順序號 ?? 0)),
)
const bikePresetRows = computed(() =>
  (bikeResult.value?.assigned ?? []).filter((a) => a.配位方式 === BIKE_VIA.PRESET),
)
const bikeLostRows = computed(() =>
  (bikeResult.value?.落選 ?? []).slice().sort((x, y) => (x.順序號 ?? 0) - (y.順序號 ?? 0)),
)

// 下載配位結果 CSV（公告日 → 簽約期限=公告+10；加 BOM 供 Excel 中文正確）。
const announceDate = ref('')
// 簽約期限直接指定：填了就以這個為準。第一輪 12/11（經理 11/27 改）、第二輪 12/26（原 12/25＝公告日+10，2026-12-15 改）。
const signDeadlineOverride = ref('')

// 發佈結果（回填 vehicle）＝寫真實資料 → 只有管理員看得到此鈕，後端再驗 ADMIN_PASSWORD。
const admin = computed(() => isAdmin(sessionHousehold.value))
const publishing = ref(false)
const publishMsg = ref('')
async function publishToBackend() {
  if (!result.value) return
  publishMsg.value = ''
  publishing.value = true
  try {
    // 第二輪：只寫入本輪新配的（輪次 0＝第一輪帶進來的 preset 不重送），後端 merge 不清空 → 第一輪結果不動。
    const merge = result.value.stage === 2
    const fresh = (r) => (merge && r ? { ...r, assigned: r.assigned.filter((a) => a.輪次 !== 0) } : r)
    const rows = mergedResultRows([fresh(result.value), fresh(bikeResult.value)], { 公告日: announceDate.value, 簽約期限: signDeadlineOverride.value })
    const { updated, notFound = [] } = await publishResult({ rows, merge, ...adminAuth() })
    const total = rows.filter((r) => r.車號).length
    if (notFound.length) {
      const show = notFound.slice(0, 10).join('、') + (notFound.length > 10 ? ` …等 ${notFound.length} 筆` : '')
      publishMsg.value = `⚠️ 已發佈 ${updated}/${total} 筆；${notFound.length} 筆車號未在系統登記、未寫入：${show}（多半是匯入了非本資料庫的名冊）`
    } else {
      publishMsg.value = `✓ 已發佈 ${updated}/${total} 筆，住戶登入即可看自己的結果`
    }
  } catch (e) {
    publishMsg.value = e?.message || '發佈失敗'
  } finally {
    publishing.value = false
  }
}
function downloadResultCSV(pub = true) {
  // 公告版（預設）＝無戶號，對外公告用；「顯示戶號」開關打開時公告版也帶戶號欄。
  // 完整版＝含戶號＋工作人員列，僅物業內部（管理員鈕），不受開關影響。
  if (!result.value) return
  const withHH = showHousehold.value
  // 第二輪的公告版只列本輪新配（輪次 0＝第一輪帶進來的已配位，比照發佈不重送），否則第二輪公告會把第一輪的人重貼一次（2026-11-26）。
  // 完整版照舊全列：出帳腳本會自己排除第一輪已出帳的車。
  const fresh = (r) => (pub && result.value.stage === 2 && r ? { ...r, assigned: r.assigned.filter((a) => a.輪次 !== 0) } : r)
  const csv =
    '﻿' +
    mergedResultCSV([fresh(result.value), fresh(bikeResult.value)], { 公告日: announceDate.value, 簽約期限: signDeadlineOverride.value, 公開版: pub, 含戶號: withHH })
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  const tag = pub ? (withHH ? '公告版含戶號' : '公告版') : '完整版含戶號'
  a.download = `配位結果-${tag}-${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}
</script>

<template>
  <section class="mx-auto max-w-5xl">
    <h1 class="text-2xl font-bold">抽籤配位</h1>
    <p class="mt-1 text-sm text-slate-500">
      電腦以固定種子抽「順序號」→ 依各戶車位志願序統一分發（同種子可重現、供監察）。
      名冊來源：<b>{{ source }}</b>（{{ houseCount }} 戶）。
    </p>

    <p v-if="!usingImport" class="mt-2 flex flex-wrap items-center gap-2 rounded bg-sky-50 px-3 py-1.5 text-xs text-sky-700">
      <span>🎲 目前是<b>範例 demo</b>（{{ SAMPLE_N }} 戶樣本）— 任何人可試跑看演算法。</span>
      <button
        v-if="admin"
        class="rounded bg-sky-700 px-2.5 py-1 font-medium text-white hover:bg-sky-800 disabled:opacity-50"
        :disabled="loadingRoster"
        @click="loadFromCloud"
      >{{ loadingRoster ? '載入中…' : '⬇ 載入真實名冊' }}</button>
      <span v-else>抽籤日請以<b>管理員</b>登入後載入真實名冊。</span>
    </p>
    <p v-if="rosterErr" class="mt-1 rounded bg-rose-50 px-3 py-1.5 text-xs text-rose-700">{{ rosterErr }}</p>
    <p v-else class="mt-2 flex flex-wrap items-center gap-2 rounded bg-emerald-50 px-3 py-1.5 text-xs text-emerald-700">
      <span>✓ 已載入<b>匯入名冊</b>，可執行正式抽籤與發佈。</span>
      <button
        v-if="loadedRows"
        class="rounded bg-emerald-700 px-2.5 py-1 font-medium text-white hover:bg-emerald-800"
        @click="downloadRoster"
      >⬇ 下載本次名冊（存證，抽籤前先按）</button>
      <span v-if="loadedRows" class="text-emerald-800">發佈後雲端名冊會帶著結果；要重來或事後驗算都要用這一份（/dev「④ 匯入真實名冊」可匯回）。</span>
    </p>

    <!-- 配位規則說明（可摺疊） -->
    <details open class="mt-3 rounded-lg border border-slate-200 bg-white p-3 text-sm">
      <summary class="cursor-pointer font-medium text-slate-700">配位規則說明（填志願 + 統一分發）· 點箭頭收合</summary>
      <div class="mt-2 space-y-1.5 text-slate-600">
        <p>採「<b>填志願 + 統一分發</b>」（非隨機抽號碼）：電腦以固定種子抽<b>順序號</b>，依序號由小到大逐戶，分到「該戶志願中、目前仍剩的<b>最高志願</b>」。</p>
        <ul class="ml-4 list-disc space-y-1">
          <li><b>無障礙位</b>：不抽籤。限持有身心障礙者專用機車之住戶申請，管理中心核驗證明後於維護頁指派（列「免抽已定」）；勾了申請但未核驗者照一般抽籤。</li>
          <li><b>Round 1 一戶一位</b>：志願小位者免抽、依登記序選小位；其餘第 1 輛抽順序號、依志願分發 → <b>保障每戶第 1 輛一位</b>。</li>
          <li><b>Round 2＋ 第二輛起</b>：用前輪剩餘車位依序取志願；耗盡則落選。</li>
        </ul>
        <p><b>重機</b>只登記、<b>不參與抽籤</b>，列「待安排」、不算落選；所有非重機車位確定後，若有多餘機車位再行安排，一台占<b>相鄰兩個大位</b>（不含小位、不得用無障礙位）。<b>社宅戶</b>只配<b>公益位</b>（一般戶反之不配公益位）。<b>志願全落空者</b>：勾「<b>電腦選號</b>」→ 系統自動配<b>本棟靠電梯剩位</b>（引擎內、可重現）；沒勾 → 列「落選名單」交物業第二階段（候補）。</p>
        <p><b>兩輪抽籤</b>（2026-11-05 定：兩輪分開收費，抽中才繳）：<b>12/1 第一輪</b>只抽每戶第 1 輛一般機車，第 2 輛起與工作人員列「待第二輪」、不算落選；<b>12/15 第二輪</b>用第一輪發佈後重新匯出的名冊（中籤者帶車位編號＝免抽），依序：第 1 輛落空者電腦補位 → 第 2 輛與<b>第一輪放棄重抽者</b>同一組抽順序號、依志願取位、落空者一律電腦補位 → 第 3 輛起 → 重機取相鄰兩大位 → 工作人員。第一輪中籤但逾期未完成繳費／簽署、已在維護頁批次解除的車，回到第二輪重抽，與第 2 輛機會相同（2026-12-09 定，原為不再分配）。第二輪發佈只寫入本輪新配的，不動第一輪。<b>自行車</b>比照分兩輪（2026-11-24 定）：12/1 只抽每戶第 1 輛，第 2 輛起列「待第二輪」；12/15 用剩餘車位依第 2、3、4 輛的順序抽，抽完仍不足者列候補。</p>
        <p class="text-slate-500">固定種子 → 結果可重現；種子／時間／各輪過程全留存供監察。重抽＝換新種子重跑，歷次紀錄保留。</p>
      </div>
    </details>

    <!-- 控制列 -->
    <div class="mt-4 flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-white p-4">
      <fieldset class="w-full rounded border border-slate-200 bg-slate-50 px-3 py-2 text-sm">
        <legend class="px-1 text-xs font-medium text-slate-600">抽籤輪次</legend>
        <div class="flex flex-wrap gap-x-4 gap-y-1">
          <label class="inline-flex items-center gap-1"><input v-model="stage" type="radio" value="all" /> 一次跑完（每月演練）</label>
          <label class="inline-flex items-center gap-1"><input v-model="stage" type="radio" value="1" /> 第一輪 12/1：只抽每戶第 1 輛一般機車、第 1 輛自行車</label>
          <label class="inline-flex items-center gap-1"><input v-model="stage" type="radio" value="2" /> 第二輪 12/15：補位 → 第 2 輛＋第一輪放棄重抽 → 第 3 輛起 → 重機 → 工作人員；自行車第 2 輛起</label>
        </div>
        <div v-if="stage === '2'" class="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
          <label class="inline-flex items-center gap-1">順序號接續 <input v-model.number="seqStart" type="number" min="0" class="w-16 rounded border border-slate-300 px-1 py-0.5" /> 號之後</label>
          <label class="inline-flex items-center gap-1">自行車順序號接續 <input v-model.number="bikeSeqStart" type="number" min="0" class="w-16 rounded border border-slate-300 px-1 py-0.5" /> 號之後</label>
          <label class="inline-flex items-center gap-1 font-medium text-slate-800"><input v-model="residentsOnly" type="checkbox" /> 只抽住戶（重機與工作人員另排一梯，本輪列待安排）</label>
          <label class="inline-flex items-center gap-1"><input v-model="extraSmallFirst" type="checkbox" /> 第 2 輛起補位先取小位（把相鄰大位留給重機；關掉則重機幾乎排不到）</label>
          <span>請先到維護頁「未繳費」解除第一輪逾期者，再重新匯出名冊（中籤者帶車位編號＝免抽；被解除的視同放棄者回來重抽，與第 2 輛同一組）；發佈只寫入本輪新配的，不動第一輪。</span>
        </div>
      </fieldset>
      <label class="block grow">
        <span class="text-sm font-medium text-slate-700">亂數種子（公開、可重現）</span>
        <input
          v-model="seed"
          type="text"
          class="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none"
        />
      </label>
      <button class="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700" @click="run">
        執行抽籤
      </button>
      <button
        class="rounded border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-100"
        :disabled="!result"
        @click="redraw"
      >
        🎲 重抽（新種子）
      </button>
    </div>

    <div v-if="result" class="mt-5 space-y-5">
      <!-- 摘要 -->
      <div class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div class="rounded-lg border border-slate-200 bg-white p-3">
          <div class="text-xs text-slate-500">登記</div>
          <div class="text-xl font-semibold">{{ result.summary.registrations }}</div>
        </div>
        <div class="rounded-lg border border-emerald-200 bg-emerald-50 p-3">
          <div class="text-xs text-emerald-700">已配位</div>
          <div class="text-xl font-semibold text-emerald-800">{{ result.summary.assigned }}</div>
        </div>
        <div class="rounded-lg border border-rose-200 bg-rose-50 p-3">
          <div class="text-xs text-rose-700">落選（待物業補位/候補）</div>
          <div class="text-xl font-semibold text-rose-800">{{ result.summary.落選 }}</div>
        </div>
        <div v-if="result.summary.待安排 - result.summary.待第二輪 - result.summary.未繳費 > 0" class="rounded-lg border border-sky-200 bg-sky-50 p-3">
          <div class="text-xs text-sky-700">重機／工作人員待安排（本輪不抽）</div>
          <div class="text-xl font-semibold text-sky-800">{{ result.summary.待安排 - result.summary.待第二輪 - result.summary.未繳費 }}</div>
        </div>
        <div v-if="result.summary.待第二輪" class="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <div class="text-xs text-slate-600">待第二輪（12/15 再分配）</div>
          <div class="text-xl font-semibold text-slate-800">{{ result.summary.待第二輪 }}</div>
        </div>
        <div v-if="result.summary.放棄重抽" class="rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div class="text-xs text-amber-700">第一輪放棄、本輪重抽（與第 2 輛同組）</div>
          <div class="text-xl font-semibold text-amber-800">{{ result.summary.放棄重抽 }}</div>
        </div>
        <div class="rounded-lg border border-slate-200 bg-white p-3">
          <div class="text-xs text-slate-500">剩餘車位</div>
          <div class="text-xl font-semibold">{{ result.summary.remaining }}</div>
        </div>
      </div>

      <!-- 戶號顯示開關：預設隱藏；打開後各表加戶號欄、公告版 CSV 帶戶號、地圖頁點格子顯示戶號 -->
      <label class="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 text-sm text-amber-900">
        <input v-model="showHousehold" type="checkbox" class="h-4 w-4 accent-amber-600" />
        <span class="font-medium">顯示戶號</span>
        <span class="text-xs text-amber-800">預設隱藏；打開後各表、公告版 CSV、地圖頁都會帶戶號。重新整理即恢復隱藏。</span>
      </label>

      <!-- 稽核資訊 -->
      <div class="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
        種子 <b class="font-mono">{{ result.seed }}</b> · hash <span class="font-mono">{{ result.seedHash }}</span>
        · 執行時間 {{ fmtTime(result.runAt) }} · 同種子重跑結果一致（可驗算）
      </div>

      <!-- 下載結果 CSV（含應繳/狀態/簽約期限） -->
      <div class="flex flex-wrap items-end gap-3 rounded-lg border border-slate-200 bg-white p-4">
        <label class="block">
          <span class="text-sm font-medium text-slate-700">公告日（→ 簽約期限＝公告+10）</span>
          <input
            v-model="announceDate"
            type="date"
            class="mt-1 rounded border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none"
          />
        </label>
        <label class="block">
          <span class="text-sm font-medium text-slate-700">簽約期限（填了就以此為準；第一輪 12/11、第二輪 12/26）</span>
          <input
            v-model="signDeadlineOverride"
            type="date"
            class="mt-1 rounded border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none"
          />
        </label>
        <button
          class="rounded bg-emerald-600 px-4 py-2 text-sm font-medium text-white hover:bg-emerald-700"
          @click="downloadResultCSV(true)"
        >
          ⬇ 公告版 CSV（車號×車位{{ showHousehold ? '，含戶號' : '，無戶號' }}）
        </button>
        <button
          v-if="admin"
          class="rounded border border-emerald-500 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50"
          @click="downloadResultCSV(false)"
        >
          ⬇ 完整版（含戶號·物業）
        </button>
        <a
          :href="resultMapUrl"
          target="_blank"
          class="rounded border border-sky-400 px-4 py-2 text-sm font-medium text-sky-700 hover:bg-sky-50"
        >🗺 地圖看結果</a>
        <button
          v-if="admin"
          class="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
          :disabled="publishing"
          @click="publishToBackend"
        >
          {{ publishing ? '發佈中…' : '📢 發佈結果（住戶可查）' }}
        </button>
        <span class="text-xs text-slate-500">CSV：交住戶/存檔/公告。發佈：住戶登入即可看到自己的車位。</span>
        <span v-if="publishMsg" class="w-full text-sm" :class="publishMsg.startsWith('✓') ? 'text-emerald-600' : 'text-rose-600'">{{ publishMsg }}</span>
      </div>

      <!-- 配位結果（抽籤分發，依順序號排序） -->
      <div>
        <div class="mb-2 text-sm font-medium text-slate-700">配位結果 · 抽籤分發（{{ lotteryRows.length }}）— 依輪次／順序號</div>
        <div class="overflow-x-auto rounded-lg border border-slate-200">
          <table class="w-full text-sm">
            <thead class="bg-slate-50 text-slate-500">
              <tr>
                <th class="px-3 py-2 text-left font-medium">順序號</th>
                <th class="px-3 py-2 text-left font-medium">輪次</th>
                <th v-if="showHousehold" class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">車種</th>
                <th class="px-3 py-2 text-left font-medium">第幾輛</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">類型</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(a, i) in lotteryRows" :key="i" class="border-t border-slate-100">
                <td class="px-3 py-1.5 font-semibold">{{ a.順序號 ?? '—' }}</td>
                <td class="px-3 py-1.5">{{ a.輪次 }}</td>
                <td v-if="showHousehold" class="px-3 py-1.5 font-mono text-xs">{{ a.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ a.車號 }}</td>
                <td class="px-3 py-1.5">{{ a.車種 }}</td>
                <td class="px-3 py-1.5">{{ a.第幾輛 }}</td>
                <td class="px-3 py-1.5 font-mono">{{ displaySeatIds(a.車位編號) }}</td>
                <td class="px-3 py-1.5">{{ a.車位類型 }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 電腦選位：志願落空且勾電腦選號者，系統自動配本棟靠電梯剩位 -->
      <details v-if="computerRows.length" open class="rounded-lg border border-sky-200 bg-sky-50/40 p-3">
        <summary class="cursor-pointer text-sm font-medium text-sky-800">
          電腦選位（{{ computerRows.length }}）— 志願落空＋勾電腦選號，自動配本棟靠電梯剩位
        </summary>
        <div class="mt-2 overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-white text-slate-500">
              <tr>
                <th class="px-3 py-2 text-left font-medium">順序號</th>
                <th v-if="showHousehold" class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">車種</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">類型</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(a, i) in computerRows" :key="i" class="border-t border-sky-100">
                <td class="px-3 py-1.5 font-semibold">{{ a.順序號 ?? '—' }}</td>
                <td v-if="showHousehold" class="px-3 py-1.5 font-mono text-xs">{{ a.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ a.車號 }}</td>
                <td class="px-3 py-1.5">{{ a.車種 }}</td>
                <td class="px-3 py-1.5 font-mono">{{ displaySeatIds(a.車位編號) }}</td>
                <td class="px-3 py-1.5">{{ a.車位類型 }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>

      <!-- 免抽已定：志願小位 / 無障礙（抽籤前確定、不參與抽籤） -->
      <details v-if="presetRows.length" class="rounded-lg border border-slate-200 bg-white p-3">
        <summary class="cursor-pointer text-sm font-medium text-slate-700">
          免抽已定（{{ presetRows.length }}）— 物業指派／志願小位／無障礙，抽籤前確定、不參與抽籤
        </summary>
        <div class="mt-2 overflow-x-auto">
          <table class="w-full text-sm">
            <thead class="bg-slate-50 text-slate-500">
              <tr>
                <th v-if="showHousehold" class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">類型</th>
                <th class="px-3 py-2 text-left font-medium">方式</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(a, i) in presetRows" :key="i" class="border-t border-slate-100">
                <td v-if="showHousehold" class="px-3 py-1.5 font-mono text-xs">{{ a.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ a.車號 }}</td>
                <td class="px-3 py-1.5 font-mono">{{ displaySeatIds(a.車位編號) }}</td>
                <td class="px-3 py-1.5">{{ a.車位類型 }}</td>
                <td class="px-3 py-1.5">{{ a.配位方式 }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>

      <!-- 自行車：另一支引擎（辦法伍三：直接抽車位號碼、不填志願），與機車完全分開 -->
      <details v-if="bikeResult" open class="rounded-lg border border-orange-200 bg-orange-50/40 p-3">
        <summary class="cursor-pointer text-sm font-medium text-orange-800">
          自行車（配出 {{ bikeResult.summary.assigned }} / 登記 {{ bikeResult.summary.registrations }}
          / 候補 {{ bikeResult.summary.落選 }}<template v-if="bikeResult.summary.待第二輪"> / 待第二輪 {{ bikeResult.summary.待第二輪 }}</template>）— 依辦法伍三直接抽車位號碼，不排志願；順序號到 {{ bikeResult.summary.順序號迄 }} 號
        </summary>

        <p class="mt-2 text-xs text-orange-900">
          自行車免費（辦法柒二）、社宅戶限公益位 114–118；車位編號已剝掉系統前綴，與地面漆的數字一致。
        </p>

        <div v-if="bikeRows.length" class="mt-2 overflow-x-auto">
          <div class="mb-1 text-xs font-medium text-orange-800">抽籤配出（{{ bikeRows.length }}）— 依輪次／順序號</div>
          <table class="w-full text-sm">
            <thead class="bg-orange-100/60 text-orange-700">
              <tr>
                <th class="px-3 py-2 text-left font-medium">輪次</th>
                <th class="px-3 py-2 text-left font-medium">順序號</th>
                <th class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">特徵</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(a, i) in bikeRows" :key="i" class="border-t border-orange-100">
                <td class="px-3 py-1.5">第 {{ a.輪次 }} 輛</td>
                <td class="px-3 py-1.5 font-mono">{{ a.順序號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ a.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono">{{ displaySeatId(a.車位編號) }}</td>
                <td class="px-3 py-1.5 text-xs text-slate-600">{{ a.特徵 }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="bikePresetRows.length" class="mt-3 overflow-x-auto">
          <div class="mb-1 text-xs font-medium text-orange-800">物業指派（{{ bikePresetRows.length }}）— 抽籤前已確定、免抽</div>
          <table class="w-full text-sm">
            <thead class="bg-orange-100/60 text-orange-700">
              <tr>
                <th class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">特徵</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(a, i) in bikePresetRows" :key="i" class="border-t border-orange-100">
                <td class="px-3 py-1.5 font-mono text-xs">{{ a.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono">{{ displaySeatId(a.車位編號) }}</td>
                <td class="px-3 py-1.5 text-xs text-slate-600">{{ a.特徵 }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div v-if="bikeLostRows.length" class="mt-3 overflow-x-auto">
          <div class="mb-1 text-xs font-medium text-rose-700">候補（{{ bikeLostRows.length }}）— 順序號即候補序，不另抽候補籤</div>
          <table class="w-full text-sm">
            <thead class="bg-rose-50 text-rose-600">
              <tr>
                <th class="px-3 py-2 text-left font-medium">候補序</th>
                <th class="px-3 py-2 text-left font-medium">輪次</th>
                <th class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">原因</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(l, i) in bikeLostRows" :key="i" class="border-t border-rose-100">
                <td class="px-3 py-1.5 font-mono">{{ l.順序號 }}</td>
                <td class="px-3 py-1.5">第 {{ l.輪次 }} 輛</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ l.戶號 }}</td>
                <td class="px-3 py-1.5 text-xs">{{ l.原因 }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <p v-if="!bikeRows.length && !bikePresetRows.length && !bikeLostRows.length" class="mt-2 text-sm text-slate-500">
          這份名冊沒有自行車登記。
        </p>
      </details>

      <!-- 落選名單 -->
      <div v-if="result.落選.length">
        <div class="mb-2 text-sm font-medium text-rose-700">落選名單（{{ result.落選.length }}）— 交物業第二階段（保底/候補）</div>
        <div class="overflow-x-auto rounded-lg border border-rose-200">
          <table class="w-full text-sm">
            <thead class="bg-rose-50 text-rose-700">
              <tr>
                <th class="px-3 py-2 text-left font-medium">順序號</th>
                <th class="px-3 py-2 text-left font-medium">輪次</th>
                <th v-if="showHousehold" class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">第幾輛</th>
                <th class="px-3 py-2 text-left font-medium">原因</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(l, i) in result.落選" :key="i" class="border-t border-rose-100">
                <td class="px-3 py-1.5 font-semibold">{{ l.順序號 ?? '免抽' }}</td>
                <td class="px-3 py-1.5">{{ l.輪次 }}</td>
                <td v-if="showHousehold" class="px-3 py-1.5 font-mono text-xs">{{ l.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ l.車號 }}</td>
                <td class="px-3 py-1.5">{{ l.第幾輛 }}</td>
                <td class="px-3 py-1.5">{{ l.原因 }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 待安排：重機（不參與抽籤、不算落選）／待第二輪（第一輪不抽的第 2 輛起）／未繳視同放棄 -->
      <div v-if="result.待安排?.length">
        <div class="mb-2 text-sm font-medium text-sky-700">待安排（{{ result.待安排.length }}）— 重機：非重機車位確定後於維護頁指派相鄰兩個大位；待第二輪：12/15 再分配；視同放棄：第一輪逾期未繳，已解除</div>
        <div class="overflow-x-auto rounded-lg border border-sky-200">
          <table class="w-full text-sm">
            <thead class="bg-sky-50 text-sky-700">
              <tr>
                <th v-if="showHousehold" class="px-3 py-2 text-left font-medium">戶號</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">第幾輛</th>
                <th class="px-3 py-2 text-left font-medium">身分</th>
                <th class="px-3 py-2 text-left font-medium">原因</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(w, i) in result.待安排" :key="i" class="border-t border-sky-100">
                <td v-if="showHousehold" class="px-3 py-1.5 font-mono text-xs">{{ w.戶號 }}</td>
                <td class="px-3 py-1.5 font-mono text-xs">{{ w.車號 }}</td>
                <td class="px-3 py-1.5">{{ w.第幾輛 }}</td>
                <td class="px-3 py-1.5">{{ w.工作人員 ? '工作人員' : '住戶' }}{{ w.車種 === '重機' ? '・重機' : '' }}</td>
                <td class="px-3 py-1.5 text-xs text-slate-600">{{ w.原因 }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <!-- 各輪抽出序（監察可展開） -->
      <details class="rounded-lg border border-slate-200 bg-white p-3">
        <summary class="cursor-pointer text-sm font-medium text-slate-700">各輪抽出序與過程 log（監察）</summary>
        <div class="mt-3 space-y-3">
          <div v-for="r in result.rounds" :key="r.round">
            <div class="text-sm font-semibold text-slate-700">Round {{ r.round }} · {{ r.name }}</div>
            <div v-if="r.draws.length" class="mt-1 flex flex-wrap gap-1.5">
              <span
                v-for="(d, i) in r.draws"
                :key="i"
                class="rounded px-2 py-0.5 text-xs"
                :class="d.中籤 ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'"
              >#{{ d.順序號 }} <span class="font-mono">{{ d.車號 }}</span>{{ d.中籤 ? '✓' : '✗' }}</span>
            </div>
            <div v-else class="mt-1 text-xs text-slate-400">（此輪免抽 / 無抽籤）</div>
          </div>
          <pre class="mt-2 whitespace-pre-wrap rounded bg-slate-900 p-3 text-xs text-slate-200">{{ result.log.join('\n') }}</pre>
        </div>
      </details>

      <!-- 抽籤紀錄（含重抽歷程） -->
      <details v-if="history.length > 1" class="rounded-lg border border-slate-200 bg-white p-3">
        <summary class="cursor-pointer text-sm font-medium text-slate-700">抽籤紀錄（{{ history.length }} 次，含重抽）</summary>
        <ul class="mt-2 space-y-1 text-xs text-slate-600">
          <li v-for="(h, i) in history" :key="i" class="font-mono">
            {{ fmtTime(h.runAt) }} · 種子「{{ h.seed }}」· 配 {{ h.assigned }} / 落選 {{ h.lost }}
            <span v-if="i === 0" class="text-emerald-600">← 目前</span>
          </li>
        </ul>
      </details>
    </div>

    <p v-else class="mt-6 text-sm text-slate-400">設定種子後按「執行抽籤」。重抽會換新種子重跑，歷次種子與時間都會記錄供監察。</p>
  </section>
</template>
