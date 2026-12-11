-- 名冊頁／住戶編輯改車號時，保留該車的車位、繳費與簽約日期（2026-12-11）。
--
-- 【為什麼】app_update_household 是整批刪掉再插回，配位欄位「依車號」接回（0012、0019、0020）。
--   車號一改，新車號對不到舊資料，等同「舊車刪除、加一台新車」：車位清空、車位鎖釋放，
--   已繳費／繳費來源／簽約日期一起掉。12/11 H7-8 在名冊頁更正車號就丟了車位，
--   社區幫已繳卻對不到車；沒補回的話第二輪會被當成第 1 輛落空重抽。11 月也踩過，當時只記成注意事項。
--
-- 【做什麼】多一步「舊車 → 新車」的對應（v_map），之後的釋放、還原都走這張對應表：
--   ① 車號還在 → 對到自己（行為不變；調換輛次時車位仍跟著車號走）。
--   ② 車號不見了，但同一個位置（機車、同車種、同第幾輛）換成一個「本戶原本沒有」的新車號
--      → 視為同一台車換車號（更正筆誤或換車），配位欄位接到新車號，車位鎖不釋放。
--   ③ 其餘 → 真的移除，照舊釋放車位鎖。
--   機車的 (戶號, 第幾輛) 有唯一索引（0009），所以 ② 最多對到一台。
--   車種變了（一般 ↔ 重機）不算換車號：重機要的車位不同，回到抽籤。
--   自行車的車號是綁戶號與順位的合成鍵，不會「改車號」，不走 ②。
--
-- 【規則面】住戶換新車、填在原本那一格，車位跟著過去（車位是給該戶該順位的）。2026-12-11 使用者同意。
--
-- 回傳型別不變（jsonb），可以直接 create or replace。

create or replace function public.app_update_household(
  p_hid text,
  p_phone text,
  p_vehicles jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  conflict text;
  old_v jsonb;
  v_map jsonb;
  released jsonb;
begin
  if not exists (select 1 from household where 戶號 = p_hid) then
    raise exception '戶號 % 尚未登記，無法編輯', p_hid;
  end if;

  -- 有無車號被「其他戶」占用（排除本戶舊車；本戶舊車稍後整批刪除再插回，不算衝突）
  select string_agg(x.車號, ', ')
    into conflict
  from jsonb_to_recordset(p_vehicles) as x(車號 text)
  join vehicle vv on vv.車號 = x.車號 and vv.戶號 <> p_hid;

  if conflict is not null then
    raise exception '車號 % 已被其他戶登記', conflict;
  end if;

  -- 快照本戶目前的車輛（含配位欄位；下面的整批刪除會一併帶走）
  select coalesce(jsonb_agg(to_jsonb(o) order by o.車種 = '自行車', o.第幾輛), '[]'::jsonb)
    into old_v
  from (
    select 車號, 車種, 第幾輛, 志願小位, 車位編號, 車位類型, 配位狀態, 簽約期限, 已繳費, 繳費來源, 繳費時間, 簽約日期
      from vehicle
     where 戶號 = p_hid
  ) o;

  -- 舊車 → 新車的對應：{ 舊: 舊車號, 新: 新車號 }。對不到的舊車（真的被移除）不在表內。
  select coalesce(jsonb_agg(jsonb_build_object('舊', o.車號, '新', coalesce(same.車號, ren.車號))), '[]'::jsonb)
    into v_map
  from jsonb_to_recordset(old_v) as o(車號 text, 車種 text, 第幾輛 int)
  left join jsonb_to_recordset(p_vehicles) as same(車號 text) on same.車號 = o.車號
  left join lateral (
    select n.車號
      from jsonb_to_recordset(p_vehicles) as n(車號 text, 車種 text, 第幾輛 int)
     where same.車號 is null
       and o.車種 <> '自行車'
       and n.車種 = o.車種
       and n.第幾輛 = o.第幾輛
       and not exists (select 1 from jsonb_to_recordset(old_v) as o2(車號 text) where o2.車號 = n.車號)
     limit 1
  ) ren on true
  where coalesce(same.車號, ren.車號) is not null;

  -- 這次要取消的線上志願小位：原本旗標 true＋配位狀態志願小位＋有格號，車還在（含換車號），新旗標 false
  select coalesce(jsonb_agg(jsonb_build_object('車號', o.車號, '車位編號', o.車位編號, '已繳費', coalesce(o.已繳費, false))), '[]'::jsonb)
    into released
  from jsonb_to_recordset(old_v) as o(車號 text, 志願小位 boolean, 車位編號 text, 配位狀態 text, 已繳費 boolean)
  join jsonb_to_recordset(v_map) as m("舊" text, "新" text) on m."舊" = o.車號
  join jsonb_to_recordset(p_vehicles) as n(車號 text, 志願小位 boolean) on n.車號 = m."新"
  where o.配位狀態 = '志願小位'
    and coalesce(o.志願小位, false)
    and coalesce(o.車位編號, '') <> ''
    and not coalesce(n.志願小位, false);

  if exists (select 1 from jsonb_array_elements(released) r where (r->>'已繳費')::boolean) then
    raise exception '已繳費的志願小位不能用取消勾選放掉，請到車位維護頁解除（退費走線下）';
  end if;

  -- 被移除的車、以及取消志願小位的車：釋放車位鎖，否則該位變成沒人認領的孤鎖
  delete from locked_seat
   where 車位編號 in (
     select btrim(s)
       from jsonb_to_recordset(old_v) as o(車號 text, 車位編號 text)
       cross join lateral unnest(string_to_array(o.車位編號, '、')) as s
      where coalesce(o.車位編號, '') <> ''
        and btrim(s) <> ''
        and (
          not exists (select 1 from jsonb_to_recordset(v_map) as m("舊" text) where m."舊" = o.車號)
          or exists (select 1 from jsonb_array_elements(released) r where r->>'車號' = o.車號)
        )
   );

  -- 整批取代
  delete from vehicle where 戶號 = p_hid;

  insert into vehicle (車號, 戶號, 車種, 第幾輛, 身障, 志願小位, 特徵)
  select x.車號, p_hid, x.車種, x.第幾輛, x.身障, x.志願小位, coalesce(x.特徵, '')
  from jsonb_to_recordset(p_vehicles) as x(
    車號 text, 車種 text, 第幾輛 int, 身障 boolean, 志願小位 boolean, 特徵 text
  );

  -- 留下來的車（含換車號）：把配位欄位原封還原（取消志願小位的車除外，維持空白＝回到一般抽籤）
  update vehicle v
     set 車位編號 = o.車位編號,
         車位類型 = o.車位類型,
         配位狀態 = o.配位狀態,
         簽約期限 = o.簽約期限,
         已繳費   = coalesce(o.已繳費, false),
         繳費來源 = o.繳費來源,
         繳費時間 = o.繳費時間,
         簽約日期 = o.簽約日期
    from jsonb_to_recordset(old_v) as o(
      車號 text, 車位編號 text, 車位類型 text, 配位狀態 text, 簽約期限 text, 已繳費 boolean, 繳費來源 text, 繳費時間 timestamptz, 簽約日期 date
    )
    join jsonb_to_recordset(v_map) as m("舊" text, "新" text) on m."舊" = o.車號
   where v.戶號 = p_hid
     and v.車號 = m."新"
     and not exists (select 1 from jsonb_array_elements(released) r where r->>'車號' = o.車號);

  update household set 電話 = p_phone where 戶號 = p_hid;

  return jsonb_build_object(
    'before', old_v,
    'released', (select coalesce(jsonb_agg(r->>'車位編號'), '[]'::jsonb) from jsonb_array_elements(released) r)
  );
end;
$$;

revoke all on function public.app_update_household(text, text, jsonb) from public, anon, authenticated;
grant execute on function public.app_update_household(text, text, jsonb) to service_role;

-- 【套用後自測】在 SQL editor 一次貼上執行，最後 rollback，不留資料。四列都要是 PASS。
-- begin;
-- insert into household (戶號, 電話) values ('Z9-99', '');
-- insert into vehicle (車號, 戶號, 車種, 第幾輛, 車位編號, 車位類型, 配位狀態, 簽約期限, 已繳費, 繳費來源, 簽約日期) values
--   ('TST-0001', 'Z9-99', '一般', 1, '9001', '大', '分配', '12/11', true, '測試', '2026-12-05'),
--   ('TST-0002', 'Z9-99', '一般', 2, '9002', '大', '分配', '12/25', false, null, null);
-- insert into locked_seat (車位編號) values ('9001'), ('9002');
-- -- 第 1 輛換車號、第 2 輛刪除
-- select app_update_household('Z9-99', '', '[{"車號":"TST-0009","車種":"一般","第幾輛":1,"身障":false,"志願小位":false,"特徵":""}]'::jsonb);
-- select '換車號保留車位' as 項目, case when exists (select 1 from vehicle where 車號 = 'TST-0009' and 車位編號 = '9001' and 已繳費 and 繳費來源 = '測試' and 簽約日期 = '2026-12-05') then 'PASS' else 'FAIL' end as 結果
-- union all select '換車號不釋放車位鎖', case when exists (select 1 from locked_seat where 車位編號 = '9001') then 'PASS' else 'FAIL' end
-- union all select '刪除的車釋放車位鎖', case when not exists (select 1 from locked_seat where 車位編號 = '9002') then 'PASS' else 'FAIL' end
-- union all select '舊車號不殘留', case when not exists (select 1 from vehicle where 車號 in ('TST-0001', 'TST-0002')) then 'PASS' else 'FAIL' end;
-- rollback;
