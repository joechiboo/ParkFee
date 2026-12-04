-- 使用書（承諾書）簽約日期（2026-12-04）。
--
-- 【為什麼】第一輪抽完後住戶要到管理中心簽使用書並繳費。繳費已有 已繳費／繳費來源，簽了沒有卻只在秘書的紙本上，
--   沒辦法統計「繳了幾台、簽了幾台」，也篩不出「已繳費但還沒簽」要聯繫的住戶。
--
-- 【做什麼】
--   ① vehicle 加 簽約日期（date，null＝還沒簽）。一台車一筆，機車、自行車都有（自行車免費但一樣要簽）。
--      注意和既有的 簽約期限（text，繳費簽約的截止日）是兩回事。
--   ② app_update_household 的配位快照與還原補上這一欄——名冊頁代改／住戶編輯是整批刪掉再插回，
--      不補的話每編輯一次，簽約日期就被清空（0019 補 繳費來源／繳費時間 是同一個洞）。
--      和其他配位欄位一樣依車號接回；取消志願小位的車連同簽約日期一起清掉。
--   回傳型別不變（jsonb），可以直接 create or replace。

alter table public.vehicle add column if not exists 簽約日期 date;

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

  -- 這次要取消的線上志願小位：原本旗標 true＋配位狀態志願小位＋有格號，車還在，新旗標 false
  select coalesce(jsonb_agg(jsonb_build_object('車號', o.車號, '車位編號', o.車位編號, '已繳費', coalesce(o.已繳費, false))), '[]'::jsonb)
    into released
  from jsonb_to_recordset(old_v) as o(車號 text, 志願小位 boolean, 車位編號 text, 配位狀態 text, 已繳費 boolean)
  join jsonb_to_recordset(p_vehicles) as n(車號 text, 志願小位 boolean) on n.車號 = o.車號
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
          not exists (select 1 from jsonb_to_recordset(p_vehicles) as n(車號 text) where n.車號 = o.車號)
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

  -- 留下來的車：把配位欄位原封還原（取消志願小位的車除外，維持空白＝回到一般抽籤）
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
   where v.戶號 = p_hid
     and v.車號 = o.車號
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
