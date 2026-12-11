// 鎖定車位（物業維護）— 跨頁共用的 reactive 清單。
//   讀：Supabase locked_seat（anon 可讀，非敏感）；無 Supabase 則用本機 localStorage。
//   寫：Edge Function set-locked（驗管理員密碼）；無 Supabase 則只寫本機。
// 選位頁/抽籤頁/維護頁都 import 這支的 lockedSeats（reactive），refreshLocked() 載入。

import { ref } from 'vue'
import { loadOccupied, saveOccupied } from './occupied.js' // 本機快取（離線/抽籤同機用）
import { adminAuth } from './session.js' // 管理員驗證 body（密碼 or 車牌擁有權）

const useSupabase = !!import.meta.env?.VITE_SUPABASE_URL

// 初值用本機快取 → 立即可用；refreshLocked() 再覆蓋成雲端最新。
export const lockedSeats = ref(new Set(loadOccupied().map(String)))
export const isLockedId = (id) => lockedSeats.value.has(String(id))

async function client() {
  return (await import('./supabase-client.js')).supabase
}

// 從雲端（或本機）載入鎖定清單 → 更新 lockedSeats + 本機快取。
export async function refreshLocked() {
  if (!useSupabase) {
    lockedSeats.value = new Set(loadOccupied().map(String))
    return
  }
  try {
    const { data, error } = await (await client()).from('locked_seat').select('車位編號')
    if (error) throw error
    const ids = (data || []).map((r) => String(r.車位編號))
    lockedSeats.value = new Set(ids)
    saveOccupied(ids) // 同步本機，供抽籤同機/離線
  } catch {
    /* 讀失敗就維持現值（本機快取） */
  }
}

// 批次鎖定／解除，只增減指定格（set-locked 2026-11-02 起只認 op＋異動）。管理員驗證由 adminAuth() 提供（密碼 or 車牌擁有權）。
// 回傳 skipped：已掛車而未解除的格。
export async function batchLock(mode, ids) {
  const changes = [...new Set((ids || []).map(String))]
  const changeSet = new Set(changes)
  const cur = [...lockedSeats.value].map(String)
  const next = mode === 'lock' ? [...new Set([...cur, ...changes])] : cur.filter((id) => !changeSet.has(id))
  let skipped = []
  if (useSupabase) {
    const { data, error } = await (await client()).functions.invoke('set-locked', {
      body: { op: mode, 異動: changes, ...adminAuth() },
    })
    let msg = error?.message
    try {
      const j = await error?.context?.json?.()
      if (j?.error) msg = j.error
    } catch {
      /* ignore */
    }
    if (error) throw new Error(msg || '儲存失敗，請稍後再試')
    if (data?.error) throw new Error(data.error)
    skipped = data?.skipped || []
  }
  const final = [...next, ...skipped.map(String)]
  lockedSeats.value = new Set(final)
  saveOccupied(final) // 本機快取
  return { skipped }
}

// 呼叫 assign-seat（驗管理員密碼），把錯誤訊息攤平。
async function callAssign(body) {
  const { data, error } = await (await client()).functions.invoke('assign-seat', { body })
  let msg = error?.message
  let payload = null
  try {
    payload = await error?.context?.json?.()
    if (payload?.error) msg = payload.error
  } catch {
    /* ignore */
  }
  if (error) {
    const e = new Error(msg || '操作失敗，請稍後再試')
    if (payload?.needsConfirm) e.needsConfirm = true // 公益位資格不符 → 前端跳確認
    throw e
  }
  if (data?.error) throw new Error(data.error)
  return data
}

// 管理員專屬：讀回目前鎖定清單 + 各位指派（戶號/車號/繳費，來自 deny-all 的 vehicle）。
// 無 Supabase 時退回「只有 id」（本機無 vehicle 個資）。
export async function listAssignments() {
  if (!useSupabase) return [...lockedSeats.value].map((id) => ({ 車位編號: id }))
  const data = await callAssign({ op: 'list', ...adminAuth() })
  return data?.assignments || []
}

// 指派/鎖定一個車位。rec：{ 車位編號, 車位類型, 車號?, 配位狀態?, 已繳費?, 配對車位? }（重機帶相鄰大位）。
// 帶車號 → 把該車指派到此位（寫 vehicle）；不帶 → 純鎖定（保留/維修）。
// 公益位資格不符時後端回 409 + needsConfirm；前端確認後再帶 強制:true 呼叫一次。
export class AssignNeedsConfirm extends Error {}

export async function assignSeat(rec) {
  const seat = String(rec?.車位編號 ?? '').trim()
  if (!seat) throw new Error('缺少車位編號')
  if (useSupabase) {
    try {
      await callAssign({ op: 'assign', ...rec, 車位編號: seat, ...adminAuth() })
    } catch (e) {
      const msg = e?.message || ''
      // supabase-js 把非 2xx 包成 FunctionsHttpError，訊息裡帶回應內容
      if (e?.needsConfirm) throw new AssignNeedsConfirm(msg)
      throw e
    }
  }
  const next = new Set(lockedSeats.value)
  next.add(seat)
  if (rec.配對車位) next.add(String(rec.配對車位))
  lockedSeats.value = next
  saveOccupied([...next])
}

// 解鎖一個車位；帶車號則一併清掉該車指派（重機兩格一起解，以後端回傳的 released 為準）。
// 放棄=true：逾期未繳，該車狀態留「視同放棄」，第二輪併入第 2 輛那組重抽（2026-12-09 改）；一般解除（換位、改指派）不帶。
export async function unlockSeat(seatId, plate, { 放棄 = false } = {}) {
  const seat = String(seatId ?? '').trim()
  if (!seat) return
  let released = [seat]
  if (useSupabase) {
    const data = await callAssign({ op: 'unlock', 車位編號: seat, 車號: plate || '', 放棄, ...adminAuth() })
    released = (data?.released || released).map(String)
  }
  const next = new Set(lockedSeats.value)
  for (const id of released) next.delete(id)
  lockedSeats.value = next
  saveOccupied([...next])
}

// 批次標繳費（管理員，維護頁「匯入社區幫繳費檔」與 scripts/import-paid-from-shequbang.mjs 共用後端 op=pay）：
//   後端只標該戶已配到位、還沒繳的機車，每台記 繳費來源＝來源字串。已繳費=false 只撤回同一來源標的。
//   回傳 { 戶數, 台數, 查無戶號:[] }（查無＝社區幫有帳、系統沒有已配位的機車）。
export async function markPaid(戶號列表, 來源, { 已繳費 = true } = {}) {
  if (!useSupabase) throw new Error('本機模式不支援批次標繳費')
  return callAssign({ op: 'pay', 戶號列表, 來源, 已繳費, ...adminAuth() })
}

// 更正戶號（管理員）：住戶把戶號填錯時改成正確的，整戶的車、志願、車位、繳費一起搬。
// 新戶號已有登記時後端會拒絕，不做合併。
export async function renameHousehold(oldId, newId) {
  if (!useSupabase) throw new Error('本機模式不支援更正戶號')
  return callRename({ 舊戶號: oldId, 新戶號: newId, ...adminAuth() })
}

// 全部登記（管理員，名冊維護頁用）：{ households: [{ 戶號, 電話, createdAt, 車位志願, 志願落選保底, 工作人員, vehicles[] }],
//   reviews: [{ 戶號, type, note, at }] }（reviews＝名冊警示已處理紀錄，2026-11-17）
export async function listHouseholds() {
  if (!useSupabase) return { households: [], reviews: [] }
  const r = await callRename({ op: 'list', ...adminAuth() })
  return { households: r?.households || [], reviews: r?.reviews || [] }
}

// 名冊警示標記已處理（done=true＋備註）或取消（done=false）。
export async function reviewWarning(hid, type, { done, note = '' }) {
  if (!useSupabase) throw new Error('本機模式不支援')
  return callRename({ op: 'review', 戶號目標: hid, type, done, note, ...adminAuth() })
}

// 使用書簽約日期（管理員）：items [{ 車號, 簽約日期: 'YYYY-MM-DD' | null }]；via＝'手動'／'匯入'（寫進稽核）。
export async function signVehicles(items, via = '手動') {
  if (!useSupabase) throw new Error('本機模式不支援')
  return callRename({ op: 'sign', items, via, ...adminAuth() })
}

// 刪除整戶登記（管理員）：已繳費的車後端會拒絕；該戶佔的車位一併放回可選。
export async function deleteHousehold(hid) {
  if (!useSupabase) throw new Error('本機模式不支援刪除登記')
  return callRename({ op: 'delete', 戶號目標: hid, ...adminAuth() })
}

async function callRename(body) {
  const { data, error } = await (await client()).functions.invoke('rename-household', { body })
  let msg = error?.message
  try {
    const j = await error?.context?.json?.()
    if (j?.error) msg = j.error
  } catch {
    /* ignore */
  }
  if (error) throw new Error(msg || '更正失敗，請稍後再試')
  if (data?.error) throw new Error(data.error)
  return data
}
