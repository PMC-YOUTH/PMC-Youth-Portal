-- 删除写错的事工：跟旧版 deleteMinistryPlan 一样只把状态改成「已停用」（资料保留，可以由管理员还原）。
-- 权限跟编辑一样：该组自己 / 文书 / 管理员；以前年份照 require_edit_group 的年份锁（上一届宽限期内可以）。
-- 已停用的事工不再出现在事工页（其他统计、报告本来就排除已停用）。

create or replace function public.delete_ministry_plan(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); m public.ministries;
begin
  select * into m from public.ministries where id = btrim(coalesce(p_id, '')) for update;
  if not found then raise exception '找不到这个事工。'; end if;
  perform private.require_edit_group(s, m.grp, m.year);
  if m.status = '已停用' then raise exception '这个事工已经删除了。'; end if;
  update public.ministries set status = '已停用', updated_by = s ->> 'name', updated_at = now() where id = m.id;
  perform private.log(s, '删除事工', '事工', m.id, m.grp || '｜' || m.name);
  return jsonb_build_object('success', true, 'ministryId', m.id, 'message', '事工已删除。');
end $$;

revoke all on function public.delete_ministry_plan(text) from public, anon;
grant execute on function public.delete_ministry_plan(text) to authenticated;

-- 新事工的序号不算已删除的（删掉 5.5 后再新增，还是 5.5）
create or replace function private.ministry_next_serial(p_year int, p_group text) returns text
language sql stable set search_path = '' as $$
  select greatest(array_position(private.ministry_groups(), p_group), 1) || '.' ||
         (coalesce(max((substring(serial from '\.(\d+)$'))::int), 0) + 1)
    from public.ministries where year = p_year and grp = p_group and status <> '已停用'
$$;

-- 事工页资料：不回传已停用的事工（其余跟原本一样）
create or replace function public.get_ministry_system_data(p_year int, p_meeting_no int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  s jsonb := private.session(); v_office boolean := private.is_office(s); v_group text := private.user_group(s);
  v_year int := coalesce(nullif(p_year, 0), extract(year from private.today())::int); v_no int := coalesce(nullif(p_meeting_no, 0), 1);
  v_ids text[];
begin
  if v_no not between 1 and 4 then raise exception '会议次数必须是 1 至 4。'; end if;
  select coalesce(array_agg(id), '{}') into v_ids from public.ministries
   where year = v_year and (v_office or grp = v_group) and status <> '已停用';
  return jsonb_build_object(
    'success', true, 'year', v_year, 'meetingNo', v_no,
    'user', jsonb_build_object('name', s ->> 'name', 'role', s ->> 'role', 'group', v_group, 'isOffice', v_office),
    'groups', to_jsonb(private.ministry_groups()), 'categories', to_jsonb(private.ministry_categories()),
    'meetings', (select coalesce(jsonb_agg(private.meeting_json(m) order by m.meeting_no), '[]'::jsonb) from public.ministry_meetings m where m.year = v_year),
    'ministries', (select coalesce(jsonb_agg(private.ministry_json(m) order by m.id), '[]'::jsonb) from public.ministries m where m.id = any (v_ids)),
    'updates', (select coalesce(jsonb_agg(private.ministry_update_json(u) order by u.id), '[]'::jsonb) from public.ministry_updates u where u.year = v_year and u.ministry_id = any (v_ids)),
    'stats', (select coalesce(jsonb_agg(private.ministry_stat_json(t) order by t.id), '[]'::jsonb) from public.ministry_stats t where t.year = v_year and t.ministry_id = any (v_ids)),
    'submissions', (select coalesce(jsonb_agg(private.submission_json(x) order by x.id), '[]'::jsonb) from public.ministry_submissions x
                     where x.year = v_year and (v_office or x.grp = v_group)),
    -- 节目：有关联事工的节目带上「事工编号」；看得到的事工或自己组负责的节目才回传
    'events', (select coalesce(jsonb_agg(j order by d nulls last, i), '[]'::jsonb) from (
                 select private.event_json(e) || case when lk.mid is not null then jsonb_build_object('事工编号', lk.mid) else '{}'::jsonb end j,
                        e.date d, e.id i, lk.mid
                   from public.events e
                   left join lateral (select m.id mid from public.ministries m, regexp_split_to_table(m.event_id, '[;,；、\n]+') x
                                       where m.year = v_year and m.id = any (v_ids) and btrim(x) = e.id limit 1) lk on true) z
                where case when z.mid is not null then true else v_office or (select grp from public.events where id = z.i) = v_group end));
end $$;
