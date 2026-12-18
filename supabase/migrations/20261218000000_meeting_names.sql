-- 会议名称照团契的讲法：第一次会议（年度策划）、第二次会议、第三次会议、第四次会议。
-- 会议类型只剩第一次是「年度策划」，其他留空；画面显示「第N次会议」+（类型）。

create or replace function private.meeting_type(n int) returns text
language sql immutable set search_path = '' as $$
  select (array['年度策划', '', '', ''])[n]
$$;

-- 已经建好的会议：还是旧预设名称的才改（文书自己改过的名称不动）
update public.ministry_meetings set meeting_type = private.meeting_type(meeting_no)
 where meeting_type in ('年度策划会议', '第一次进度会议', '第二次进度会议', '年度总结会议');

-- 截止提醒信：类型空白时不显示空括号
create or replace function private.send_meeting_deadline_reminders() returns int
language plpgsql set search_path = '' as $$
declare m public.ministry_meetings; g text; v_st text; v_emails text[]; v_count int := 0;
begin
  for m in select * from public.ministry_meetings
            where report_deadline = private.today() + 3 and status not in ('报告已生成', '已完成') loop
    foreach g in array private.ministry_groups() loop
      select coalesce((select status from public.ministry_submissions where year = m.year and meeting_no = m.meeting_no and grp = g), '未提交') into v_st;
      if v_st in ('已提交', '已确认') then continue; end if;
      v_emails := private.emails_by_group(g);
      if cardinality(v_emails) = 0 then continue; end if;
      perform private.notify(v_emails, '{}', g || '：第' || m.meeting_no || '次会议报告 3 天后截止',
        array['提醒 ' || g || '：', '', m.year || ' 年第 ' || m.meeting_no || ' 次会议' ||
              case when btrim(m.meeting_type) <> '' then '（' || m.meeting_type || '）' else '' end || '的报告将在 ' ||
              to_char(m.report_deadline, 'YYYY-MM-DD') || ' 截止。', '目前状态：' || v_st, '', '请到后台「事工管理」更新事工资料，然后按「提交本组报告」。']);
      v_count := v_count + 1;
    end loop;
  end loop;
  return v_count;
end $$;
