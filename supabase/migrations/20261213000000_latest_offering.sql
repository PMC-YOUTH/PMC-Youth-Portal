-- 总览「上次聚会」：财政最新一个日期的奉献纪录（日期、聚会、人数、奉献金额）。
-- 所有当届在任职员都看得到（用户决定）；卸任 / 没有任期 / 匿名看不到。
-- 已在财政交易里删除（作废）的奉献不算。同一天有几笔：金额加总，人数取最大（同一场聚会分开记现金和转账时不会重复算人数）。
create or replace function public.get_latest_offering() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); v_date date; r record;
begin
  select max(o.offering_date) into v_date
    from public.offerings o
   where exists (select 1 from public.finance_txns t where t.ref_id = o.id and t.voided_at is null);
  if v_date is null then return jsonb_build_object('success', true, 'offering', null); end if;

  select sum(o.amount) as amount, max(o.attendance) as attendance,
         string_agg(distinct nullif(o.event_name, ''), '、') as event_name
    into r
    from public.offerings o
   where o.offering_date = v_date
     and exists (select 1 from public.finance_txns t where t.ref_id = o.id and t.voided_at is null);

  return jsonb_build_object('success', true, 'offering', jsonb_build_object(
    'date', to_char(v_date, 'YYYY-MM-DD'), 'eventName', coalesce(r.event_name, ''),
    'attendance', r.attendance, 'amount', r.amount));
end $$;

revoke all on function public.get_latest_offering() from public, anon;
grant execute on function public.get_latest_offering() to authenticated;
