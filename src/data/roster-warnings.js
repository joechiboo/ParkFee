// 名冊警示（名冊頁用）：找出「會讓收費或配位出錯、要秘書聯繫住戶確認」的登記。
// 2026-11-16 開放登記一天半後檢查出的實際狀況：同一戶用錯的舊戶號與正確戶號各登記一次、
// 同一台車因連字號有無掛在兩戶、車號欄被填成「日月光」「電動代步車」等。
// 純函式：輸入名冊頁的 households（[{ 戶號, 電話, 車位志願, 志願落選保底, 工作人員, vehicles: [{ 車號, 車種, 第幾輛, 車位編號 }] }]），回 Map(戶號 → 警示字串陣列)。
// opts.seats（機車位主檔 [{ id, public }]）＋ opts.locked（已鎖定車位 Set）有給才檢查「容易落選」。
// 只提示、不改資料；每一句都寫明要確認什麼。
import { householdProblem } from './household.js'
import { plateKey, plateProblem } from './plate.js'
import { needsSwap } from './seat-swap.js'

const BIKE = '自行車'
const phoneKey = (p) => String(p || '').replace(/[^0-9]/g, '')

// 兩個車號（已去符號）是否「只差一個字」或「相鄰兩字對調」——人工輸入最常見的兩種打錯。
export function nearPlate(a, b) {
  if (a === b || a.length !== b.length) return false
  const diff = []
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i)
  if (diff.length === 1) return true
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]
}

// 容易落選的門檻：不同意電腦選號、而第一台的有效志願（扣掉已鎖定、公益位）少於這個數 → 提醒。
// 志願全被前面的人選走就直接落選，等 12/15 第二輪。11/16 模擬：只填 1 格熱門位的落選機率約 80%。
export const FEW_WISHES = 5

// 每條警示的種類（2026-11-17：名冊頁「已處理」以「戶號＋種類」記錄，同一戶冒出別種問題照樣會亮黃）。
export const WARN_TYPE = {
  FEW_WISHES: 'few-wishes', // 不同意電腦選號又志願太少
  HOUSEHOLD: 'household-id', // 戶號有誤
  PLATE: 'plate', // 車號不是車牌
  SAME_VEHICLE: 'same-vehicle', // 同一台車登記兩戶
  NEAR_PLATE: 'near-plate', // 車號只差一字
  SAME_PHONE: 'same-phone', // 同電話多戶
  SWAP_SEAT: 'swap-seat-2026r2', // 第二輪電腦選號配到離本棟較遠的車位，要問住戶換不換（seat-swap.js）
  SMALL_SEAT: 'small-seat', // 志願小位與車位對不上（勾被取消但格子還鎖著、或掛在第 2 輛以後）
}

// 紅色警示（2026-11-26）：會讓抽籤結果出錯，資料改好才會消失，不能用「已處理」按掉。
export const RED_TYPES = new Set([WARN_TYPE.SMALL_SEAT])

// 志願小位與車位對不上 → 回警示文字；沒問題回 ''。
// 11/26 查到 D7-11、C5-12：住戶線上選小位後，秘書代改時勾選被取消，格子卻還鎖著（0019 前取消勾選不會放格子）；
// D7-11 的小位車還被擠到第 2 輛，照引擎現況第 1 輛會從抽籤結果消失。
export function smallSeatProblem(v) {
  if (v.車種 === BIKE || v.配位狀態 !== '志願小位' || !v.車位編號) return ''
  const seat = String(v.車位編號)
  const nth = Number(v.第幾輛)
  const unticked = !v.志願小位
  const notFirst = nth !== 1
  if (!unticked && !notFirst) return ''
  const no = `不要 → 到車位維護頁解除 ${seat}，${notFirst ? '第 1 輛' : '這台'}改照志願抽籤`
  if (notFirst)
    return `小位 ${seat} 掛在第 ${nth} 輛${unticked ? '，志願小位的勾也被取消了' : ''}。小位限第一部，照現況第 1 輛抽籤時會被跳過、從抽籤結果消失。請問住戶小位 ${seat} 還要不要：要 → 這台要改回第 1 輛${unticked ? '並勾回志願小位' : ''}（「修改登記」畫面改不了，請聯絡管理員處理）；${no}`
  return `已選定小位 ${seat}，但志願小位的勾被取消了，格子仍鎖在這戶。請問住戶小位 ${seat} 還要不要：要 → 按右邊「修改登記」把志願小位勾回去；${no}`
}

// 回 Map(戶號 → [{ type, text }])。名冊頁用這個；rosterWarnings() 只要文字。
export function rosterWarningItems(households, { seats = null, locked = null } = {}) {
  const out = new Map()
  const add = (hid, type, msg) => {
    if (!out.has(hid)) out.set(hid, [])
    if (!out.get(hid).some((w) => w.text === msg)) out.get(hid).push({ type, text: msg })
  }
  const motors = [] // { hid, plate, key }
  const byPhone = new Map()

  // 每格車位被幾戶排進志願（看競爭有多激烈）
  const wishedBy = new Map()
  for (const h of households) for (const id of h.車位志願 || []) wishedBy.set(String(id), (wishedBy.get(String(id)) || 0) + 1)
  const seatOf = seats ? new Map(seats.map((s) => [String(s.id), s])) : null
  const usableWishes = (h) =>
    (h.車位志願 || []).map(String).filter((id) => seatOf.has(id) && !seatOf.get(id).public && !locked.has(id))

  for (const h of households) {
    if (seatOf && locked && !h.志願落選保底 && !h.工作人員) {
      const first = (h.vehicles || []).find((v) => v.車種 === '一般' && Number(v.第幾輛) === 1)
      if (first && !first.車位編號) {
        const ok = usableWishes(h)
        if (!ok.length)
          add(h.戶號, WARN_TYPE.FEW_WISHES, `沒有可抽的志願${(h.車位志願 || []).length ? '（排的車位都已被選走或鎖定）' : ''}，又不同意電腦選號，第一輪一定落選。請建議住戶到選位頁多排幾格，或勾回「電腦選號」（11/30 前可自己改）`)
        else if (ok.length < FEW_WISHES)
          add(h.戶號, WARN_TYPE.FEW_WISHES, `只排 ${ok.length} 格又不同意電腦選號，這幾格都被前面的人選走就直接落選、等 12/15 第二輪（${ok.map((id) => `${id} 有 ${wishedBy.get(id) - 1} 戶也排`).join('、')}）。請建議住戶多排幾格，或勾回「電腦選號」（11/30 前可自己改）`)
      }
    }
    const hp = householdProblem(h.戶號)
    if (hp) add(h.戶號, WARN_TYPE.HOUSEHOLD, `戶號有誤：${hp}。問到正確的門牌與樓層後按「更正戶號」；若住戶已用正確戶號另外登記一筆，確認後把這一筆刪除`)
    const pk = phoneKey(h.電話)
    if (pk) byPhone.set(pk, [...(byPhone.get(pk) || []), h.戶號])
    for (const v of h.vehicles || []) {
      if (v.車種 === BIKE) continue
      const pp = plateProblem(v.車號)
      const sp = smallSeatProblem(v)
      if (needsSwap(h.戶號, v))
        add(h.戶號, WARN_TYPE.SWAP_SEAT, `第 ${v.第幾輛} 輛配到的車位 ${v.車位編號} 離本棟較遠（第二輪電腦選號的系統問題）。請問住戶要不要換到本棟附近的小位：要換 → 到車位維護頁改指派，換好後這則提醒會自動消失；不換 → 按右邊「已處理」並備註「不換」。費用不變，已簽的使用書要更正車位號`)
      if (sp) add(h.戶號, WARN_TYPE.SMALL_SEAT, sp)
      if (pp) add(h.戶號, WARN_TYPE.PLATE, `車號「${v.車號}」不是車牌，目前被當成機車（會抽機車位、收 1,200 元）。請問住戶這是什麼車：沒有車牌的自行車請改登記為自行車；確實是機車請補上正確車牌`)
      motors.push({ hid: h.戶號, plate: v.車號, key: plateKey(v.車號) })
    }
  }

  for (let i = 0; i < motors.length; i++)
    for (let j = i + 1; j < motors.length; j++) {
      const a = motors[i]
      const b = motors[j]
      if (a.hid === b.hid || !a.key || !b.key) continue
      if (a.key === b.key) {
        add(a.hid, WARN_TYPE.SAME_VEHICLE, `車號 ${a.plate} 與 ${b.hid} 的 ${b.plate} 是同一台車，同一台車不能登記在兩戶。請確認哪一筆正確，另一筆刪除或移除這台車`)
        add(b.hid, WARN_TYPE.SAME_VEHICLE, `車號 ${b.plate} 與 ${a.hid} 的 ${a.plate} 是同一台車，同一台車不能登記在兩戶。請確認哪一筆正確，另一筆刪除或移除這台車`)
      } else if (a.key.length >= 5 && nearPlate(a.key, b.key)) {
        add(a.hid, WARN_TYPE.NEAR_PLATE, `車號 ${a.plate} 與 ${b.hid} 的 ${b.plate} 只差一個字，可能是同一戶重複登記、其中一筆打錯。請向住戶確認`)
        add(b.hid, WARN_TYPE.NEAR_PLATE, `車號 ${b.plate} 與 ${a.hid} 的 ${a.plate} 只差一個字，可能是同一戶重複登記、其中一筆打錯。請向住戶確認`)
      }
    }

  for (const hids of byPhone.values())
    if (hids.length > 1)
      for (const hid of hids)
        add(hid, WARN_TYPE.SAME_PHONE, `與 ${hids.filter((x) => x !== hid).join('、')} 登記同一支電話。請確認是不同戶（同一人有多戶、代家人登記）還是重複登記`)

  return out
}

// 只要文字：Map(戶號 → [警示文字])。
export function rosterWarnings(households, opts = {}) {
  const out = new Map()
  for (const [hid, items] of rosterWarningItems(households, opts)) out.set(hid, items.map((w) => w.text))
  return out
}
