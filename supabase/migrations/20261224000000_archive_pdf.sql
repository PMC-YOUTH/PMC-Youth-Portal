-- 报告存档：PDF 和 Word 分开存（以前只上传 Word，却同时记成「PDF」和「Word」）；档案清单、会议卡片都拿得到档名
alter table public.ministry_meetings add column report_pdf_path text not null default '';

create or replace function private.meeting_json(m public.ministry_meetings) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object('会议编号', m.id, '年份', m.year, '会议次数', m.meeting_no, '会议类型', m.meeting_type,
    '会议日期', private.d_admin(m.meeting_date), '状态', m.status, '报告截止日期', private.d_admin(m.report_deadline),
    '报告Doc路径', m.report_doc_path, '报告Doc链接', m.report_doc_url, '报告PDF路径', m.report_pdf_path, '报告PDF链接', m.report_pdf_url,
    '报告名称', coalesce((select d.name from public.meeting_docs d where m.report_doc_path <> '' and d.word_path = m.report_doc_path limit 1),
                         m.year || '年第' || m.meeting_no || '次会议报告'),
    '报告文件ID', '', '报告PDF文件ID', '', '生成时间', private.ts_admin(m.generated_at), '备注', m.remark)
$$;

create or replace function public.save_generated_report(p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); v_kind text := coalesce(p_data ->> 'kind', ''); v_path text := btrim(coalesce(p_data ->> 'path', ''));
  v_pdf text := btrim(coalesce(p_data ->> 'pdfPath', ''));   -- PDF 没做成时是空白，只存 Word
  v_title text := left(regexp_replace(coalesce(p_data ->> 'title', '报告'), '[\\/:*?"<>|]', '', 'g'), 200);
  v_type text := case v_kind when 'motion' then '会议议案' when 'finance' then '财政报告' else '会议报告' end;
  v_date date := private.today(); v_year int := private.parse_num(p_data ->> 'year')::int; v_no int := private.parse_num(p_data ->> 'meetingNo')::int;
  m public.ministry_meetings; d public.meeting_docs;
begin
  if v_kind = 'finance' then perform private.require_finance(true); else perform private.require_office(s); end if;
  if v_path = '' or v_path !~ '^[0-9]{4}/[A-Za-z0-9._-]+$' then raise exception '没有档案可以保存，请先生成。'; end if;
  if v_pdf <> '' and v_pdf !~ '^[0-9]{4}/[A-Za-z0-9._-]+\.pdf$' then raise exception 'PDF 档案不正确，请重新生成。'; end if;
  if v_kind <> 'finance' and v_year is not null and v_no between 1 and 4 then
    perform private.ensure_meetings(v_year);
    update public.ministry_meetings set status = '报告已生成', generated_at = now(), report_doc_path = v_path, report_pdf_path = v_pdf
     where year = v_year and meeting_no = v_no returning * into m;
    v_date := coalesce(m.meeting_date, v_date);
  end if;
  insert into public.meeting_docs (meeting_date, name, doc_type, file_path, word_path, uploaded_by, saved_by)
  values (v_date, v_title, v_type, v_pdf, v_path, s ->> 'name', (s ->> 'name') || '（' || (s ->> 'role') || '）')
  returning * into d;
  perform private.log(s, '存档 ' || v_type, '会议记录', d.id, v_title);
  return jsonb_build_object('success', true, 'message', '已存档，所有职员都可以在「议案与记录档案」看到。');
end $$;

-- 已经存档的：只有 Word 的，不要再当成 PDF
update public.meeting_docs set file_path = '' where file_path = word_path and file_path ~* '\.docx?$';
