// POST /assign-seat —— 物業指派/解除「保留．志願小位．無障礙」車位（抽籤前確定+繳費）。
// 🔒 需管理員密碼（ADMIN_PASSWORD）。安全分流：
//   - 車位 id 寫公開的 locked_seat（選位/抽籤排除用，無個資）。
//   - 戶號/車號/繳費 寫 RLS deny-all 的 vehicle（只該戶 login 或本函式讀得到）。
// op：
//   list   → 回傳目前鎖定清單 + 各位指派（管理員專屬讀，含個資）。
//   assign → 鎖定該位；若帶車號則把該車指派到此位（寫 vehicle）。重機要再帶 配對車位，一次佔兩格。
//   unlock → 解鎖該位；若帶車號則清掉該車的指派（重機兩格一起解）。帶 放棄:true 時該車留「視同放棄」。
//   pay    → 批次標繳費（12/11、12/26 社區幫對帳）：按戶號把該戶已配到位的機車 已繳費 設為 true/false，
//            並記 繳費來源（例「社區幫第一輪 2026-12-11」）與 繳費時間；稽核 pay.batch 只記筆數。
import { corsHeaders, json, adminClient, verifyAdmin, audit, storedPlate } from '../_shared/http.ts'
import { normalizeHousehold } from '../_shared/normalize.ts'
import { holderOf, planAssign, seatIdsOf, seatKeysOf } from '../_shared/seat-holder.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'method not allowed' }, 405)

  try {
    const body = await req.json()
    const db = adminClient()
    if (!(await verifyAdmin(db, body))) return json({ error: '管理員驗證失敗' }, 403)
    const op = body.op

    if (op === 'list') {
      // 「不可選」的位 = locked_seat（物業指派/保留/維修） ∪ vehicle 已分配（抽籤回填）。
      // → 抽籤後物業代選落選戶時，不會誤選到中籤者已得的位。
      const { data: locks } = await db.from('locked_seat').select('車位編號')
      const lockedIds = new Set((locks || []).map((l: { 車位編號: string }) => String(l.車位編號)))

      const { data: vs } = await db
        .from('vehicle')
        .select('車號, 戶號, 車種, 特徵, 車位編號, 配位狀態, 已繳費, 繳費來源, 簽約期限, 簽約日期')
        .not('車位編號', 'is', null)

      // 一台車的車位編號可能是「150、151」(重機雙位) → 逐位攤平到 seat→vehicle。
      // 自行車存的是地面號碼，和機車撞號 → 鍵改成 B017（2026-12-02：自行車 17 曾顯示在機車位 17 上）。
      const bySeat = new Map<string, Record<string, unknown>>()
      for (const v of vs || []) {
        for (const id of seatKeysOf(v)) bySeat.set(id, v)
      }

      const allIds = new Set<string>([...lockedIds, ...bySeat.keys()])
      const assignments = [...allIds].map((id) => {
        const v = bySeat.get(id)
        return {
          車位編號: id,
          戶號: v?.戶號 ?? null,
          車號: v?.車號 ?? null,
          車種: v?.車種 ?? null,
          特徵: v?.特徵 ?? null, // 自行車沒有車牌，維護頁靠特徵認車
          配位狀態: v?.配位狀態 ?? null,
          已繳費: v?.已繳費 ?? false,
          繳費來源: v?.繳費來源 ?? null, // 櫃台指派／社區幫 <日期>（批次）
          簽約期限: v?.簽約期限 ?? null, // 未繳費批次解除用：期限已過＝逾期
          簽約日期: v?.簽約日期 ?? null, // 使用書簽約日期（null＝還沒簽）；寫入走 rename-household op=sign
          locked: lockedIds.has(id), // true＝物業鎖定(可解鎖)；false＝抽籤分配(僅顯示、不可解鎖)
        }
      })
      return json({ assignments })
    }

    if (op === 'pay') {
      // 批次標繳費：社區幫一戶一張帳單，帳單上的車＝該戶已配到位的機車，所以只標有車位編號者。
      // 兩輪分開收費（2026-11-05）：第一輪繳了不可連帶把還沒配位的第 2 台標成已繳，否則第二輪會漏收。
      // 只動狀態不同的車：已繳者保留原本的來源與時間（櫃台指派、第一輪），撤回只撤這個來源標的。
      // 來源字串必填（例「社區幫第一輪 2026-12-11」），寫進每台車的 繳費來源 → 維護頁看得出是批次標的。
      const 來源 = String(body.來源 ?? '').trim()
      if (!來源) return json({ error: '缺少 來源（例：社區幫第一輪 2026-12-11）' }, 400)
      const raw = Array.isArray(body.戶號列表) ? body.戶號列表 : []
      const ids = [...new Set(raw.map((h: unknown) => normalizeHousehold(h)).filter(Boolean))]
      if (!ids.length) return json({ error: '戶號列表為空' }, 400)
      if (ids.length > 800) return json({ error: '一次最多 800 戶' }, 400)
      const paid = body.已繳費 !== false // 預設標已繳；帶 已繳費:false 可整批撤回（例如標錯來源重跑）

      // 先查哪些戶有已配位的機車，才能回報對不上的戶給腳本印出來核對。
      const { data: vs, error: qErr } = await db
        .from('vehicle')
        .select('戶號, 車號')
        .in('戶號', ids)
        .neq('車種', '自行車')
        .not('車位編號', 'is', null)
      if (qErr) return json({ error: qErr.message }, 400)
      const found = new Set((vs || []).map((v: { 戶號: string }) => v.戶號))
      const hit = ids.filter((h) => found.has(h))
      const miss = ids.filter((h) => !found.has(h))

      let 台數 = 0
      if (hit.length) {
        const base = db
          .from('vehicle')
          .update({
            已繳費: paid,
            繳費來源: paid ? 來源 : null,
            繳費時間: paid ? new Date().toISOString() : null,
          })
          .in('戶號', hit)
          .neq('車種', '自行車')
          .not('車位編號', 'is', null)
        const scoped = paid ? base.eq('已繳費', false) : base.eq('繳費來源', 來源)
        const { data: upd, error: uErr } = await scoped.select('車號')
        if (uErr) return json({ error: uErr.message }, 400)
        台數 = (upd || []).length
      }
      // 稽核只記筆數與來源，不記戶號清單（detail 不放個資；要查哪一戶看 vehicle.繳費來源）。
      await audit(db, 'pay.batch', {
        body,
        target: 來源,
        detail: { 已繳費: paid, 戶數: hit.length, 台數, 查無戶號: miss.length },
      })
      return json({ ok: true, 已繳費: paid, 戶數: hit.length, 台數, 查無戶號: miss })
    }

    const seat = String(body.車位編號 ?? '').trim()
    if (!seat) return json({ error: '缺少車位編號' }, 400)
    const plate = await storedPlate(db, body.車號) // 管理員打的車號對到資料庫實際存的（忽略連字號位置，11/17）

    if (op === 'assign') {
      const pair = String(body.配對車位 ?? '').trim()
      const { data: current } = plate
        ? await db.from('vehicle').select('車種, 車位編號').eq('車號', plate).maybeSingle()
        : { data: null }
      const plan = planAssign(seat, pair, current)
      if ('error' in plan) return json({ error: plan.error }, 400)
      const seatIds = plan.ids
      const currentIds = seatIdsOf(current?.車位編號)

      // 這格已掛別台車就擋下（住戶線上鎖定、抽籤結果、櫃台先前指派），避免同格配給第二人。
      // 只改同一台車的狀態或繳費不受影響。要換人請先解除。
      const conflict = async (id: string) => {
        if (!plate) return null
        const { data } = await db
          .from('vehicle')
          .select('車號, 戶號, 車位編號')
          .neq('車種', '自行車') // 自行車位號碼和機車撞號，不算佔用機車位
          .like('車位編號', `%${id}%`)
        const h = holderOf(data, id)
        return h && h.車號 !== plate ? h : null
      }
      const taken = (id: string, h: { 戶號: string; 車號: string }) =>
        json({ error: `車位 ${id} 已由 ${h.戶號}（${h.車號}）持有，請先解除或改選其他車位`, taken: true }, 409)
      for (const id of seatIds) {
        const before = await conflict(id)
        if (before) return taken(id, before)
      }

      // 公益位資格檢查（2026-08-16 Q7）：公益位＝社宅戶專用，一般戶不得承租；
      // 反之社宅戶亦不應被指派到一般位。物業指派會繞過配位引擎的分流，故在此攔一次。
      // 車位是否公益由前端帶入（公益編號清單在前端 seat-id.js／spaces.js）；管理員為可信端，
      // 此處目的是防手誤而非防惡意 → 不符時回 needsConfirm，前端確認後帶 強制:true 再送。
      if (plate && !body.強制) {
        const { data: v } = await db.from('vehicle').select('戶號').eq('車號', plate).maybeSingle()
        if (v?.戶號) {
          const { data: h } = await db
            .from('household')
            .select('社宅')
            .eq('戶號', v.戶號)
            .maybeSingle()
          const isSocial = h?.社宅 === true
          const isPublicSeat = body.車位公益 === true
          if (isSocial !== isPublicSeat) {
            return json({
              needsConfirm: true,
              error: isSocial
                ? `${v.戶號} 是社會住宅住戶，依辦法伍二（二）限承租公益設施車位，此位並非公益位。`
                : `車位 ${seat} 為公益設施車位（社宅戶專用），${v.戶號} 並非社會住宅住戶。`,
            }, 409)
          }
        }
      }
      // 與 claim-seat 同樣靠主鍵互斥：撞鍵代表這格已鎖，要再查一次是不是剛被住戶選走。
      // 重機兩格要嘛都鎖、要嘛都不鎖：第二格失敗就還原這次新鎖的格。
      const fresh: string[] = []
      const rollback = async () => {
        if (fresh.length) await db.from('locked_seat').delete().in('車位編號', fresh)
      }
      for (const id of seatIds) {
        const { error: lkErr } = await db.from('locked_seat').insert({ 車位編號: id })
        if (!lkErr) {
          fresh.push(id)
          continue
        }
        if (lkErr.code !== '23505') {
          await rollback()
          return json({ error: lkErr.message }, 400)
        }
        const after = await conflict(id)
        if (after) {
          await rollback()
          return taken(id, after)
        }
        // 主格是管理員自己點的，可以指派到保留位；相鄰格已鎖（動線、維修）就不能順手佔走。
        if (id === pair && !currentIds.includes(id)) {
          await rollback()
          return json({ error: `相鄰車位 ${id} 已鎖定，請改選其他車位`, taken: true }, 409)
        }
      }
      if (plate) {
        const { error: vErr } = await db
          .from('vehicle')
          .update({
            車位編號: seatIds.join('、'),
            車位類型: body.車位類型 || null,
            配位狀態: body.配位狀態 || '分配',
            已繳費: !!body.已繳費,
            // 櫃台當場收的才標「櫃台指派」；沒勾就清空來源（避免留著舊的社區幫來源誤導）。
            繳費來源: body.已繳費 ? '櫃台指派' : null,
            繳費時間: body.已繳費 ? new Date().toISOString() : null,
          })
          .eq('車號', plate)
        if (vErr) return json({ error: vErr.message }, 400)
        // 換格時把舊格的鎖放掉，否則舊格會變成沒人持有卻選不到的格。
        const dropped = currentIds.filter((id) => !seatIds.includes(id))
        if (dropped.length) await db.from('locked_seat').delete().in('車位編號', dropped)
      }
      // 稽核：指派同時會寫入繳費狀態 → 住戶日後爭執「我明明繳了」時可回溯。
      await audit(db, 'seat.assign', {
        body,
        target: seatIds.join('、'),
        detail: { 車號: plate || '-', 車位類型: body.車位類型 || '-', 已繳費: !!body.已繳費, 強制: !!body.強制 },
      })
      return json({ ok: true })
    }

    if (op === 'unlock') {
      const 放棄 = body.放棄 === true
      // 重機佔兩格：解其中一格就兩格一起解，不留下沒人持有的鎖。
      let released = [seat]
      if (plate) {
        const { data: v } = await db.from('vehicle').select('車位編號').eq('車號', plate).maybeSingle()
        const ids = seatIdsOf(v?.車位編號)
        if (ids.includes(seat)) released = ids
      }
      const { error: dErr } = await db.from('locked_seat').delete().in('車位編號', released)
      if (dErr) return json({ error: dErr.message }, 400)
      if (plate) {
        await db
          .from('vehicle')
          // 放棄＝逾期未繳：留下狀態，第二輪才不會把這台當成沒配到而重新抽到。
          .update({ 車位編號: null, 車位類型: null, 配位狀態: 放棄 ? '視同放棄' : null, 已繳費: false, 繳費來源: null, 繳費時間: null, 簽約期限: null, 簽約日期: null })
          .eq('車號', plate)
      }
      // 稽核：解除會一併清掉繳費狀態 → 誤解或爭議時要查得出是誰、何時解的。
      await audit(db, 'seat.unlock', { body, target: released.join('、'), detail: { 車號: plate || '-', 放棄 } })
      return json({ ok: true, released })
    }

    return json({ error: '未知 op' }, 400)
  } catch (e) {
    console.error('assign-seat error:', e)
    return json({ error: '伺服器錯誤，請稍後再試' }, 500)
  }
})
