-- Claim 和财政的修正（2026-12-23 系统检查报告第 2、3、5、6、7 项）：
-- 1. 提交 Claim：一定要有收据；24 小时内一样的 Claim 先问一次再收。
-- 2. 财政报告：预算有同名项目时，一笔交易只算进一行（先对「项目＋说明」，再对项目，再对组别）。
-- 3. 标记付款：只能选现金或银行转账，财政交易的账户跟着改。
-- 4. 签名：记住签名当时的数字；之后数字改了，旧签名不再放进报告，要重新签。
-- 5. 自动产生的交易：类型和金额不能改（奉献的日期也不能）；改奉献用 update_offering，取消批准用 unapprove_claim。

/* ============================================================
   1. 提交 Claim
   ============================================================ */

create or replace function public.submit_claim(p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); c public.claims; v_amount numeric; v_path text := btrim(coalesce(p_data ->> 'receiptPath', ''));
  v_date date := coalesce(private.parse_date(p_data ->> 'date'), private.today()); v_desc text := private.clip(p_data ->> 'description', 500); v_dup text;
begin
  begin v_amount := round(replace(coalesce(p_data ->> 'amount', ''), ',', '')::numeric, 2);
  exception when others then v_amount := null; end;
  if v_amount is null or v_amount <= 0 then raise exception '请填写正确的金额。'; end if;
  if v_amount > 100000 then raise exception '金额太大了，请检查。'; end if;
  if v_path = '' then raise exception '请附上收据。'; end if;
  if v_path !~ '^[0-9]{4}/[A-Za-z0-9._-]+$' then raise exception '收据路径不正确，请重新上传。'; end if;

  -- 同一个人的 Claim 一次处理一张，再看 24 小时内有没有一样的
  perform pg_advisory_xact_lock(hashtext('claim'), hashtext(s ->> 'userId'));
  if coalesce(p_data ->> 'confirmDuplicate', '') <> 'true' then
    select id into v_dup from public.claims
     where applicant_id = (s ->> 'userId')::uuid and claim_date = v_date and amount = v_amount and description = v_desc
       and status <> 'REJECTED' and created_at > now() - interval '24 hours'
     order by created_at desc limit 1;
    if v_dup is not null then
      return jsonb_build_object('success', false, 'duplicate', true, 'id', v_dup,
        'message', '你刚刚已经提交过一张一样的 Claim（' || v_dup || '，RM' || private.money(v_amount) || '）。');
    end if;
  end if;

  insert into public.claims (applicant_id, applicant_name, applicant_email, claim_date, event_id, description, category, grp, amount, receipt_path)
  values ((s ->> 'userId')::uuid, s ->> 'name', coalesce(s ->> 'email', ''), v_date,
          private.clip(p_data ->> 'eventId', 40), v_desc, private.clip(p_data ->> 'category', 60),
          private.clip(p_data ->> 'group', 40), v_amount, v_path)
  returning * into c;
  perform private.log(s, '提交 Claim', '职员报销', c.id, 'RM' || private.money(c.amount));
  perform private.notify(private.emails_by_role(array['财政']), private.emails_by_role(array['查账']),
    '新的 Claim 等待审核：' || c.applicant_name || ' RM' || private.money(c.amount),
    array['有一张新的 Claim 等待财政审核。', '', '编号：' || c.id,
      '申请人：' || c.applicant_name || case when coalesce(s ->> 'group', '') <> '' then '（' || (s ->> 'group') || '）' else '' end,
      '日期：' || private.fmt_date(c.claim_date), '组别：' || c.grp, '类别：' || c.category, '金额：RM' || private.money(c.amount),
      '说明：' || c.description, '收据：已上传（请到后台查看）']);
  return jsonb_build_object('success', true, 'id', c.id, 'message', '报销已提交，财政会收到 Email 通知。');
end $$;

/* ============================================================
   2. 财政报告：一笔交易只算进一行预算
   ============================================================ */

-- 这笔交易算进预算的第几行（null = 没有对上）。预算有同名项目时，类别要写「项目＋说明」才分得出是哪一行
create or replace function private.fin_line(p_items jsonb, p_type text, p_category text, p_grp text) returns int
language sql immutable set search_path = '' as $$
  select ord::int
    from jsonb_array_elements(p_items) with ordinality y(x, ord)
    cross join lateral (select case
        when (x ->> 'item') || coalesce(x ->> 'desc', '') = p_category then 1
        when x ->> 'item' = p_category then 2
        when p_type = '支出' and x ->> 'item' = p_grp then 3
        when x ->> 'item' = '其他' and (p_type = '支出' or coalesce(p_category, '') in ('', '其他')) then 4 end as rank) r
   where x ->> 'type' = p_type and rank is not null
   order by rank, ord limit 1
$$;

create or replace function private.fin_report(p_year int, p_month int) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  v_month int := least(12, greatest(1, coalesce(p_month, 12)));
  v_start date := make_date(p_year, 1, 1);
  v_end date := (make_date(p_year, v_month, 1) + interval '1 month')::date;
  v_items jsonb := coalesce((select items from public.budgets where year = p_year), '[]'::jsonb);
  line_act jsonb := '{}';                 -- 预算第几行 → 实际金额
  inc_act jsonb := '{}';                  -- 没有预算的收入项目 → 实际金额
  inc_other numeric := 0; exp_other numeric := 0; v_line int;
  bal jsonb := '{"奉献在手": 0, "现金": 0, "银行": 0}';
  v_others jsonb := '[]'; v_opening numeric := 0;
  t public.finance_txns; v_income jsonb; v_expense jsonb; b jsonb; k text; i int;
begin
  for t in select * from public.finance_txns where voided_at is null and txn_date >= v_start and txn_date < v_end order by txn_date, id loop
    if t.type = '转账' then
      bal := jsonb_set(bal, array[t.account], to_jsonb((bal ->> t.account)::numeric - t.amount));
      bal := jsonb_set(bal, array[t.to_account], to_jsonb((bal ->> t.to_account)::numeric + t.amount));
      continue;
    end if;
    bal := jsonb_set(bal, array[t.account], to_jsonb((bal ->> t.account)::numeric + case when t.type = '收入' then t.amount else -t.amount end));
    if t.type = '收入' and t.category = '上年余额' then v_opening := v_opening + t.amount; continue; end if;

    v_line := private.fin_line(v_items, t.type, t.category, t.grp);
    if v_line is not null then
      line_act := jsonb_set(line_act, array[v_line::text], to_jsonb(coalesce((line_act ->> v_line::text)::numeric, 0) + t.amount));
    elsif t.type = '支出' then exp_other := exp_other + t.amount;
    elsif t.category in ('', '其他') then inc_other := inc_other + t.amount;
    else inc_act := jsonb_set(inc_act, array[t.category], to_jsonb(coalesce((inc_act ->> t.category)::numeric, 0) + t.amount));
    end if;
    if t.type = '收入' and t.category in ('', '其他') then
      v_others := v_others || jsonb_build_object('desc', coalesce(nullif(t.description, ''), t.category), 'amount', t.amount);
    end if;
  end loop;

  v_income := jsonb_build_array(jsonb_build_object('label', (p_year - 1) || '年余额', 'budget', '', 'actual', v_opening, 'opening', true));
  v_expense := '[]';
  for b, i in select x, ord::int from jsonb_array_elements(v_items) with ordinality y(x, ord) order by ord loop
    if b ->> 'type' = '收入' then
      v_income := v_income || jsonb_build_object('label', (b ->> 'item') || coalesce(b ->> 'desc', ''), 'budget', b -> 'budget',
                                                 'actual', coalesce((line_act ->> i::text)::numeric, 0));
    elsif b ->> 'type' = '支出' then
      v_expense := v_expense || jsonb_build_object('label', (b ->> 'item') || coalesce(b ->> 'desc', ''), 'budget', b -> 'budget',
                                                   'actual', coalesce((line_act ->> i::text)::numeric, 0));
    end if;
  end loop;
  for k in select jsonb_object_keys(inc_act) loop
    v_income := v_income || jsonb_build_object('label', k, 'budget', '-', 'actual', (inc_act ->> k)::numeric);
  end loop;
  if not exists (select 1 from jsonb_array_elements(v_items) x where x ->> 'type' = '收入' and x ->> 'item' = '其他') then
    v_income := v_income || jsonb_build_object('label', '其他', 'budget', '-', 'actual', inc_other);
  end if;
  if exp_other <> 0 then
    v_expense := v_expense || jsonb_build_object('label', '其他', 'budget', '-', 'actual', exp_other);
  end if;

  return jsonb_build_object(
    'year', p_year, 'month', v_month,
    'title', p_year || '年播恩堂青年团契一月至' || private.cn_num(v_month) || '月财政报告',
    'income', v_income, 'expense', v_expense,
    'balances', jsonb_build_object('奉献在手', (bal ->> '奉献在手')::numeric, '现金在手', (bal ->> '现金')::numeric, '银行存款', (bal ->> '银行')::numeric),
    'incomeBudget', (select coalesce(sum((x ->> 'budget')::numeric), 0) from jsonb_array_elements(v_income) x where x ->> 'budget' ~ '^-?[0-9.]+$'),
    'incomeTotal', (select coalesce(sum((x ->> 'actual')::numeric), 0) from jsonb_array_elements(v_income) x),
    'expenseBudget', (select coalesce(sum((x ->> 'budget')::numeric), 0) from jsonb_array_elements(v_expense) x where x ->> 'budget' ~ '^-?[0-9.]+$'),
    'expenseTotal', (select coalesce(sum((x ->> 'actual')::numeric), 0) from jsonb_array_elements(v_expense) x),
    'others', v_others,
    'treasurer', private.staff_by_role(p_year, '财政'), 'auditor', private.staff_by_role(p_year, '查账'));
end $$;

-- 保存预算：同一类型里不能有两行一模一样的「项目＋说明」（报告上会分不出来）
create or replace function public.save_finance_budget(p_year int, p_items jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_finance(true); v_items jsonb; v_dup text;
begin
  if p_year is null or p_year < 2000 or p_year > 2100 then raise exception '年份不正确。'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'type', case when x ->> 'type' = '支出' then '支出' else '收入' end,
           'item', left(btrim(x ->> 'item'), 80), 'desc', left(coalesce(x ->> 'desc', ''), 200),
           'budget', case when coalesce(x ->> 'budget', '') ~ '^-?[0-9]+(\.[0-9]+)?$' then to_jsonb(round((x ->> 'budget')::numeric, 2)) else to_jsonb(''::text) end)
         order by ord), '[]'::jsonb)
    into v_items
    from jsonb_array_elements(case when jsonb_typeof(p_items) = 'array' then p_items else '[]'::jsonb end) with ordinality y(x, ord)
   where btrim(coalesce(x ->> 'item', '')) <> '';
  select (x ->> 'type') || '「' || (x ->> 'item') || (x ->> 'desc') || '」' into v_dup
    from jsonb_array_elements(v_items) x group by x ->> 'type', x ->> 'item', x ->> 'desc' having count(*) > 1 limit 1;
  if v_dup is not null then raise exception '预算有两行一样的%，请合成一行，或在说明写清楚分别。', v_dup; end if;
  insert into public.budgets (year, items, updated_by, updated_at) values (p_year, v_items, coalesce(s ->> 'name', ''), now())
  on conflict (year) do update set items = excluded.items, updated_by = excluded.updated_by, updated_at = now();
  perform private.log(s, '保存预算', '预算', p_year::text, jsonb_array_length(v_items) || ' 项');
  return jsonb_build_object('success', true, 'message', '预算已保存。');
end $$;

/* ============================================================
   3. Claim：付款账户、撤销批准
   ============================================================ */

create or replace function public.mark_claim_paid(p_id text, p_method text, p_remark text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); c public.claims; v_method text := coalesce(nullif(btrim(coalesce(p_method, '')), ''), '现金'); v_acct text;
begin
  if not private.is_finance(s) then raise exception '只有财政或查账可以标记已付款。' using errcode = '42501'; end if;
  v_acct := case when v_method = '现金' then '现金' when v_method in ('银行', '银行转账') then '银行' end;
  if v_acct is null then raise exception '付款方式请选「现金」或「银行转账」。'; end if;
  v_method := case v_acct when '银行' then '银行转账' else '现金' end;
  select * into c from public.claims where id = p_id for update;
  if not found then raise exception '找不到这个 Claim。'; end if;
  if c.status <> 'APPROVED' then raise exception '要先批准，才能标记已付款。'; end if;
  if c.paid_at is not null then raise exception '这张 Claim 已经标记付款了（%）。', c.paid_by; end if;
  update public.claims set paid_at = now(), paid_by = (s ->> 'name') || '（' || (s ->> 'role') || '）', pay_method = v_method,
         pay_note = left(coalesce(p_remark, ''), 300)
   where id = c.id;
  -- 从哪个账户付，财政交易就扣哪个账户
  update public.finance_txns set account = v_acct, updated_at = now()
   where ref_id = c.id and voided_at is null and type = '支出' and account <> v_acct;
  perform private.log(s, 'Claim 已付款', '职员报销', c.id, v_method);
  perform private.notify(array[c.applicant_email], '{}', 'Claim 已付款：RM' || private.money(c.amount) || ' ' || c.description,
    array['财政已经把这笔 Claim 的钱付给你了。', '', '编号：' || c.id, '金额：RM' || private.money(c.amount), '付款方式：' || v_method,
          '付款人：' || (s ->> 'name'), '', '收到钱后，请登入播青后台，在「职员 Claim」按「确认已收到」。']);
  return jsonb_build_object('success', true, 'message', '已标记为已付款，从「' || v_acct || '」扣。申请人会收到 Email。');
end $$;

-- 撤销批准：回到待审核，自动产生的支出作废（资料保留）。申请人确认收到钱以后就不能撤销
create or replace function public.unapprove_claim(p_id text, p_reason text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s jsonb := private.require_staff(); c public.claims; v_reason text := left(btrim(coalesce(p_reason, '')), 300);
begin
  if not private.is_finance(s) then raise exception '只有财政或查账可以撤销批准。' using errcode = '42501'; end if;
  if v_reason = '' then raise exception '请填写撤销的原因。'; end if;
  select * into c from public.claims where id = p_id for update;
  if not found then raise exception '找不到这个 Claim。'; end if;
  if c.status <> 'APPROVED' then raise exception '这张 Claim 不是已批准，不用撤销。'; end if;
  if c.received_at is not null then raise exception '申请人已经确认收到钱，不能撤销。钱如果有退回，请记一笔收入。'; end if;
  if private.claim_is_mine(s, c) and not private.is_admin(s) then raise exception '不能处理自己的 Claim，请由另一位财政或查账撤销。'; end if;
  update public.finance_txns set voided_at = now(), voided_by = coalesce(s ->> 'name', '') where ref_id = c.id and voided_at is null;
  update public.claims set status = 'PENDING', fin_synced = false, reviewer = '', review_note = '', reviewed_at = null,
         paid_at = null, paid_by = '', pay_method = '', pay_note = ''
   where id = c.id;
  perform private.log(s, '撤销批准 Claim', '职员报销', c.id, v_reason);
  perform private.notify(array[c.applicant_email], private.emails_by_role(array['财政', '查账']),
    'Claim 的批准已撤销：RM' || private.money(c.amount) || ' ' || c.description,
    array['这张 Claim 的批准已经撤销，回到「待审核」。', '', '编号：' || c.id, '申请人：' || c.applicant_name, '金额：RM' || private.money(c.amount),
          '说明：' || c.description, '处理人：' || (s ->> 'name'), '原因：' || v_reason]);
  return jsonb_build_object('success', true, 'message', '已撤销批准，这张 Claim 回到待审核，支出记录也拿掉了。');
end $$;

/* ============================================================
   4. 财政报告签名：数字改了就要重新签
   ============================================================ */

-- 签名当时的数字（指纹）。空白 = 没有签名
alter table public.finance_signatures add column if not exists report_hash text not null default '';

-- 预算案（month = 0）只看预算；月报告看收入、支出、结余（职员名字不算）。
-- 注意：以后改 fin_report 的输出格式，旧签名会变成「有改动」，要在同一个 migration 里重算 report_hash
create or replace function private.finance_report_hash(p_year int, p_month int) returns text
language plpgsql stable set search_path = '' as $$
declare r jsonb;
begin
  if p_month = 0 then
    return md5(coalesce((select items from public.budgets where year = p_year), '[]'::jsonb)::text);
  end if;
  r := private.fin_report(p_year, p_month);
  return md5(jsonb_build_array(r -> 'income', r -> 'expense', r -> 'balances', r -> 'others')::text);
end $$;

-- 现有的签名：以现在的数字当作签名当时的数字
update public.finance_signatures set report_hash = private.finance_report_hash(year, month) where data_url <> '' and report_hash = '';

-- 放进报告的签名：只有数字没改过的才算
create or replace function private.finance_sigs(p_year int, p_month int) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(f.key, f.data_url), '{}'::jsonb)
    from public.finance_signatures f, (select private.finance_report_hash(p_year, p_month) as now_hash) h
   where f.year = p_year and f.month = p_month and f.data_url <> '' and f.report_hash = h.now_hash
$$;

create or replace function private.finance_sig_meta(p_year int, p_month int) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_object_agg(f.key, jsonb_build_object('by', f.updated_by,
           'at', to_char(f.updated_at at time zone 'Asia/Kuala_Lumpur', 'YYYY-MM-DD HH24:MI'), 'changed', f.report_hash <> h.now_hash)), '{}'::jsonb)
    from public.finance_signatures f, (select private.finance_report_hash(p_year, p_month) as now_hash) h
   where f.year = p_year and f.month = p_month and f.data_url <> ''
$$;

-- 这一年有哪几份报告签名后数字改过
create or replace function private.finance_stale_sigs(p_year int) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('month', m.month, 'label', private.finance_period_label(p_year, m.month)) order by m.month), '[]'::jsonb)
    from (select f.month, array_agg(f.report_hash) as hashes from public.finance_signatures f
           where f.year = p_year and f.data_url <> '' group by f.month) m
   where private.finance_report_hash(p_year, m.month) <> any (m.hashes)
$$;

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
  v_old := private.finance_sigs(p_year, p_month) ->> p_key;   -- 数字改过的旧签名不算
  insert into public.finance_signatures (year, month, key, data_url, updated_by, updated_at, report_hash)
  values (p_year, p_month, p_key, v_new, v_who, now(), case when v_new = '' then '' else private.finance_report_hash(p_year, p_month) end)
  on conflict (year, month, key) do update set data_url = excluded.data_url, updated_by = excluded.updated_by, updated_at = now(),
         report_hash = excluded.report_hash;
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

-- 文书准备议案：多回传「签名后数字有没有改过」，好让画面说明为什么没有签名
create or replace function public.get_finance_report_for_meeting(p_year int, p_month int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.require_staff();
begin
  perform private.require_office(s);
  if p_month is null or p_month not between 0 and 12 then raise exception '月份不正确。'; end if;
  return jsonb_build_object('success', true, 'report', private.fin_report(p_year, case when p_month = 0 then 12 else p_month end),
                            'sigs', private.finance_sigs(p_year, p_month),
                            'sigChanged', exists (select 1 from jsonb_each(private.finance_sig_meta(p_year, p_month)) m where (m.value ->> 'changed')::boolean));
end $$;

/* ============================================================
   5. 财政交易：自动产生的不能改类型和金额；改奉献
   ============================================================ */

create or replace function public.get_finance_data(p_year int) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare s jsonb := private.require_finance(false); v_year int := coalesce(nullif(p_year, 0), private.current_year());
        v_month int := case when v_year = extract(year from private.today())::int then extract(month from private.today())::int else 12 end;
begin
  return jsonb_build_object(
    'success', true, 'year', v_year, 'month', v_month, 'role', s ->> 'role', 'canWrite', not (s ->> 'readOnly')::boolean,
    'txns', (select coalesce(jsonb_agg(private.txn_json(t) order by t.txn_date desc, t.id desc), '[]'::jsonb)
               from public.finance_txns t where t.voided_at is null and extract(year from t.txn_date)::int = v_year),
    'offerings', (select coalesce(jsonb_agg(jsonb_build_object('id', o.id, 'date', private.d_admin(o.offering_date), 'eventName', o.event_name,
                           'attendance', o.attendance, 'amount', o.amount, 'counter', o.counter, 'remark', o.remark) order by o.id), '[]'::jsonb)
                    from public.offerings o join public.finance_txns t on t.ref_id = o.id and t.voided_at is null
                   where extract(year from t.txn_date)::int = v_year),
    'budget', coalesce((select items from public.budgets where year = v_year), '[]'::jsonb),
    'summary', private.fin_report(v_year, v_month),
    'staleSigs', private.finance_stale_sigs(v_year),
    'groups', to_jsonb(private.ministry_groups()),
    'accounts', to_jsonb(array['奉献在手', '现金', '银行']),
    'mySignature', false);
end $$;

create or replace function public.save_finance_txn(p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_finance(true); t public.finance_txns;
  v_type text := coalesce(p_data ->> 'type', ''); v_amount numeric; v_date date := private.parse_date(p_data ->> 'date');
  v_acct text := coalesce(p_data ->> 'account', ''); v_to text; v_cat text; v_id text := nullif(btrim(coalesce(p_data ->> 'id', '')), ''); v_labels text[];
begin
  if v_type not in ('收入', '支出', '转账') then raise exception '类型不正确。'; end if;
  begin v_amount := round(replace(coalesce(p_data ->> 'amount', ''), ',', '')::numeric, 2);
  exception when others then v_amount := null; end;
  if v_amount is null or v_amount <= 0 then raise exception '请填写金额。'; end if;
  if v_date is null then raise exception '请填写日期。'; end if;
  if v_acct not in ('奉献在手', '现金', '银行') then raise exception '请选择账户。'; end if;
  v_to := case when v_type = '转账' then coalesce(p_data ->> 'toAccount', '') else '' end;
  if v_type = '转账' and (v_to not in ('奉献在手', '现金', '银行') or v_to = v_acct) then raise exception '请选择转入的账户。'; end if;
  v_cat := coalesce(nullif(private.clip(p_data ->> 'category', 60), ''), case when v_type = '转账' then '转账' else '其他' end);

  -- 预算有两行同名的项目：类别要写完整，不然不知道算进哪一行
  select array_agg('「' || (x ->> 'item') || coalesce(x ->> 'desc', '') || '」' order by ord) into v_labels
    from public.budgets b, jsonb_array_elements(b.items) with ordinality y(x, ord)
   where b.year = extract(year from v_date)::int and x ->> 'type' = v_type and x ->> 'item' = v_cat;
  if array_length(v_labels, 1) > 1 and not ('「' || v_cat || '」') = any (v_labels) then
    raise exception '预算里有 % 行「%」，请在项目 / 类别选清楚是哪一行：%。', array_length(v_labels, 1), v_cat, array_to_string(v_labels, '、');
  end if;

  if v_id is not null then
    select * into t from public.finance_txns where id = v_id and voided_at is null for update;
    if not found then raise exception '找不到这笔交易。'; end if;
    if t.ref_id ~ '^CLM-' and (t.amount <> v_amount or t.type <> v_type) then
      raise exception '这笔是 Claim 自动产生的，类型和金额不能改。要改请到「职员 Claim」撤销批准。';
    end if;
    if t.ref_id ~ '^OFF-' and (t.amount <> v_amount or t.type <> v_type or t.txn_date <> v_date) then
      raise exception '这笔是奉献自动产生的，日期、类型和金额不能在这里改，请按「修改奉献」。';
    end if;
    update public.finance_txns set txn_date = v_date, type = v_type, category = v_cat, grp = private.clip(p_data ->> 'group', 40),
           description = left(coalesce(p_data ->> 'description', ''), 300), amount = v_amount, account = v_acct, to_account = v_to,
           remark = left(coalesce(p_data ->> 'remark', ''), 300), recorded_by = (s ->> 'name') || '（' || (s ->> 'role') || '）', updated_at = now()
     where id = t.id returning * into t;
  else
    insert into public.finance_txns (txn_date, type, category, grp, description, amount, account, to_account, remark, recorded_by)
    values (v_date, v_type, v_cat, private.clip(p_data ->> 'group', 40), left(coalesce(p_data ->> 'description', ''), 300), v_amount,
            v_acct, v_to, left(coalesce(p_data ->> 'remark', ''), 300), (s ->> 'name') || '（' || (s ->> 'role') || '）')
    returning * into t;
  end if;
  perform private.log(s, '财政记录', '财政', t.id, v_type || ' ' || v_cat || ' RM' || private.money(v_amount));
  return jsonb_build_object('success', true, 'id', t.id, 'message', '已保存。');
end $$;

-- 修改奉献：奉献记录和那笔财政交易一起改，旧的数字留在操作记录里
create or replace function public.update_offering(p_id text, p_data jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s jsonb := private.require_staff(); o public.offerings; t public.finance_txns; v_amount numeric; v_date date := private.parse_date(p_data ->> 'date');
  v_event text := private.clip(p_data ->> 'eventName', 120); v_att int;
begin
  if not private.is_finance(s) then raise exception '只有财政或查账可以修改奉献。' using errcode = '42501'; end if;
  begin v_amount := round(replace(coalesce(p_data ->> 'amount', ''), ',', '')::numeric, 2);
  exception when others then v_amount := null; end;
  if v_amount is null or v_amount <= 0 then raise exception '请填写正确的金额。'; end if;
  if v_date is null then raise exception '请填写日期。'; end if;
  v_att := case when coalesce(p_data ->> 'attendance', '') ~ '^\d{1,5}$' then (p_data ->> 'attendance')::int end;

  select * into o from public.offerings where id = p_id for update;
  if not found then raise exception '找不到这笔奉献。'; end if;
  select * into t from public.finance_txns where ref_id = o.id and voided_at is null for update;
  if not found then raise exception '这笔奉献已经删除了，不能修改。'; end if;

  update public.offerings set offering_date = v_date, event_name = v_event, attendance = v_att, amount = v_amount,
         counter = private.clip(p_data ->> 'counter', 60), remark = left(coalesce(p_data ->> 'remark', ''), 300)
   where id = o.id;
  update public.finance_txns set txn_date = v_date, amount = v_amount, updated_at = now(),
         -- 说明没有自己改过的话，跟着新的聚会名称
         description = case when t.description = case when o.event_name <> '' then '本周奉献: ' || o.event_name else '本周奉献' end
                            then case when v_event <> '' then '本周奉献: ' || v_event else '本周奉献' end else t.description end
   where id = t.id;
  perform private.log(s, '修改奉献', '奉献记录', o.id,
    'RM' || private.money(o.amount) || '（' || private.fmt_date(o.offering_date) || '）→ RM' || private.money(v_amount) || '（' || private.fmt_date(v_date) || '）');
  return jsonb_build_object('success', true, 'id', o.id, 'message', '奉献已修改，财政记录也一起更新了。');
end $$;

/* ---------- 权限 ---------- */
revoke all on function public.unapprove_claim(text, text) from public, anon;
grant execute on function public.unapprove_claim(text, text) to authenticated;
revoke all on function public.update_offering(text, jsonb) from public, anon;
grant execute on function public.update_offering(text, jsonb) to authenticated;
