-- 契友年龄照年份算（今年 − 出生年）：1 月 1 日起全部人加一岁，不等生日。
-- 超过 30 岁（今年满 31）的活跃契友，1 月 1 日起自动升团：改成不活跃，原因「超龄」。
create or replace function private.age(p_birthday date) returns int
language sql stable set search_path = '' as $$
  select case when p_birthday is null then null else (extract(year from private.today()) - extract(year from p_birthday))::int end
$$;

-- 年龄上限之前没有开（0），现在设成 30；已经自己设过的不动
update public.app_settings set value = '30'::jsonb where key = 'member_age_limit' and value = '0'::jsonb;
