-- 事工可以拖拉排序：顺序存在 sort_order，序号照顺序自动编。
-- 1. renumber：同一组同一年，照「类别 → sort_order（没有的排最后）→ 建立先后」编号，同时把 sort_order 整理成 1、2、3…
-- 2. 新 RPC reorder_ministries：传入这一组拖拉后的完整顺序。
-- 3. save_ministry_plan 不再把 sort_order 清空（画面不送这个栏位）。
-- 4. 现有资料：sort_order 照目前的序号设定，序号不会变。

create or replace function private.renumber_ministries(p_year int, p_group text) returns void
language sql set search_path = '' as $$
  with o as (
    select id, row_number() over (order by array_position(private.ministry_categories(), category), sort_order nulls last, id) rn
      from public.ministries
     where year = p_year and grp = p_group and status <> '已停用'),
  w as (
    select id, rn, (select greatest(array_position(private.ministry_groups(), p_group), 1)) || '.' || rn want from o)
  update public.ministries m set serial = w.want, sort_order = w.rn
    from w where m.id = w.id and (m.serial is distinct from w.want or m.sort_order is distinct from w.rn)
$$;

create or replace function public.save_ministry_plan(p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); m public.ministries; v_year int := (p_data ->> 'year')::int;
  v_group text := private.norm_group(p_data ->> 'group'); v_cat text := btrim(coalesce(p_data ->> 'category', ''));
  v_id text := nullif(btrim(coalesce(p_data ->> 'ministryId', '')), ''); v_new boolean := false;
  v_old_year int; v_old_group text;
begin
  if v_year is null then raise exception '年份不能为空。'; end if;
  if not (v_group = any (private.ministry_groups())) then raise exception '组别不正确。'; end if;
  if not (v_cat = any (private.ministry_categories())) then raise exception '类别不正确。'; end if;
  if private.clip(p_data ->> 'name', 200) = '' then raise exception '请填写事工名称。'; end if;
  perform private.require_edit_group(s, v_group, v_year);
  perform pg_advisory_xact_lock(hashtext('ministry_serial'), v_year);
  if v_id is not null then
    select * into m from public.ministries where id = v_id for update;
    if not found then raise exception '找不到这个事工。'; end if;
    perform private.require_edit_group(s, m.grp, m.year);   -- 原本那一组也要有权限
    v_old_year := m.year; v_old_group := m.grp;
  else
    insert into public.ministries (year, grp, category, name, created_by)
    values (v_year, v_group, v_cat, private.clip(p_data ->> 'name', 200), s ->> 'name')
    returning * into m;
    v_new := true;
  end if;
  update public.ministries set year = v_year, grp = v_group, category = v_cat,
    name = private.clip(p_data ->> 'name', 200), purpose = left(coalesce(p_data ->> 'purpose', ''), 4000),
    method = left(coalesce(p_data ->> 'method', ''), 4000), target = left(coalesce(p_data ->> 'target', ''), 2000),
    planned_date = private.parse_date(p_data ->> 'plannedDate'), budget = private.parse_num(p_data ->> 'budget'),
    pic = private.clip(p_data ->> 'pic', 200), event_id = private.clip(p_data ->> 'eventId', 200),
    status = coalesce(nullif(private.clip(p_data ->> 'status', 20), ''), '计划中'),
    -- 顺序由拖拉决定（画面不送 sortOrder）；换了组别 / 类别 / 年份就排到新类别的最后
    sort_order = case when (year, grp, category) is distinct from (v_year, v_group, v_cat) then null else sort_order end,
    remark = left(coalesce(p_data ->> 'remark', ''), 2000), updated_by = s ->> 'name', updated_at = now()
  where id = m.id;
  -- 序号：重新编这一组（换了组别 / 年份的话，原本那一组也重编）
  perform private.renumber_ministries(v_year, v_group);
  if v_old_group is not null and (v_old_year, v_old_group) is distinct from (v_year, v_group) then
    perform private.renumber_ministries(v_old_year, v_old_group);
  end if;
  select * into m from public.ministries where id = m.id;
  perform private.log(s, case when v_new then '新增事工' else '更新事工' end, '事工', m.id, m.grp || '｜' || m.name);
  return jsonb_build_object('success', true, 'ministryId', m.id, 'ministry', private.ministry_json(m),
                            'message', case when v_new then '事工已建立。' else '事工已更新。' end);
end $$;

-- 拖拉排序：p_ids = 这一组这一年所有事工（不含已删除）的新顺序
create or replace function public.reorder_ministries(p_year int, p_group text, p_ids text[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); v_group text := private.norm_group(p_group); v_cur text[];
begin
  if p_year is null or not (v_group = any (private.ministry_groups())) then raise exception '组别不正确。'; end if;
  perform private.require_edit_group(s, v_group, p_year);
  perform pg_advisory_xact_lock(hashtext('ministry_serial'), p_year);
  select coalesce(array_agg(id order by id), '{}') into v_cur from (
    select id from public.ministries where year = p_year and grp = v_group and status <> '已停用' for update) x;
  if p_ids is null or cardinality(p_ids) <> cardinality(v_cur)
     or (select array_agg(distinct i order by i) from unnest(p_ids) i) is distinct from v_cur then
    raise exception '事工清单已经有变动，请重新整理页面再排。';
  end if;
  update public.ministries set sort_order = array_position(p_ids, id), updated_at = now()
   where year = p_year and grp = v_group and status <> '已停用';
  perform private.renumber_ministries(p_year, v_group);
  perform private.log(s, '调整事工顺序', '事工', p_year || '-' || v_group, '');
  return jsonb_build_object('success', true, 'message', '顺序已保存，序号已更新。',
    'serials', (select jsonb_object_agg(id, serial) from public.ministries where year = p_year and grp = v_group and status <> '已停用'));
end $$;

revoke all on function public.reorder_ministries(int, text, text[]) from public, anon;
grant execute on function public.reorder_ministries(int, text, text[]) to authenticated;

-- 现有资料：sort_order 照目前的序号（序号已经是连续的，所以不会变）
update public.ministries set sort_order = nullif(substring(serial from '\.(\d+)$'), '')::numeric where status <> '已停用';
do $$
declare r record;
begin
  for r in select distinct year, grp from public.ministries where status <> '已停用' loop
    perform private.renumber_ministries(r.year, r.grp);
  end loop;
end $$;
