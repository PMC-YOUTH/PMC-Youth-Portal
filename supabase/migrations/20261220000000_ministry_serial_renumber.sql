-- 事工序号由系统管理（画面没有填序号的栏位）：
-- 1. 修 bug：编辑事工时画面不送序号，旧的 save_ministry_plan 会把序号存成空白 → 编辑过的事工序号不见。
-- 2. 每一组每一年的序号自动保持连续：照「牧区青团事工 → 聚会 → 教区 & 年会青团事工」，同类别照建立先后（事工编号）。
--    新增、删除、改组别 / 类别 / 年份之后都重新编号（只改有变动的）。

create or replace function private.renumber_ministries(p_year int, p_group text) returns void
language sql set search_path = '' as $$
  with o as (
    select id, greatest(array_position(private.ministry_groups(), grp), 1) || '.' ||
           row_number() over (order by array_position(private.ministry_categories(), category), id) want
      from public.ministries
     where year = p_year and grp = p_group and status <> '已停用')
  update public.ministries m set serial = o.want from o where m.id = o.id and m.serial is distinct from o.want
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
    status = coalesce(nullif(private.clip(p_data ->> 'status', 20), ''), '计划中'), sort_order = private.parse_num(p_data ->> 'sortOrder'),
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

-- 删除后也重新编号（后面的往前补）
create or replace function public.delete_ministry_plan(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); m public.ministries;
begin
  select * into m from public.ministries where id = btrim(coalesce(p_id, '')) for update;
  if not found then raise exception '找不到这个事工。'; end if;
  perform private.require_edit_group(s, m.grp, m.year);
  if m.status = '已停用' then raise exception '这个事工已经删除了。'; end if;
  perform pg_advisory_xact_lock(hashtext('ministry_serial'), m.year);
  update public.ministries set status = '已停用', updated_by = s ->> 'name', updated_at = now() where id = m.id;
  perform private.renumber_ministries(m.year, m.grp);
  perform private.log(s, '删除事工', '事工', m.id, m.grp || '｜' || m.name);
  return jsonb_build_object('success', true, 'ministryId', m.id, 'message', '事工已删除。');
end $$;

-- 修复现有资料：每一组每一年重新编号（目前只有序号被清空的组会变）
do $$
declare r record;
begin
  for r in select distinct year, grp from public.ministries where status <> '已停用' loop
    perform private.renumber_ministries(r.year, r.grp);
  end loop;
end $$;
