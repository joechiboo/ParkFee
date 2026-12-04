// Edge Function 共用：CORS、JSON 回應、admin（service_role）client、整戶查詢、管理員驗證。
import { createClient, type SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { isBikeVehicleKey, normalizeHousehold, normalizeTWPlate, plateKey } from './normalize.ts'

// 額外管理員戶號：真實戶號 + 已登記車牌登入即可管理（免共用密碼）。要加管理員就改這裡。
const ADMIN_HOUSEHOLDS = ['H3-6']

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*', // 之後可收斂為 GitHub Pages 來源
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

// service_role client：繞過 RLS。SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 由平台自動注入。
export function adminClient(): SupabaseClient {
  return createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  )
}

// 管理員驗證（寫入/管理讀取用）。任一條成立即通過：
//   A 路：password === ADMIN_PASSWORD secret（admin 帳號用）。
//   B 路：戶號在白名單 + 認證車號確屬該戶（擁有權；H3-6 等真實戶號用，免密碼）。
export async function verifyAdmin(
  db: SupabaseClient,
  body: { password?: string; 戶號?: string; 認證車號?: string },
): Promise<boolean> {
  const secret = Deno.env.get('ADMIN_PASSWORD')
  if (secret && String(body?.password ?? '') === secret) return true // A 路：密碼
  const hid = normalizeHousehold(body?.戶號)
  const plate = await storedPlate(db, body?.認證車號)
  if (!hid || !plate || !ADMIN_HOUSEHOLDS.includes(hid)) return false
  const { data } = await db.from('vehicle').select('戶號').eq('車號', plate).maybeSingle() // B 路：車牌擁有權
  return !!data && data.戶號 === hid
}

// 住戶或管理員打的車號 → 資料庫裡實際存的車號（11/17）。
//   先照整理後的字串找；找不到再忽略連字號比對。車號整理規則改過（保留住戶打的連字號位置），
//   舊資料可能存成另一種寫法，比對時不能因為連字號位置不同就說查無此車。找不到就回整理後的字串。
export async function storedPlate(db: SupabaseClient, raw: unknown): Promise<string> {
  const plate = normalizeTWPlate(raw)
  if (!plate || isBikeVehicleKey(plate)) return plate
  const { data: exact } = await db.from('vehicle').select('車號').eq('車號', plate).maybeSingle()
  if (exact) return plate
  const key = plateKey(plate)
  const { data } = await db.from('vehicle').select('車號').neq('車種', '自行車')
  return (data ?? []).find((v) => plateKey(v.車號) === key)?.車號 ?? plate
}

// 擁有權驗證（編輯登記、改志願用）：認證車號（登入時用的車號）須「目前」屬於該戶。
// 自行車的合成車號不算憑證（住戶不會知道），故**純自行車戶無法線上編輯**，一律臨櫃由物業處理。
// 電話當憑證已否決（2026-08-19），不再提供第二條路。
export async function verifyOwnership(
  db: SupabaseClient,
  hid: string,
  body: { 認證車號?: string },
): Promise<boolean> {
  const plate = await storedPlate(db, body?.認證車號)
  if (!plate || isBikeVehicleKey(plate)) return false
  const { data } = await db.from('vehicle').select('戶號').eq('車號', plate).maybeSingle()
  return !!data && data.戶號 === hid
}

// 取整戶（含車輛，依第幾輛排序）；找不到回 null。
export async function fetchHousehold(db: SupabaseClient, hid: string) {
  const { data: h } = await db
    .from('household')
    .select('戶號, 電話, created_at, 車位志願, 志願落選保底, 社宅, 工作人員')
    .eq('戶號', hid)
    .maybeSingle()
  if (!h) return null
  const { data: vehicles } = await db
    .from('vehicle')
    .select(
      '車號, 戶號, 車種, 第幾輛, 身障, 志願小位, 特徵, 車位編號, 車位類型, 配位狀態, 簽約期限, 已繳費, 簽約日期',
    )
    .eq('戶號', hid)
    .order('車種')
    .order('第幾輛')
  return {
    戶號: h.戶號,
    電話: h.電話,
    createdAt: h.created_at,
    車位志願: h.車位志願 ?? [],
    志願落選保底: !!h.志願落選保底,
    社宅: !!h.社宅, // 社會住宅住戶：限公益位（2026-08-16 Q7）
    工作人員: !!h.工作人員, // 社區工作人員：配位排住戶之後、免收費（辦法伍二（十二））
    // ⚠️ 這兩個旗標必須回傳，否則住戶登入後編輯登記時前端讀不到 → 送出即被清成 false
    vehicles: vehicles ?? [],
  }
}

// ── 稽核流水帳（見 migrations/0013_audit_log.sql）────────────────────────────
// 記「誰、對誰、做了什麼、成不成功」。**detail 不得含個資**——只放筆數等摘要，
// 寫進名冊內容等於在 DB 裡再複製一份個資。
//
// 永不拋錯：稽核失敗不該讓使用者的操作跟著失敗（記錄是輔助，不是主流程）。
// 寫不進去時只在平台 log 留一筆，方便事後發現稽核斷掉。
export async function audit(
  db: SupabaseClient,
  action: string,
  opts: { body?: { password?: string; 戶號?: string }; target?: string; ok?: boolean; detail?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    // 單一共用密碼追不到人；管理員戶號＋車牌這種才記得出是誰。
    // 前端 adminAuth() 兩條路都會把登入時車號欄的內容塞進 password（H3-6 塞的是車牌），
    // 所以要比對真的是管理員密碼才記 'password'，否則記戶號（2026-11-26 前 H3-6 也被記成 password）。
    const secret = Deno.env.get('ADMIN_PASSWORD')
    const byPassword = !!secret && String(opts.body?.password ?? '') === secret
    const actor = byPassword ? 'password' : normalizeHousehold(opts.body?.戶號) || (opts.body?.password ? 'password?' : '?')
    await db.from('audit_log').insert({
      action,
      actor,
      target: String(opts.target ?? '-'),
      ok: opts.ok !== false,
      detail: opts.detail ?? {},
    })
  } catch (e) {
    console.error('audit failed:', action, e)
  }
}
