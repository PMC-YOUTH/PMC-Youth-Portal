-- 财政报告签名流程：
-- 1. 各签各的：财政只能签「财政签名」，查账只能签「查账签名」（管理员两格都可以，备用）。
-- 2. 每一格有自己的「保存签名」：签了就保存，另一格原本的签名不受影响。
-- 3. 财政签了 → Email 通知查账来签；查账签了、两个签名都齐 → Email 通知文书（副本给财政、查账）。
-- 4. 预算案（month = 0）也保存签名，议案附预算案时一起带进去。
-- 旧的 store_finance_signatures（两格一起存、不分职位）拿掉。

alter table public.finance_signatures drop constraint if exists finance_signatures_month_check;
alter table public.finance_signatures add constraint finance_signatures_month_check check (month between 0 and 12);

drop function if exists public.store_finance_signatures(int, int, jsonb);

-- 这个人可以签哪一格
create or replace function private.finance_can_sign(s jsonb, p_key text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(not (s ->> 'readOnly')::boolean and (private.is_admin(s)
    or (p_key = 'treasurer' and s ->> 'role' = '财政') or (p_key = 'auditor' and s ->> 'role' = '查账')), false)
$$;

create or replace function private.finance_period_label(p_year int, p_month int) returns text
language sql immutable set search_path = '' as $$
  select case when p_month = 0 then p_year || ' 年财政预算案'
              else p_year || ' 年一月至' || private.cn_num(p_month) || '月财政报告' end
$$;

-- 签名的人和时间（画面显示「已签名」用）
create or replace function private.finance_sig_meta(p_year int, p_month int) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(key, jsonb_build_object('by', updated_by, 'at', to_char(updated_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD HH24:MI')))
                  filter (where data_url <> ''), '{}'::jsonb)
    from public.finance_signatures where year = p_year and month = p_month
$$;

create or replace function public.get_finance_signatures(p_year int, p_month int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.require_finance(false);
begin
  return jsonb_build_object('success', true, 'sigs', private.finance_sigs(p_year, p_month), 'meta', private.finance_sig_meta(p_year, p_month),
    'canSign', jsonb_build_object('treasurer', private.finance_can_sign(s, 'treasurer'), 'auditor', private.finance_can_sign(s, 'auditor')));
end $$;

-- 保存一格签名（p_data_url = '' 表示拿掉）
create or replace function public.sign_finance_report(p_year int, p_month int, p_key text, p_data_url text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_finance(true); v_old text; v_new text := coalesce(p_data_url, ''); v_sigs jsonb;
  v_label text; v_who text := coalesce(s ->> 'name', ''); v_hint text;
begin
  if p_year is null or p_month is null or p_month not between 0 and 12 then raise exception '月份不正确。'; end if;
  if p_key is null or p_key not in ('treasurer', 'auditor') then raise exception '签名栏位不正确。'; end if;
  if not private.finance_can_sign(s, p_key) then
    raise exception '%', case when p_key = 'treasurer' then '只有财政可以签「财政签名」。' else '只有查账可以签「查账签名」。' end using errcode = '42501';
  end if;
  if v_new <> '' and (v_new !~ '^data:image/png;base64,[A-Za-z0-9+/=]+$' or length(v_new) > 300000) then
    raise exception '签名图片不正确。';
  end if;

  -- 同一期的签名一次只处理一个，避免两个人同时签时漏寄通知
  perform pg_advisory_xact_lock(hashtext('finance_sign'), p_year * 100 + p_month);
  select data_url into v_old from public.finance_signatures where year = p_year and month = p_month and key = p_key for update;
  insert into public.finance_signatures (year, month, key, data_url, updated_by, updated_at)
  values (p_year, p_month, p_key, v_new, v_who, now())
  on conflict (year, month, key) do update set data_url = excluded.data_url, updated_by = excluded.updated_by, updated_at = now();
  v_sigs := private.finance_sigs(p_year, p_month);

  -- 有新签名（不是拿掉、也不是同一张）才通知
  if v_new <> '' and v_new is distinct from v_old then
    v_label := private.finance_period_label(p_year, p_month);
    v_hint := '请到后台「财政」→「财政报告」，选「' || case when p_month = 0 then '预算案' else p_month || ' 月' end || '」，检查报告后';
    if v_sigs ? 'treasurer' and v_sigs ? 'auditor' then
      perform private.notify(private.emails_by_role(array['文书']), private.emails_by_role(array['财政', '查账']),
        v_label || '：财政、查账都已签名',
        array[v_label || ' 的财政、查账签名都齐了（最后签名：' || v_who || '）。',
              '准备议案时选「附财政报告」' || case when p_month = 0 then '的「预算案」' else '的「' || p_month || ' 月」' end || '，两个签名会自动放进报告。']);
    elsif p_key = 'treasurer' then
      perform private.notify(private.emails_by_role(array['查账']), private.emails_by_role(array['财政']),
        v_label || '：财政已签名，请查账签名',
        array['财政 ' || v_who || ' 已在 ' || v_label || ' 签名。', v_hint || '在「查账签名」签名，再按「保存签名」。']);
    else
      perform private.notify(private.emails_by_role(array['财政']), private.emails_by_role(array['查账']),
        v_label || '：查账已签名，请财政签名',
        array['查账 ' || v_who || ' 已在 ' || v_label || ' 签名。', v_hint || '在「财政签名」签名，再按「保存签名」。']);
    end if;
  end if;

  perform private.log(s, case when v_new = '' then '拿掉财政报告签名' else '保存财政报告签名' end, '财政', p_year || '-' || p_month,
                      case when p_key = 'treasurer' then '财政' else '查账' end);
  return jsonb_build_object('success', true, 'sigs', v_sigs, 'meta', private.finance_sig_meta(p_year, p_month),
    'message', case when v_new = '' then '签名已拿掉。'
                    when v_sigs ? 'treasurer' and v_sigs ? 'auditor' then '签名已保存。两个签名都齐了，已通知文书。'
                    when p_key = 'treasurer' then '签名已保存，已通知查账来签名。'
                    else '签名已保存，已通知财政来签名。' end);
end $$;

revoke all on function public.sign_finance_report(int, int, text, text) from public, anon;
grant execute on function public.sign_finance_report(int, int, text, text) to authenticated;

-- 文书准备议案：p_month = 0 是预算案（数字用全年报告，签名用预算案那一份）
create or replace function public.get_finance_report_for_meeting(p_year int, p_month int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.require_staff();
begin
  perform private.require_office(s);
  if p_month is null or p_month not between 0 and 12 then raise exception '月份不正确。'; end if;
  return jsonb_build_object('success', true, 'report', private.fin_report(p_year, case when p_month = 0 then 12 else p_month end),
                            'sigs', private.finance_sigs(p_year, p_month));
end $$;
