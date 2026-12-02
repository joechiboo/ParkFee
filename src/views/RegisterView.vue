<script setup>
import { ref, reactive, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { register, updateHousehold, RegistrationError } from '../store/db.js'
import { normalizeHousehold, isValidHousehold, householdProblem, staffHousehold, isStaffHousehold } from '../data/household.js'
import { normalizeTWPlate, plateProblem } from '../data/plate.js'
import { formatTWPhone, isValidTWPhone } from '../data/phone.js'
import { editTarget } from '../store/editTarget.js'
import { sessionHousehold, sessionPlate, adminAuth } from '../store/session.js'
import { isAdminAccount } from '../store/roles.js'
import { KIND } from '../map/seat-id.js'
import HouseholdInput from '../components/HouseholdInput.vue'
import { windowClosedMessage } from '../data/registerWindow.js'

const router = useRouter()

// 自行車無車牌 → 車號由後端產生綁戶號的合成鍵（見 supabase/functions/_shared/vehicles.ts），
// 表單只收「特徵」當辨識用；身障／志願小位對自行車無意義，送出前一律清掉。
const BIKE = KIND.BIKE
const isBike = (v) => v.車種 === BIKE
const blankVehicle = (車種 = '一般') => ({ 車號: '', 車種, 身障: false, 志願小位: false, 特徵: '' })

const form = reactive({
  戶號: '',
  電話: '',
  工作人員: false, // 社區工作人員：配位排全體住戶之後，費用比照住戶（辦法伍二（十二）；2026-09-03 例會否決免費案）
  vehicles: [blankVehicle()],
})
const error = ref('')
const done = ref(null) // 成功後的整戶資料
const isEdit = ref(false) // 由 MeView 帶資料進來編輯時為 true
const authPlate = ref('') // 登入時的車號，編輯送出時當擁有權證明
// 純自行車戶空白車號登入後的編輯（2026-11-16）：不能改電話（後端同此規則）；可以加機車，加了之後改用車號登入。
const bikeSession = computed(() => isEdit.value && !adminEdit.value && !authPlate.value)
// 管理員從名冊維護頁（/roster）代改某一戶：帶管理員憑證送出，不切換登入身分，改完回名冊。
const adminEdit = ref(false)
// 管理員帳號在櫃台補登紙本：一律新登記、帶管理密碼（截止後仍可補登），送出後不切換登入身分。
const counterMode = computed(() => isAdminAccount(sessionHousehold.value))
// 登記截止後（住戶）：沒登入只顯示截止說明；已登入顯示自己的登記資料、全部唯讀。管理員不受限。
const closedMsg = computed(() => (counterMode.value || adminEdit.value ? null : windowClosedMessage('登記')))

// 編輯模式：從 MeView 帶進來的 editTarget，或（直接點「登記」時）已登入的 sessionHousehold。
onMounted(() => {
  adminEdit.value = !!editTarget.value?.adminEdit
  const h = editTarget.value || sessionHousehold.value
  if (!h || (counterMode.value && !adminEdit.value)) return // 未登入、或櫃台補登 → 維持新登記空白表
  isEdit.value = true
  authPlate.value = h.認證車號 || sessionPlate.value || ''
  form.戶號 = h.戶號
  form.電話 = h.電話 || ''
  form.工作人員 = !!h.工作人員
  const vs = (h.vehicles || []).map((v) => ({
    // 自行車的車號是合成鍵、不給住戶看也不給改 → 留空，送出時後端重新產生。
    車號: v.車種 === BIKE ? '' : v.車號,
    車種: v.車種 === '重機' ? '重機' : v.車種 === BIKE ? BIKE : '一般',
    身障: !!v.身障,
    志願小位: !!v.志願小位,
    特徵: v.特徵 || '',
    // 線上選定中的志願小位（只供畫面提示，不送後端）：取消勾選送出後，後端會釋放這一格（0019）。
    heldSmall: v.配位狀態 === '志願小位' && v.志願小位 && v.車位編號 ? String(v.車位編號) : '',
  }))
  form.vehicles = vs.length ? vs : [blankVehicle()]
  editTarget.value = null // 取用後清空，避免之後新登記誤入編輯模式
})

function nextCounterEntry() {
  Object.assign(form, { 戶號: '', 電話: '', 工作人員: false, vehicles: [blankVehicle()] })
  done.value = null
  error.value = ''
}

function addVehicle(車種 = '一般') {
  form.vehicles.push(blankVehicle(車種))
}
function removeVehicle(i) {
  if (form.vehicles.length > 1) form.vehicles.splice(i, 1)
}

function onHouseholdInput() {
  form.戶號 = normalizeHousehold(form.戶號)
}

// 切換身分時同步前綴：勾起來就補「員工-」，取消就拿掉，免得殘留造成格式錯誤。
function onStaffToggle() {
  // 住戶填的是門牌與樓層、工作人員填的是姓名，兩種欄位不通用 → 切換身分就清空重填。
  form.戶號 = ''
}

const bikeOnly = computed(() => form.vehicles.length > 0 && form.vehicles.every(isBike))
// 自行車不填志願（辦法伍三(三)(六) 明寫抽車位號碼）→ 只有機車才要導去選位頁。
const doneHasMotor = computed(() => (done.value?.vehicles || []).some((v) => v.車種 !== BIKE))
const doneBikeCount = computed(() => (done.value?.vehicles || []).filter((v) => v.車種 === BIKE).length)
const doneMotorCount = computed(() => (done.value?.vehicles || []).filter((v) => v.車種 !== BIKE).length)

const submitting = ref(false)

async function submit() {
  error.value = ''
  if (closedMsg.value) return // 唯讀：按鈕已藏，這裡再擋一次（後端也會拒）
  form.戶號 = normalizeHousehold(form.戶號)
  // 工作人員戶號一律「員工-<姓名>」；前綴由系統補，櫃檯只需打姓名。
  if (form.工作人員 && form.戶號 && !isStaffHousehold(form.戶號)) {
    form.戶號 = staffHousehold(form.戶號)
  }
  if (!isValidHousehold(form.戶號)) {
    error.value = form.工作人員
      ? '請填工作人員姓名'
      : form.戶號
        ? householdProblem(form.戶號)
        : '請填住家門牌：第一格填門牌號碼或房型，第二格填樓層（例 297 號 6 樓）'
    return
  }
  if (!bikeSession.value) form.電話 = formatTWPhone(form.電話) // 純自行車戶看到的是遮住的電話，不檢查也不送出更改
  if (!bikeSession.value && form.電話 && !isValidTWPhone(form.電話)) {
    error.value = '電話格式不對，手機請填 09 開頭 10 碼（例 0986-642-519）'
    return
  }
  // 車號欄填了不是車牌的東西（自行車特徵、「無」、廠牌）→ 會被當成機車抽位收費，送出前擋下（後端同此規則）。
  const badPlate = form.vehicles.findIndex((v) => !isBike(v) && plateProblem(v.車號))
  if (badPlate >= 0) {
    error.value = `第 ${badPlate + 1} 台：${plateProblem(form.vehicles[badPlate].車號)}`
    return
  }
  // 純自行車戶沒有車牌可當登入憑證 → 電話改為必填（後端 login 同此規則）。
  if (!bikeSession.value && bikeOnly.value && !form.電話) {
    error.value = '只登記自行車時電話為必填 — 自行車沒有車牌，日後要靠電話讓物業查到你的登記'
    return
  }
  submitting.value = true
  try {
    // 自行車：車號交給後端產生合成鍵；身障／志願小位 無意義，清乾淨再送。
    // 重機：10/29 臨時會後不開放無障礙位（限相鄰兩個大位），勾選框不顯示、送出也不帶。
    const vehicles = form.vehicles.map((v) =>
      isBike(v)
        ? { 車種: BIKE, 特徵: v.特徵 }
        : { 車號: v.車號, 車種: v.車種, 身障: v.車種 !== '重機' && v.身障, 志願小位: v.志願小位 },
    )
    // 社宅戶不經本系統登記（2026-10-20 經理定：社宅單位自行安排公益位）→ 一律送 false，
    // 編輯時也順手清掉舊資料殘留的旗標。後端與引擎的社宅分支保留不動。
    const payload = { 戶號: form.戶號, 電話: form.電話, 社宅: false, 工作人員: form.工作人員, vehicles }
    done.value = isEdit.value
      ? await updateHousehold({ ...payload, 認證車號: authPlate.value, admin: adminEdit.value ? adminAuth() : undefined })
      : await register(counterMode.value ? { ...payload, password: sessionPlate.value } : payload)
    if (!counterMode.value && !adminEdit.value) {
      sessionHousehold.value = done.value
      // 登入憑證要用機車車號；自行車的合成車號不能登入。純自行車戶維持空白（空白車號登入）。
      sessionPlate.value = done.value?.vehicles?.find((v) => v.車種 !== BIKE)?.車號 || authPlate.value
    }
  } catch (e) {
    if (e instanceof RegistrationError) error.value = e.message
    else error.value = '送出失敗，請檢查網路後再試一次'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <section class="mx-auto max-w-2xl">
    <h1 class="text-2xl font-bold">{{ adminEdit ? `代改登記：${form.戶號}` : isEdit ? (closedMsg ? '我的登記資料' : '編輯登記') : '車位登記（機車／自行車）' }}</h1>
    <p class="mt-1 text-sm text-slate-500">
      登記期間 11/15 00:00 至 11/30 23:59。<span v-if="counterMode">目前為櫃台補登，截止後仍可登打期間內收件的紙本。</span>
    </p>

    <!-- 完成畫面 -->
    <div v-if="done" class="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 p-5">
      <div class="font-semibold text-emerald-900">✓ {{ isEdit ? '更新完成' : '登記完成' }}</div>
      <p class="mt-1 text-sm text-emerald-800">
        戶號 <b>{{ done.戶號 }}</b> 已登記
        <span v-if="doneMotorCount">{{ doneMotorCount }} 台機車</span>
        <span v-if="doneMotorCount && doneBikeCount">、</span>
        <span v-if="doneBikeCount">{{ doneBikeCount }} 台自行車</span>。<span v-if="done.工作人員">（社區工作人員：住戶配畢後之剩餘位）</span>
      </p>
      <p v-if="doneHasMotor" class="mt-2 text-sm text-emerald-800">
        之後可用 <b>戶號 ＋ 任一車號</b> 登入查看登記內容與抽籤結果。
      </p>
      <p v-else class="mt-2 rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">
        <b>只登記自行車：之後登入時車號欄留空即可</b>，只要填門牌與樓層。
        線上可以查詢、修改自行車；要加登機車或改電話請洽管理中心。
      </p>
      <ul class="mt-2 space-y-1 text-sm text-emerald-900">
        <li v-for="v in done.vehicles" :key="v.車號" class="font-mono">
          <template v-if="v.車種 === BIKE">
            自行車 第 {{ v.第幾輛 }} 台<span v-if="v.特徵"> · {{ v.特徵 }}</span>
          </template>
          <template v-else>
            第 {{ v.第幾輛 }} 台 · {{ v.車號 }} · {{ v.車種 }}
            <span v-if="v.身障"> · 身障</span><span v-if="v.志願小位"> · 志願小位</span>
          </template>
        </li>
      </ul>
      <p v-if="doneHasMotor && !adminEdit" class="mt-3 rounded border border-emerald-300 bg-white/60 p-2 text-sm text-emerald-900">
        <b>下一步：排「車位志願序」</b> — 抽籤會依你的志願由高到低分發，建議至少排幾個。<span v-if="doneBikeCount">（自行車不用排志願，12/1 直接抽車位號碼。）</span>
      </p>
      <div v-if="adminEdit" class="mt-3">
        <RouterLink to="/roster" class="rounded bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-800">
          ← 回登記名冊
        </RouterLink>
      </div>
      <div v-else-if="counterMode" class="mt-3">
        <button class="rounded bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-800" @click="nextCounterEntry">
          登打下一筆
        </button>
      </div>
      <div v-else class="mt-3 flex flex-wrap gap-2">
        <RouterLink
          v-if="doneHasMotor"
          to="/select"
          class="rounded bg-emerald-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-800"
        >
          🗺️ 下一步：選車位志願序
        </RouterLink>
        <button
          class="rounded border border-emerald-600 px-3 py-1.5 text-sm font-medium text-emerald-700 hover:bg-emerald-100"
          @click="router.push('/me')"
        >
          查看我的登記
        </button>
      </div>
    </div>

    <!-- 截止後、未登入：沒有登記資料可看，只顯示截止說明 -->
    <div v-else-if="closedMsg && !isEdit" class="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-5 text-sm text-amber-900">
      <div class="font-semibold">{{ closedMsg }}</div>
      <p class="mt-1">已登記的住戶可以登入查看登記資料與抽籤結果。</p>
      <RouterLink to="/me" class="mt-3 inline-block rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700">登入查看 →</RouterLink>
    </div>

    <!-- 表單（截止後已登入＝唯讀：fieldset disabled 鎖住所有欄位，增刪與送出按鈕隱藏） -->
    <form v-else class="mt-4" @submit.prevent="submit">
     <p v-if="closedMsg" class="mb-5 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
       <b>{{ closedMsg }}</b>。以下是您的登記資料，僅供查看、不能修改。
     </p>
     <fieldset :disabled="!!closedMsg" class="space-y-5">
      <p v-if="!closedMsg" class="text-sm text-slate-500">
        一戶限登記一次，請一次填齊所有機車與自行車。證件查驗於<b>繳費簽約時</b>辦理，出示<b>身分證明文件及行照（或車牌照片）</b>。本系統不蒐集身分證號。
      </p>

      <div class="grid gap-4 sm:grid-cols-2">
        <!-- 住戶新登記：填「＿號＿樓」（門牌號碼或房型＋樓層），系統算出戶號。工作人員填姓名；編輯時戶號不可改。 -->
        <div v-if="!isEdit && !form.工作人員" class="block">
          <span class="text-sm font-medium text-slate-700">住家門牌 *</span>
          <HouseholdInput v-model="form.戶號" allow-raw />
        </div>
        <label v-else class="block">
          <span class="text-sm font-medium text-slate-700">{{ form.工作人員 ? '姓名 *' : '戶號' }}</span>
          <input v-model="form.戶號" @input="onHouseholdInput" :disabled="isEdit" type="text"
            placeholder="直接打姓名即可，例：陳大明"
            class="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base sm:text-sm focus:border-slate-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-500" />
          <span v-if="isEdit" class="mt-1 block text-xs text-slate-500">編輯模式：戶號不可修改</span>
          <span v-else-if="form.戶號 && !isValidHousehold(form.戶號)" class="mt-1 block text-xs text-red-600">請填姓名即可（系統會存成「員工-姓名」）</span>
        </label>
        <label class="block">
          <span class="text-sm font-medium text-slate-700">聯絡電話<span v-if="bikeOnly"> *</span></span>
          <input v-model="form.電話" @blur="!bikeSession && (form.電話 = formatTWPhone(form.電話))" :disabled="bikeSession" type="tel" placeholder="0912-345-678"
            class="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base sm:text-sm focus:border-slate-500 focus:outline-none disabled:bg-slate-100 disabled:text-slate-500" />
          <span v-if="bikeSession" class="mt-1 block text-xs text-slate-500">要改電話請洽管理中心</span>
          <span v-else-if="form.電話 && !isValidTWPhone(form.電話)" class="mt-1 block text-xs text-red-600">手機請填 09 開頭 10 碼（例 0986-642-519）</span>
        </label>
      </div>

      <p class="text-sm text-slate-500">
        社會住宅住戶免登記：公益位（機車 20 格、自行車 114–118）由社宅單位自行安排。
      </p>

      <label class="flex items-start gap-2 text-sm text-slate-700">
        <input v-model="form.工作人員" @change="onStaffToggle" type="checkbox" class="mt-0.5 h-4 w-4" />
        <span>
          <b>社區工作人員</b> — 車位為住戶配畢後的剩餘位，住戶需要時須讓出；
          費用比照住戶（一般 1,200 元／年），讓出或離職時按剩餘月份退費
          <span class="text-slate-500">（由物業核對身分）</span>
        </span>
      </label>

      <div class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-sm font-medium text-slate-700">車輛（機車第 1 台為保障一位的主車）</span>
          <div v-if="!closedMsg" class="flex gap-2">
            <button type="button" class="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100" @click="addVehicle()">
              + 機車
            </button>
            <button type="button" class="rounded border border-slate-300 px-2 py-1 text-xs hover:bg-slate-100" @click="addVehicle(BIKE)">
              + 自行車
            </button>
          </div>
        </div>

        <div v-for="(v, i) in form.vehicles" :key="i" class="rounded-lg border border-slate-200 bg-white p-3">
          <div class="flex items-center justify-between">
            <span class="text-xs font-semibold text-slate-500">第 {{ i + 1 }} 台</span>
            <button v-if="form.vehicles.length > 1 && !closedMsg" type="button" class="text-xs text-rose-600 hover:underline" @click="removeVehicle(i)">
              移除
            </button>
          </div>
          <div class="mt-2 grid gap-3 sm:grid-cols-2">
            <!-- 自行車無車牌 → 車號欄換成「特徵」，車號由系統綁戶號產生 -->
            <label v-if="isBike(v)" class="block">
              <span class="text-xs text-slate-600">特徵（方便辨識）</span>
              <input v-model="v.特徵" type="text" maxlength="50" placeholder="例：黑色捷安特、粉紅色淑女車"
                class="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base sm:text-sm focus:border-slate-500 focus:outline-none" />
            </label>
            <label v-else class="block">
              <span class="text-xs text-slate-600">車號 *</span>
              <input v-model="v.車號" @input="v.車號 = v.車號.toUpperCase()" @blur="v.車號 = normalizeTWPlate(v.車號)" type="text" placeholder="ABC-123"
                class="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base sm:text-sm uppercase focus:border-slate-500 focus:outline-none" />
              <span v-if="v.車號 && plateProblem(v.車號)" class="mt-1 block text-xs text-red-600">{{ plateProblem(v.車號) }}</span>
            </label>
            <label class="block">
              <span class="text-xs text-slate-600">車種</span>
              <select v-model="v.車種" class="mt-1 w-full rounded border border-slate-300 px-3 py-2.5 text-base sm:text-sm focus:border-slate-500 focus:outline-none">
                <option value="一般">一般（≤250CC）</option>
                <option value="重機">重機（250CC↑，佔雙位）</option>
                <option :value="BIKE">自行車（無車牌，免費）</option>
              </select>
            </label>
          </div>
          <p v-if="isBike(v)" class="mt-2 text-xs text-slate-500">
            自行車不用填車號、也不用排志願序 — 12/1 直接抽車位號碼。
          </p>
          <div v-else class="mt-2 flex flex-wrap gap-x-5 gap-y-2">
            <p v-if="v.車種 === '重機'" class="text-xs text-slate-500">
              重機只登記，不參與抽籤；所有非重機車位確定後，若有多餘機車位再行安排。
            </p>
            <label v-if="v.車種 !== '重機'" class="flex items-center gap-2 py-1 text-sm text-slate-700">
              <input v-model="v.身障" type="checkbox" class="h-4 w-4" /> 需無障礙位
              <span class="text-xs text-slate-500">（限持有身心障礙者專用機車之住戶申請；請於登記期間攜證明至管理中心核驗，由管理中心指派。未核驗者照一般抽籤，請仍排志願序）</span>
            </label>
            <label v-if="v.車種 === '一般' && form.vehicles.findIndex((x) => !isBike(x)) === i" class="flex items-center gap-2 py-1 text-sm text-slate-700">
              <input v-model="v.志願小位" type="checkbox" class="h-4 w-4" /> 志願小位（限第 1 輛：登記後到選位頁<b>直接選定一格</b>，免抽籤、先選先得）
            </label>
            <p v-if="v.heldSmall && !v.志願小位" class="w-full rounded border border-red-300 bg-red-50 px-2 py-1 text-xs text-red-800">
              這台已選定小位 <b>{{ v.heldSmall }}</b>。取消勾選並送出後，<b>小位 {{ v.heldSmall }} 會被釋放</b>，改回一般抽籤，別戶可以選走這一格。不是要放棄小位的話，請把勾選打回去。
            </p>
          </div>
        </div>

        <p v-if="bikeOnly" class="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <b>只登記自行車：電話必填。</b>自行車沒有車牌，日後無法自行上線查詢或修改（登入要用車號），
          需要異動時請洽管理中心臨櫃辦理。
        </p>
      </div>
     </fieldset>

      <p v-if="error" class="mt-5 rounded bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>

      <div class="mt-5 flex flex-col items-stretch gap-3 sm:flex-row sm:items-center">
        <RouterLink v-if="closedMsg" to="/me" class="rounded bg-slate-900 px-4 py-2.5 text-center text-sm font-medium text-white hover:bg-slate-700">← 回我的登記</RouterLink>
        <template v-else>
          <button type="submit" :disabled="submitting" class="rounded bg-slate-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50">
            {{ submitting ? '處理中…' : (isEdit ? '更新登記' : '送出登記') }}
          </button>
          <RouterLink to="/me" class="text-center text-sm text-slate-500 hover:underline sm:text-left">已登記過？登入查看 →</RouterLink>
        </template>
      </div>
    </form>
  </section>
</template>

<style scoped>
/* 截止後唯讀：fieldset disabled 已鎖住欄位，這裡讓所有欄位看起來也是不能改的灰底 */
fieldset:disabled :is(input, select) {
  background-color: #f1f5f9;
  color: #475569;
  cursor: not-allowed;
}
</style>
