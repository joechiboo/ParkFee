// 前端判斷登記時窗：登記頁、選位頁截止後改唯讀。
// 日期與判斷直接用後端那一份（supabase/functions/_shared/window.ts），不另抄一份免得兩邊改不同步。
// ⚠️ 後端可用 CLAIM_WINDOW secret 臨時延長，前端不知道；真的延長時要一起改 DEFAULT_WINDOW 重新部署前端。
// 管理員（櫃台補登、名冊代改）不受限，由各頁自己判斷。
import { closedMessage, DEFAULT_WINDOW } from '../../supabase/functions/_shared/window.ts'

// 回傳 null＝開放中；否則回顯示用的截止訊息。
export function windowClosedMessage(label, nowMs = Date.now()) {
  return closedMessage(DEFAULT_WINDOW, nowMs, label)
}
