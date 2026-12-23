// 阶段 4：Claim、奉献、财政交易、预算、财政报告（跟钱有关，重点测「不会重复记账」）
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, rpc, tx, fails, asOwner, cy;
const RCP = '2026/1700000000-abc.jpg';
const claimsOf = (rows) => rows.claims.map((c) => c['报销说明']).sort();

test.before(async () => {
  H = await setup(); ({ db, U, rpc, tx, fails, asOwner, cy } = H);
  await H.user('sys', 'sys@example.com', '系统管理员', null, null, { sysAdmin: true });
  await H.user('chair', 'chair@example.com', '主席甲', '行政组', '主席');
  await H.user('fin', 'fin@example.com', '财政乙', '财政', '财政');
  await H.user('aud', 'aud@example.com', '查账丙', '查账', '查账');
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员');
  await H.user('faith2', 'faith2@example.com', '张四', '信仰组', '职员');
  await H.user('wit', 'wit@example.com', '李四', '见证组', '职员');
  await H.user('old', 'old@example.com', '王五', '宣教组', '职员', { year: cy - 1, status: '已卸任' });
});
test.after(async () => { if (db) await db.stop(); });

const as = (c, who) => asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[who], role: 'authenticated' })]);
const report = async (c, month = 12) => (await asOwner(c, 'select private.fin_report($1, $2) r', [cy, month]))[0].r;
const balances = (r) => Object.fromEntries(Object.entries(r.balances).map(([k, v]) => [k, Number(v)]));

/** 用某人身份提交 Claim（会 rollback，只用来测试权限） */
function submit(userKey, desc, amount, grp) {
  return rpc(U[userKey], 'select public.submit_claim($1)', [{ date: `${cy}-03-01`, description: desc, amount, group: grp, category: '活动', receiptPath: RCP }]);
}
/** 直接写入一张 Claim（给后面的测试用） */
async function insertClaim(userKey, desc, amount, grp, extra = {}) {
  const p = (await db.client.query('select name, email from public.profiles where id = $1', [U[userKey]])).rows[0];
  const r = await db.client.query(
    `insert into public.claims (applicant_id, applicant_name, applicant_email, claim_date, description, grp, amount, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
    [U[userKey], p.name, p.email, `${cy}-03-01`, desc, grp, amount, extra.status || 'PENDING']);
  return r.rows[0].id;
}

/* ---------- 提交 ---------- */

test('提交 Claim：职员可以；金额要正确；通知财政、cc 查账', async () => {
  await tx(U.faith, async (c) => {
    const r = (await c.query('select public.submit_claim($1) r', [{ date: `${cy}-03-01`, description: '买点心', amount: '45.50', group: '信仰组', receiptPath: `${cy}/1700000000-abc.jpg` }])).rows[0].r;
    assert.match(r.id, /^CLM-\d{4}$/);
    const m = (await asOwner(c, "select to_emails, cc_emails from public.email_outbox where subject like '新的 Claim 等待审核%'"))[0];
    assert.deepStrictEqual([m.to_emails, m.cc_emails], [['fin@example.com'], ['aud@example.com']]);
    for (const bad of ['0', '-5', 'abc', '']) await fails(c, 'select public.submit_claim($1)', [{ amount: bad }], /正确的金额/);
    await fails(c, 'select public.submit_claim($1)', [{ amount: '10', receiptPath: '../x' }], /收据路径不正确/);
    await fails(c, 'select public.submit_claim($1)', [{ amount: '10', description: '没有收据' }], /请附上收据/);
  });
  await assert.rejects(submit('old', 'x', '10', ''), /只能查看/);
  await assert.rejects(rpc(null, 'select public.submit_claim($1)', [{ amount: '10' }]), /permission denied/);
});

test('提交 Claim：24 小时内一样的先问一次；确认后才收；别人的、不一样金额的不受影响', async () => {
  await tx(U.faith, async (c) => {
    const data = { date: `${cy}-03-01`, description: '买点心', amount: '45.50', group: '信仰组', receiptPath: RCP };
    const go = async (d) => (await c.query('select public.submit_claim($1) r', [d])).rows[0].r;
    const count = async () => (await asOwner(c, "select count(*)::int n from public.claims where description = '买点心'"))[0].n;
    const first = await go(data);
    const again = await go(data);
    assert.deepStrictEqual([again.success, again.duplicate, again.id], [false, true, first.id]);
    assert.match(again.message, /已经提交过一张一样的 Claim/);
    assert.strictEqual(await count(), 1, '没有多一张');
    assert.strictEqual((await go({ ...data, amount: '46' })).success, true, '金额不一样可以');
    assert.strictEqual((await go({ ...data, confirmDuplicate: true })).success, true, '确认过就可以');
    assert.strictEqual(await count(), 3);
    await as(c, 'faith2');
    assert.strictEqual((await go(data)).success, true, '别人交一样的不受影响');
  });
});

/* ---------- 谁看得到 ---------- */

test('Claim 列表：财政看全部；职员看自己和自己组的；卸任只看自己的', async () => {
  await insertClaim('faith', '信仰组的', 10, '信仰组');
  await insertClaim('wit', '见证组的', 20, '见证组');
  await insertClaim('old', '卸任时的', 30, '宣教组');
  assert.deepStrictEqual(claimsOf(await rpc(U.fin, 'select public.list_claims()')), ['信仰组的', '卸任时的', '见证组的'].sort());
  assert.deepStrictEqual(claimsOf(await rpc(U.faith2, 'select public.list_claims()')), ['信仰组的'], '同组看得到');
  assert.deepStrictEqual(claimsOf(await rpc(U.wit, 'select public.list_claims()')), ['见证组的']);
  assert.deepStrictEqual(claimsOf(await rpc(U.old, 'select public.list_claims()')), ['卸任时的']);
});

/* ---------- 审核 ---------- */

test('审核：只有财政 / 查账；不能审自己的；批准会产生一笔现金支出', async () => {
  const id = (await db.client.query("select id from public.claims where description = '信仰组的'")).rows[0].id;
  await assert.rejects(rpc(U.chair, 'select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']), /只有财政或查账可以审核/);
  await assert.rejects(rpc(U.faith, 'select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']), /只有财政或查账可以审核/);
  await tx(U.fin, async (c) => {
    await fails(c, 'select public.review_claim($1, $2, $3)', [id, 'MAYBE', ''], /审核结果不正确/);
    const r = (await c.query('select public.review_claim($1, $2, $3) r', [id, 'APPROVED', '没问题'])).rows[0].r;
    assert.strictEqual(r.message, 'Claim 已批准。');
    const t = await asOwner(c, 'select type, category, amount, account from public.finance_txns where ref_id = $1', [id]);
    assert.deepStrictEqual(t.map((x) => [x.type, x.account, Number(x.amount)]), [['支出', '现金', 10]]);
    await fails(c, 'select public.review_claim($1, $2, $3)', [id, 'REJECTED', ''], /已经批准过了.*不能重复审核/);
  });
  const own = await insertClaim('fin', '财政自己的', 15, '财政');
  await assert.rejects(rpc(U.fin, 'select public.review_claim($1, $2, $3)', [own, 'APPROVED', '']), /不能审核自己的/);
  assert.strictEqual((await rpc(U.aud, 'select public.review_claim($1, $2, $3)', [own, 'APPROVED', ''])).success, true, '查账可以审财政的');
});

test('防重复：两个人同时批准同一张 Claim，只会成功一次、只有一笔支出', async () => {
  const id = await insertClaim('wit', '同时批准测试', 99, '见证组');
  const c1 = await db.connect(), c2 = await db.connect();
  const begin = async (c, uid) => {
    await c.query('begin');
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: 'authenticated' })]);
    await c.query('set local role authenticated');
  };
  try {
    await begin(c1, U.fin); await begin(c2, U.aud);
    await c1.query('select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']);
    // c2 会卡住等 c1 的锁；c1 commit 后 c2 重新读到「已批准」而失败
    const second = c2.query('select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']).then(() => 'ok', (e) => e.message);
    await new Promise((r) => setTimeout(r, 300));
    await c1.query('commit');
    const msg = await second;
    await c2.query('rollback');
    assert.match(msg, /不能重复审核/);
    const n = (await db.client.query('select count(*)::int n from public.finance_txns where ref_id = $1', [id])).rows[0].n;
    assert.strictEqual(n, 1);
  } finally { await c1.end(); await c2.end(); }
});

test('资料库约束：同一张 Claim 不可能有两笔有效的财政交易', async () => {
  const id = (await db.client.query("select id from public.claims where description = '同时批准测试'")).rows[0].id;
  await assert.rejects(db.client.query(
    "insert into public.finance_txns (txn_date, type, amount, account, ref_id) values (current_date, '支出', 99, '现金', $1)", [id]), /duplicate key/);
});

/* ---------- 付款、确认收到 ---------- */

test('付款与确认：没批准不能付款；不能重复付款；只有申请人能确认；确认通知财政', async () => {
  const pending = await insertClaim('faith', '还没批准', 12, '信仰组');
  await assert.rejects(rpc(U.fin, 'select public.mark_claim_paid($1, $2, $3)', [pending, '现金', '']), /要先批准/);
  const id = (await db.client.query("select id from public.claims where description = '信仰组的'")).rows[0].id;
  await assert.rejects(rpc(U.faith, 'select public.mark_claim_paid($1, $2, $3)', [id, '现金', '']), /只有财政或查账可以标记已付款/);
  await tx(U.fin, async (c) => {
    // 先确认一下这张在之前的测试里批准过（tx 会 rollback，所以这里重新批准）
    await asOwner(c, "update public.claims set status = 'APPROVED' where id = $1", [id]);
    const r = (await c.query('select public.mark_claim_paid($1, $2, $3) r', [id, '银行转账', ''])).rows[0].r;
    assert.match(r.message, /已标记为已付款/);
    await fails(c, 'select public.mark_claim_paid($1, $2, $3)', [id, '现金', ''], /已经标记付款了/);
    await asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.faith2, role: 'authenticated' })]);
    await fails(c, 'select public.confirm_claim_received($1)', [id], /只有申请人自己/);
    await asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.faith, role: 'authenticated' })]);
    assert.strictEqual((await c.query('select public.confirm_claim_received($1) r', [id])).rows[0].r.message, '已确认收到，谢谢！');
    assert.strictEqual((await c.query('select public.confirm_claim_received($1) r', [id])).rows[0].r.message, '已经确认过了，谢谢！');
    const m = (await asOwner(c, "select to_emails, cc_emails from public.email_outbox where subject like 'Claim 已确认收到%'"))[0];
    assert.deepStrictEqual([m.to_emails, m.cc_emails], [['fin@example.com'], ['aud@example.com']]);
  });
});

test('付款账户：选银行转账就扣银行，选现金就扣现金；别的写法会被挡', async () => {
  await tx(U.fin, async (c) => {
    await asOwner(c, 'update public.finance_txns set voided_at = now() where voided_at is null');
    const mk = async (d) => (await asOwner(c, `insert into public.claims (applicant_id, applicant_name, claim_date, description, grp, amount)
      values ($1, '张三', $2, $3, '信仰组', 50) returning id`, [U.faith, `${cy}-04-01`, d]))[0].id;
    const bank = await mk('银行付的'), cash = await mk('现金付的');
    for (const id of [bank, cash]) await c.query('select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']);
    assert.deepStrictEqual(balances(await report(c)), { '奉献在手': 0, '现金在手': -100, '银行存款': 0 });
    await fails(c, 'select public.mark_claim_paid($1, $2, $3)', [bank, '支票', ''], /请选「现金」或「银行转账」/);
    await c.query('select public.mark_claim_paid($1, $2, $3)', [bank, '银行转账', '']);
    await c.query('select public.mark_claim_paid($1, $2, $3)', [cash, '现金', '']);
    assert.deepStrictEqual(balances(await report(c)), { '奉献在手': 0, '现金在手': -50, '银行存款': -50 });
  });
});

test('撤销批准：只有财政 / 查账；要写原因；支出作废、回到待审核、可以重新批准；确认收到后不能撤销', async () => {
  const id = await insertClaim('faith', '批错的', 77, '信仰组');
  const call = [id, '金额写错'];
  await assert.rejects(rpc(U.fin, 'select public.unapprove_claim($1, $2)', call), /不是已批准/);
  await db.client.query("update public.claims set status = 'APPROVED' where id = $1", [id]);
  for (const who of ['faith', 'chair', 'wit']) await assert.rejects(rpc(U[who], 'select public.unapprove_claim($1, $2)', call), /只有财政或查账可以撤销批准/);
  await assert.rejects(rpc(U.old, 'select public.unapprove_claim($1, $2)', call), /只能查看/);
  await assert.rejects(rpc(null, 'select public.unapprove_claim($1, $2)', call), /permission denied/);
  await db.client.query("update public.claims set status = 'PENDING' where id = $1", [id]);
  await tx(U.fin, async (c) => {
    await c.query('select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']);
    await c.query('select public.mark_claim_paid($1, $2, $3)', [id, '现金', '']);
    await fails(c, 'select public.unapprove_claim($1, $2)', [id, ' '], /请填写撤销的原因/);
    const r = (await c.query('select public.unapprove_claim($1, $2) r', call)).rows[0].r;
    assert.strictEqual(r.success, true);
    const cl = (await asOwner(c, 'select status, paid_at, pay_method, reviewer, fin_synced from public.claims where id = $1', [id]))[0];
    assert.deepStrictEqual(cl, { status: 'PENDING', paid_at: null, pay_method: '', reviewer: '', fin_synced: false });
    const live = () => asOwner(c, 'select id from public.finance_txns where ref_id = $1 and voided_at is null', [id]);
    assert.strictEqual((await live()).length, 0, '支出作废');
    const m = (await asOwner(c, "select to_emails, cc_emails from public.email_outbox where subject like 'Claim 的批准已撤销%'"))[0];
    assert.deepStrictEqual([m.to_emails, [...m.cc_emails].sort()], [['faith@example.com'], ['aud@example.com', 'fin@example.com']]);
    await c.query('select public.review_claim($1, $2, $3)', [id, 'APPROVED', '']);
    assert.strictEqual((await live()).length, 1, '重新批准只有一笔有效支出');
    await as(c, 'faith');
    await c.query('select public.confirm_claim_received($1)', [id]);
    await as(c, 'fin');
    await fails(c, 'select public.unapprove_claim($1, $2)', call, /已经确认收到钱，不能撤销/);
  });
  const own = await insertClaim('fin', '财政自己的二', 15, '财政');
  await db.client.query("update public.claims set status = 'APPROVED' where id = $1", [own]);
  await assert.rejects(rpc(U.fin, 'select public.unapprove_claim($1, $2)', [own, 'x']), /不能处理自己的 Claim/);
  await db.client.query("update public.claims set status = 'REJECTED' where id = any($1)", [[own, id]]);
});

test('卸任的人可以确认自己以前的 Claim 收到了', async () => {
  const id = (await db.client.query("select id from public.claims where description = '卸任时的'")).rows[0].id;
  await db.client.query("update public.claims set status = 'APPROVED' where id = $1", [id]);
  try {
    assert.strictEqual((await rpc(U.old, 'select public.confirm_claim_received($1)', [id])).success, true);
  } finally { await db.client.query("update public.claims set status = 'PENDING' where id = $1", [id]); }
});

/* ---------- 奉献 ---------- */

test('奉献：只有财政 / 查账；同时记一笔奉献在手的收入；按两次会被挡', async () => {
  await assert.rejects(rpc(U.chair, 'select public.submit_offering($1)', [{ date: `${cy}-03-02`, amount: '100' }]), /只有财政或查账可以新增奉献/);
  await tx(U.fin, async (c) => {
    const data = { date: `${cy}-03-02`, eventName: '青年团契聚会', amount: '120.00', attendance: '35', counter: '张三' };
    const r = (await c.query('select public.submit_offering($1) r', [data])).rows[0].r;
    const t = (await asOwner(c, 'select type, category, account, amount from public.finance_txns where ref_id = $1', [r.id]))[0];
    assert.deepStrictEqual([t.type, t.category, t.account, Number(t.amount)], ['收入', '奉献', '奉献在手', 120]);
    await fails(c, 'select public.submit_offering($1)', [data], /按了两次/);
    await c.query('select public.submit_offering($1)', [{ ...data, amount: '80' }]); // 不一样的金额可以
    await fails(c, 'select public.submit_offering($1)', [{ ...data, amount: '0' }], /正确的金额/);
  });
});

test('修改奉献：只有财政 / 查账；奉献和财政交易一起改；已删除的不能改', async () => {
  const p = { date: `${cy}-03-09`, eventName: '青年崇拜', amount: '88.80', attendance: '40', counter: '李四', remark: '数错了' };
  await assert.rejects(rpc(U.chair, 'select public.update_offering($1, $2)', ['OFF-0001', p]), /只有财政或查账可以修改奉献/);
  await assert.rejects(rpc(U.faith, 'select public.update_offering($1, $2)', ['OFF-0001', p]), /只有财政或查账可以修改奉献/);
  await assert.rejects(rpc(U.old, 'select public.update_offering($1, $2)', ['OFF-0001', p]), /只能查看/);
  await assert.rejects(rpc(null, 'select public.update_offering($1, $2)', ['OFF-0001', p]), /permission denied/);
  await tx(U.aud, async (c) => {
    const id = (await c.query('select public.submit_offering($1) r', [{ date: `${cy}-03-02`, eventName: '青年团契聚会', amount: '120' }])).rows[0].r.id;
    await fails(c, 'select public.update_offering($1, $2)', ['OFF-9999', p], /找不到这笔奉献/);
    await fails(c, 'select public.update_offering($1, $2)', [id, { ...p, amount: '0' }], /正确的金额/);
    await fails(c, 'select public.update_offering($1, $2)', [id, { ...p, date: '' }], /请填写日期/);
    assert.strictEqual((await c.query('select public.update_offering($1, $2) r', [id, p])).rows[0].r.success, true);
    const d = (await c.query('select public.get_finance_data($1) r', [cy])).rows[0].r;
    const o = d.offerings.find((x) => x.id === id), t = d.txns.find((x) => x['参考编号'] === id);
    assert.deepStrictEqual([o.eventName, o.attendance, Number(o.amount), o.counter, o.remark], ['青年崇拜', 40, 88.8, '李四', '数错了']);
    assert.deepStrictEqual([t['说明'], Number(t['金额']), t['类型'], t['账户'], t['交易日期'].slice(0, 10)], ['本周奉献: 青年崇拜', 88.8, '收入', '奉献在手', `${cy}-03-09`]);
    await c.query('select public.void_finance_txn($1)', [t['交易编号']]);
    await fails(c, 'select public.update_offering($1, $2)', [id, p], /已经删除了/);
  });
});

/* ---------- 财政交易、预算、报告 ---------- */

test('财政交易：只有财政 / 查账 / 管理员；自动产生的不能改金额；Claim 产生的不能删；删除只做标记', async () => {
  await assert.rejects(rpc(U.chair, 'select public.get_finance_data($1)', [cy]), /只有财政、查账或管理员/);
  await assert.rejects(rpc(U.faith, 'select public.save_finance_txn($1)', [{}]), /只有财政、查账或管理员/);
  assert.strictEqual((await rpc(U.sys, 'select public.get_finance_data($1)', [cy])).success, true);
  await tx(U.fin, async (c) => {
    await fails(c, 'select public.save_finance_txn($1)', [{ type: '转账', amount: '10', date: `${cy}-01-01`, account: '现金', toAccount: '现金' }], /转入的账户/);
    const t = (await c.query('select public.save_finance_txn($1) r', [{ type: '支出', amount: '30', date: `${cy}-02-01`, account: '现金', category: '文具' }])).rows[0].r;
    await c.query('select public.void_finance_txn($1)', [t.id]);
    const v = (await asOwner(c, 'select voided_at is not null v from public.finance_txns where id = $1', [t.id]))[0];
    assert.strictEqual(v.v, true, '资料要留着');
    const list = (await c.query('select public.get_finance_data($1) r', [cy])).rows[0].r.txns;
    assert.ok(!list.some((x) => x['交易编号'] === t.id), '删除后不显示');
    const clm = (await asOwner(c, "select id from public.finance_txns where ref_id like 'CLM-%' limit 1"))[0].id;
    await fails(c, 'select public.void_finance_txn($1)', [clm], /Claim 批准后产生的/);
    await fails(c, 'select public.save_finance_txn($1)', [{ id: clm, type: '支出', amount: '1', date: `${cy}-03-01`, account: '现金' }], /自动产生的/);
    // 类型也锁住：Claim 的支出不能改成收入；奉献的日期、类型、金额要用「修改奉献」；账户和类别可以改
    const row = (await asOwner(c, 'select amount, txn_date::text d from public.finance_txns where id = $1', [clm]))[0];
    await fails(c, 'select public.save_finance_txn($1)', [{ id: clm, type: '收入', amount: row.amount, date: row.d, account: '现金' }], /类型和金额不能改/);
    assert.strictEqual((await c.query('select public.save_finance_txn($1) r', [{ id: clm, type: '支出', amount: row.amount, date: row.d, account: '银行', category: '点心' }])).rows[0].r.success, true);
    const off = (await c.query('select public.submit_offering($1) r', [{ date: `${cy}-03-02`, amount: '120' }])).rows[0].r.id;
    const offTxn = (await asOwner(c, 'select id from public.finance_txns where ref_id = $1', [off]))[0].id;
    const base = { id: offTxn, type: '收入', amount: '120', date: `${cy}-03-02`, account: '奉献在手', category: '奉献' };
    for (const bad of [{ type: '支出' }, { amount: '121' }, { date: `${cy}-03-03` }]) await fails(c, 'select public.save_finance_txn($1)', [{ ...base, ...bad }], /请按「修改奉献」/);
    assert.strictEqual((await c.query('select public.save_finance_txn($1) r', [{ ...base, account: '银行' }])).rows[0].r.success, true);
  });
});

test('财政报告：按预算项目分类，余额按账户计算，转账不算收入支出', async () => {
  await tx(U.fin, async (c) => {
    await asOwner(c, `update public.finance_txns set voided_at = now() where voided_at is null`); // 只算这个测试的交易
    await c.query('select public.save_finance_budget($1, $2)', [cy, JSON.stringify([
      { type: '收入', item: '奉献', budget: '5000' }, { type: '支出', item: '信仰组', budget: '800' }, { type: '支出', item: '文具', budget: '' }])]);
    const add = (d) => c.query('select public.save_finance_txn($1)', [d]);
    await add({ type: '收入', amount: '1000', date: `${cy}-01-05`, account: '银行', category: '上年余额' });
    await add({ type: '收入', amount: '300', date: `${cy}-01-10`, account: '奉献在手', category: '奉献' });
    await add({ type: '收入', amount: '50', date: `${cy}-01-11`, account: '现金', category: '义卖', description: '义卖收入' });
    await add({ type: '支出', amount: '120', date: `${cy}-01-12`, account: '现金', category: '点心', group: '信仰组' });
    await add({ type: '支出', amount: '20', date: `${cy}-01-13`, account: '现金', category: '杂费' });
    await add({ type: '转账', amount: '300', date: `${cy}-01-14`, account: '奉献在手', toAccount: '银行' });
    await add({ type: '收入', amount: '999', date: `${cy}-03-01`, account: '现金', category: '奉献' }); // 不在一月内
    const r = (await asOwner(c, 'select private.fin_report($1, 1) r', [cy]))[0].r;
    assert.strictEqual(r.title, `${cy}年播恩堂青年团契一月至一月财政报告`);
    const inc = Object.fromEntries(r.income.map((x) => [x.label, Number(x.actual)]));
    assert.deepStrictEqual(inc, { [`${cy - 1}年余额`]: 1000, '奉献': 300, '义卖': 50, '其他': 0 });
    const exp = Object.fromEntries(r.expense.map((x) => [x.label, Number(x.actual)]));
    assert.deepStrictEqual(exp, { '信仰组': 120, '文具': 0, '其他': 20 });
    assert.deepStrictEqual(Object.fromEntries(Object.entries(r.balances).map(([k, v]) => [k, Number(v)])),
      { '奉献在手': 0, '现金在手': -90, '银行存款': 1300 });
    assert.deepStrictEqual([Number(r.incomeTotal), Number(r.expenseTotal), Number(r.incomeBudget), Number(r.expenseBudget)], [1350, 140, 5000, 800]);
    assert.strictEqual(r.treasurer, '财政乙');
  });
});

test('财政报告：预算有两行同名项目时，一笔支出只算进一行；类别不清楚会被挡；一模一样的两行不能存', async () => {
  await tx(U.fin, async (c) => {
    await asOwner(c, 'update public.finance_txns set voided_at = now() where voided_at is null');
    const save = (items) => ['select public.save_finance_budget($1, $2)', [cy, JSON.stringify(items)]];
    const two = [{ type: '支出', item: '青年主日捐', desc: '（年会）', budget: '920' }, { type: '支出', item: '青年主日捐', desc: '（教区）', budget: '460' },
      { type: '支出', item: '信仰组', budget: '400' }, { type: '支出', item: '其他', budget: '80' }];
    await fails(c, ...save([...two, { type: '支出', item: '青年主日捐', desc: '（年会）', budget: '1' }]), /两行一样的支出「青年主日捐（年会）」/);
    await c.query(...save(two));
    const add = (category, amount, extra = {}) => ({ type: '支出', amount, date: `${cy}-01-05`, account: '现金', category, ...extra });
    await fails(c, 'select public.save_finance_txn($1)', [add('青年主日捐', '920')], /有 2 行「青年主日捐」.*「青年主日捐（年会）」、「青年主日捐（教区）」/);
    await c.query('select public.save_finance_txn($1)', [add('青年主日捐（年会）', '920')]);
    await c.query('select public.save_finance_txn($1)', [add('青年主日捐（教区）', '460')]);
    await c.query('select public.save_finance_txn($1)', [add('点心', '30', { group: '信仰组' })]);
    await c.query('select public.save_finance_txn($1)', [add('杂费', '5')]);
    const acts = (r) => Object.fromEntries(r.expense.map((x) => [x.label, Number(x.actual)]));
    let r = await report(c);
    assert.deepStrictEqual(acts(r), { '青年主日捐（年会）': 920, '青年主日捐（教区）': 460, '信仰组': 30, '其他': 5 });
    assert.strictEqual(Number(r.expenseTotal), 1415);
    // 以前就存在、类别没写完整的交易：只算进第一行，不会算两次
    await asOwner(c, "insert into public.finance_txns (txn_date, type, category, amount, account) values ($1, '支出', '青年主日捐', 10, '现金')", [`${cy}-01-06`]);
    r = await report(c);
    assert.deepStrictEqual([acts(r)['青年主日捐（年会）'], acts(r)['青年主日捐（教区）'], Number(r.expenseTotal)], [930, 460, 1425]);
  });
});

/* ---------- 收据 ---------- */

test('收据：看得到 Claim 的人才看得到收据；未登入的人不行', async () => {
  const p = `${cy}/1700000001-rcp.jpg`;
  await db.client.query("update public.claims set receipt_path = $1 where description = '见证组的'", [p]);
  assert.strictEqual(await rpc(U.fin, 'select public.can_view_receipt($1)', [p]), true);
  assert.strictEqual(await rpc(U.wit, 'select public.can_view_receipt($1)', [p]), true);
  assert.strictEqual(await rpc(U.faith, 'select public.can_view_receipt($1)', [p]), false);
  assert.strictEqual(await rpc(U.wit, 'select public.can_view_receipt($1)', ['2026/不存在.jpg']), false);
  await assert.rejects(rpc(null, 'select public.can_view_receipt($1)', [p]), /permission denied/);
});
