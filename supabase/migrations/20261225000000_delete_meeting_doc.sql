-- 「议案与记录档案」可以删除：只从清单隐藏（资料和档案保留，删错了可以还原）。
-- 谁可以删：财政报告 → 财政 / 查账 / 管理员；其他 → 行政组；自己上传或存档的，自己可以删。卸任的不能删。
alter table public.meeting_docs add column uploaded_by_id uuid;
alter table public.meeting_docs alter column uploaded_by_id set default auth.uid();
alter table public.meeting_docs add column deleted_at timestamptz;
alter table public.meeting_docs add column deleted_by text not null default '';
-- 以前上传的：从操作记录补回是谁上传的
update public.meeting_docs d set uploaded_by_id = l.user_id
  from public.audit_logs l
 where l.module = '会议记录' and l.data_id = d.id and l.user_id is not null and (l.action = '上传会议记录' or l.action like '存档 %');

create or replace function private.can_delete_doc(s jsonb, d public.meeting_docs) returns boolean
language sql stable set search_path = '' as $$
  select coalesce(not (s ->> 'readOnly')::boolean and (
    case when d.doc_type = '财政报告' then private.is_finance(s) else private.is_exec(s) end
    or d.uploaded_by_id = (s ->> 'userId')::uuid), false)
$$;

create or replace function public.list_meeting_docs() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.session();
begin
  return jsonb_build_object('success', true, 'meetings', (select coalesce(jsonb_agg(jsonb_build_object(
    '记录编号', d.id, '会议日期', private.d_admin(d.meeting_date), '会议名称', d.name, '档案类型', d.doc_type,
    '档案路径', d.file_path, '档案链接', d.file_url, 'Word路径', d.word_path, 'Word链接', '', '保存人', d.saved_by,
    '可删除', private.can_delete_doc(s, d),
    '建立时间', private.ts_admin(d.created_at)) order by d.meeting_date, d.id), '[]'::jsonb)
    from public.meeting_docs d where d.deleted_at is null));
end $$;

create or replace function public.delete_meeting_doc(p_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); d public.meeting_docs; prev public.meeting_docs;
begin
  select * into d from public.meeting_docs where id = btrim(coalesce(p_id, '')) for update;
  if not found then raise exception '找不到这份档案。'; end if;
  if not private.can_delete_doc(s, d) then
    raise exception '%', case when d.doc_type = '财政报告' then '财政报告只有财政、查账、管理员或存档的人可以删除。' else '只有行政组或上传的人可以删除。' end using errcode = '42501';
  end if;
  if d.deleted_at is not null then raise exception '这份档案已经删除了。'; end if;
  update public.meeting_docs set deleted_at = now(), deleted_by = coalesce(s ->> 'name', '') where id = d.id;

  -- 会议卡片上的「已存档」按钮：换成同一份报告之前存的那次；没有的话就拿掉
  if d.word_path <> '' and exists (select 1 from public.ministry_meetings m where m.report_doc_path = d.word_path) then
    select * into prev from public.meeting_docs x
     where x.deleted_at is null and x.word_path <> '' and x.name = d.name and x.doc_type = d.doc_type order by x.created_at desc, x.id desc limit 1;
    update public.ministry_meetings m set report_doc_path = coalesce(prev.word_path, ''), report_pdf_path = coalesce(prev.file_path, ''),
           generated_at = prev.created_at, status = case when prev.id is null and m.status = '报告已生成' then '进行中' else m.status end
     where m.report_doc_path = d.word_path;
  end if;
  perform private.log(s, '删除会议档案', '会议记录', d.id, d.name || '（' || d.doc_type || '）');
  return jsonb_build_object('success', true, 'id', d.id, 'message', '档案已删除。');
end $$;

revoke all on function private.can_delete_doc(jsonb, public.meeting_docs) from public, anon, authenticated;
revoke all on function public.delete_meeting_doc(text) from public, anon;
grant execute on function public.delete_meeting_doc(text) to authenticated;
