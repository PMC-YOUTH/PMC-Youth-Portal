-- 总览「上次聚会人数 / 上次奉献」只算当届年份的奉献纪录（跟「节目总数」一样）；
-- 交接到新一届、还没有新一届的奉献纪录时回传 null，画面显示 0。
create or replace function public.get_latest_offering() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); v_cy int := private.current_year();
  v_from date := make_date(v_cy, 1, 1); v_to date := make_date(v_cy + 1, 1, 1); v_date date; r record;
begin
  select max(o.offering_date) into v_date
    from public.offerings o
   where o.offering_date >= v_from and o.offering_date < v_to
     and exists (select 1 from public.finance_txns t where t.ref_id = o.id and t.voided_at is null);
  if v_date is null then return jsonb_build_object('success', true, 'termYear', v_cy, 'offering', null); end if;

  select sum(o.amount) as amount, max(o.attendance) as attendance,
         string_agg(distinct nullif(o.event_name, ''), '、') as event_name
    into r
    from public.offerings o
   where o.offering_date = v_date
     and exists (select 1 from public.finance_txns t where t.ref_id = o.id and t.voided_at is null);

  return jsonb_build_object('success', true, 'termYear', v_cy, 'offering', jsonb_build_object(
    'date', to_char(v_date, 'YYYY-MM-DD'), 'eventName', coalesce(r.event_name, ''),
    'attendance', r.attendance, 'amount', r.amount));
end $$;

revoke all on function public.get_latest_offering() from public, anon;
grant execute on function public.get_latest_offering() to authenticated;
