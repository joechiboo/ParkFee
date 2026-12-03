<script setup>
import { HEAVY_WAIT_STATUS, NEXT_STAGE_STATUS } from '../data/vehicleStatus.js'
import { ref, reactive, computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { login, RegistrationError } from '../store/db.js'
import HouseholdInput from '../components/HouseholdInput.vue'
import { editTarget } from '../store/editTarget.js'
import { sessionHousehold, sessionPlate, clearSession, refreshHousehold } from '../store/session.js'
import { tryAdminLogin, isAdminAccount } from '../store/roles.js'
import { feeFor } from '../data/fee.js'
import { formatDeadline } from '../data/deadline.js'
import { displaySeatIds } from '../map/seat-id.js'
import { displayVehicleLabel, isBikeVehicle } from '../data/vehicle.js'
import { windowClosedMessage } from '../data/registerWindow.js'

// 登記截止後，編輯／選位入口改成「查看」（兩頁截止後都是唯讀）。
const closed = !!windowClosedMessage('登記')

// 抽籤結果是否已公布（任一車有配位狀態）。
const hasResult = computed(() => (household.value?.vehicles || []).some((v) => v.配位狀態))

const creds = reactive({ 戶號: '', 車號: '' })
const household = sessionHousehold // 登入狀態跨頁保留
const error = ref('')
const loading = ref(false)
const router = useRouter()

onMounted(refreshHousehold) // 已登入時重抓最新戶資料（後台指派/繳費/發佈後免重新登入）

function startEdit() {
  // 帶上登入用的車號作為擁有權證明，server 端編輯時會驗證
  editTarget.value = { ...household.value, 認證車號: sessionPlate.value }
  router.push('/register')
}

async function doLogin() {
  error.value = ''
  // 管理員登入：戶號 admin ＋「車號」欄輸入管理密碼（前端不比對＝樂觀；密碼存 sessionPlate、由後端 secret 把關）
  const admin = tryAdminLogin(creds.戶號)
  if (admin) {
    household.value = admin
    sessionPlate.value = creds.車號
    return
  }
  if (!creds.戶號) {
    error.value = '請填住家門牌：第一格填門牌號碼或房型，第二格填樓層（例 297 號 6 樓）'
    return
  }
  loading.value = true
  try {
    const h = await login(creds.戶號, creds.車號)
    if (!h) {
      // 車號留空失敗也用同一句，不在登入頁透露「純自行車戶可空白登入」（11/16 使用者定：只在登記完成畫面告訴純自行車戶）
      error.value =
        '查無此登記，請確認門牌、樓層與車號（車號需為該戶登記過的任一台車）。先前登記時若戶號填錯，管理中心可能已代為更正。需要協助請洽 A、B 棟櫃台秘書。'
      return
    }
    household.value = h
    sessionPlate.value = creds.車號
  } catch (e) {
    error.value = e instanceof RegistrationError ? e.message : '登入失敗，請檢查網路後再試一次'
  } finally {
    loading.value = false
  }
}
function logout() {
  clearSession()
  creds.戶號 = ''
  creds.車號 = ''
}
</script>

<template>
  <section class="mx-auto max-w-2xl">
    <h1 class="text-2xl font-bold">我的登記 / 抽籤結果</h1>

    <!-- 已登入 -->
    <div v-if="household" class="mt-4 space-y-4">
      <div class="flex items-center justify-between rounded-lg border border-slate-200 bg-white p-4">
        <div>
          <div class="text-sm text-slate-500">戶號</div>
          <div class="text-lg font-semibold">{{ household.戶號 }}</div>
          <div v-if="household.電話" class="text-sm text-slate-500">{{ household.電話 }}</div>
        </div>
        <button class="rounded border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-100" @click="logout">登出</button>
      </div>

      <!-- 管理員登入後此頁不另做管理功能：管理入口在上方導覽列（🔧 管理／配位／🛠 dev）。 -->

      <div v-if="!isAdminAccount(household)">
        <div class="mb-2 text-sm font-medium text-slate-700">登記機車（{{ household.vehicles.length }} 台）</div>
        <div class="overflow-hidden rounded-lg border border-slate-200">
          <table class="w-full text-sm">
            <thead class="bg-slate-50 text-slate-500">
              <tr>
                <th class="px-3 py-2 text-left font-medium">第幾台</th>
                <th class="px-3 py-2 text-left font-medium">車號</th>
                <th class="px-3 py-2 text-left font-medium">車種</th>
                <th class="px-3 py-2 text-left font-medium">車位</th>
                <th class="px-3 py-2 text-left font-medium">結果</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="v in household.vehicles" :key="v.車號" class="border-t border-slate-100">
                <td class="px-3 py-2">{{ v.第幾輛 }}</td>
                <td class="px-3 py-2 font-mono">{{ displayVehicleLabel(v) }}</td>
                <td class="px-3 py-2">
                  {{ v.車種 }}
                  <span v-if="v.身障" class="text-xs text-slate-400">·身障</span>
                  <span v-if="v.志願小位" class="text-xs text-slate-400">·志願小位</span>
                </td>
                <td class="px-3 py-2 font-mono">{{ displaySeatIds(v.車位編號) || '—' }}<span v-if="v.車位類型" class="text-xs text-slate-400">（{{ v.車位類型 }}）</span></td>
                <td class="px-3 py-2 text-sm">
                  <template v-if="v.配位狀態">
                    <!-- 有車位＝已配/已選定（綠：已繳；琥珀：待繳）；重機待安排（藍）；其餘沒車位＝落選/候補（紅） -->
                    <span :class="v.車位編號 ? (v.已繳費 || isBikeVehicle(v) ? 'font-medium text-emerald-700' : 'font-medium text-amber-700') : v.配位狀態 === HEAVY_WAIT_STATUS || v.配位狀態 === NEXT_STAGE_STATUS ? 'text-sky-700' : 'text-rose-600'">{{ v.配位狀態 }}</span>
                    <span v-if="!v.車位編號 && v.配位狀態 === HEAVY_WAIT_STATUS" class="text-slate-500">· 非重機車位確定後，若有多餘機車位再行安排</span>
                    <span v-if="!v.車位編號 && v.配位狀態 === NEXT_STAGE_STATUS" class="text-slate-500">· 第 2 輛起於 12/15 第二輪再分配</span>
                    <span v-if="v.車位編號 && isBikeVehicle(v)" class="text-slate-500">· 自行車免費，不用繳費</span>
                    <span v-else-if="v.車位編號 && v.已繳費" class="text-slate-500">· 已繳費</span>
                    <span v-else-if="v.配位狀態 === '志願小位'" class="text-slate-500">· 一年 {{ feeFor(v.車種).toLocaleString() }} 元，請於 {{ formatDeadline(v.簽約期限) || '12/1 公告後 10 日內' }}繳費</span>
                    <span v-else-if="v.車位編號" class="text-slate-500">· {{ feeFor(v.車種).toLocaleString() }} 元 · 請於 {{ formatDeadline(v.簽約期限) || '公告後 10 日內' }}繳費</span>
                  </template>
                  <span v-else class="text-slate-400">未公布</span>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div v-if="!isAdminAccount(household)" class="flex flex-wrap gap-3">
        <button class="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700" @click="startEdit">
          {{ closed ? '📄 查看登記資料' : '✏ 編輯登記（新增 / 移除機車）' }}
        </button>
        <RouterLink to="/select" class="rounded border border-emerald-500 px-4 py-2 text-sm font-medium text-emerald-700 hover:bg-emerald-50">
          {{ closed ? '🗺️ 查看車位志願序' : '🗺️ 選車位志願序' }}
        </RouterLink>
      </div>

      <div v-if="!isAdminAccount(household) && !hasResult" class="rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4 text-sm text-slate-500">
        🎲 抽籤結果尚未公布。配位完成後，這裡會顯示您各台車分到的車位、應繳金額與簽約期限。
      </div>
      <div v-else-if="!isAdminAccount(household)" class="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
        ✅ 抽籤結果已公布（見上表「車位／結果」）。<b>分配</b>者請於簽約期限內到管理中心簽約繳費；<b>未中</b>者列候補，前位放棄即依序遞補；重機不參與抽籤，<b>待安排</b>者等候管理中心通知。
      </div>
    </div>

    <!-- 未登入：登入表單 -->
    <form v-else class="mt-4 max-w-sm space-y-4" @submit.prevent="doLogin">
      <p class="text-sm text-slate-500">用 <b>住家門牌 ＋ 任一已登記車號</b> 登入。</p>
      <div class="block">
        <span class="text-sm font-medium text-slate-700">住家門牌</span>
        <HouseholdInput v-model="creds.戶號" allow-raw />
      </div>
      <label class="block">
        <span class="text-sm font-medium text-slate-700">車號</span>
        <input v-model="creds.車號" type="text" placeholder="ABC-123"
          class="mt-1 w-full rounded border border-slate-300 px-3 py-2 text-sm uppercase focus:border-slate-500 focus:outline-none" />
      </label>
      <p v-if="error" class="rounded bg-rose-50 px-3 py-2 text-sm text-rose-700">{{ error }}</p>
      <div class="flex items-center gap-3">
        <button type="submit" :disabled="loading" class="rounded bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50">{{ loading ? '登入中…' : '登入' }}</button>
        <RouterLink to="/register" class="text-sm text-slate-500 hover:underline">還沒登記？前往登記 →</RouterLink>
      </div>
    </form>
  </section>
</template>
