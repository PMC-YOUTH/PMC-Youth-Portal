-- 换届宽限期：交接到新一届后，上一届（当届年份 - 1）的事工资料在新一年 1 月 31 日前还可以由该组修改，
-- 让各组补完上一届的年度总结；2 月 1 日起自动锁成只读（管理员一直可以改）。

-- 宽限期最后一天的隔天（不含）：当届年份的 2 月 1 日
create or replace function private.prev_year_grace_end(p_cy int) returns date
language sql immutable set search_path = '' as $$ select make_date(p_cy, 2, 1) $$;

-- 这一年的事工资料现在还能不能改（不含管理员例外）
create or replace function private.year_editable(p_year int, p_today date default null) returns boolean
language plpgsql stable set search_path = '' as $$
declare v_cy int := private.current_year(); v_today date := coalesce(p_today, private.today());
begin
  if p_year is null or p_year >= v_cy then return true; end if;
  return p_year = v_cy - 1 and v_today < private.prev_year_grace_end(v_cy);
end $$;

-- 改：看得到 + 以前年份的资料只有管理员可以改（上一届在宽限期内例外）
create or replace function private.require_edit_group(s jsonb, p_group text, p_year int) returns void
language plpgsql stable set search_path = '' as $$
begin
  perform private.require_view_group(s, p_group);
  if not private.year_editable(p_year) and s ->> 'role' <> '管理员' then
    raise exception '% 年的资料属于上一届，已锁定为只读（上一届可以修改到 % 年 1 月 31 日）。如需修改请联系管理员。',
      p_year, private.current_year() using errcode = '42501';
  end if;
end $$;
