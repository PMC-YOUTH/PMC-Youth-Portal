// 阶段 5：事工、会议、组别提交、报告资料、议案、财政报告签名、报告存档、交换节目时事工一起搬
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, rpc, tx, fails, asOwner, cy;
const plan = (o) => Object.assign({ year: String(cy), group: '信仰组', category: '聚会', name: '祷告会' }, o);
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

test.before(async () => {
  H = await setup(); ({ db, U, rpc, tx, fails, asOwner, cy } = H);
  await H.user('sys', 'sys@example.com', '系统管理员', null, null, { sysAdmin: true });
  await H.user('chair', 'chair@example.com', '主席甲', '行政组', '主席');
  await H.user('sec', 'sec@example.com', '文书丙', '文书', '文书');
  await H.user('fin', 'fin@example.com', '财政乙', '财政', '财政');
  await H.user('aud', 'aud@example.com', '查账丁', '查账', '查账');
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员');
  await H.user('wit', 'wit@example.com', '李四', '见证组', '职员');
  await H.user('old', 'old@example.com', '王五', '信仰组', '职员', { year: cy - 1, status: '已卸任' });
  const ins = (grp, name, year = cy, extra = {}) => db.client.query(
    `insert into public.ministries (year, grp, category, serial, name, budget, event_id, planned_date) values ($1, $2, '聚会', $3, $4, $5, $6, $7) returning id`,
    [year, grp, extra.serial || '', name, extra.budget || null, extra.eventId || '', extra.planned || null]).then((r) => r.rows[0].id);
  U.mFaith = await ins('信仰组', '信仰组的事工', cy, { budget: 100 });
  U.mWit = await ins('见证组', '见证组的事工');
  U.mOld = await ins('信仰组', '去年的事工', cy - 1);
  U.mOlder = await ins('信仰组', '前年的事工', cy - 2);
});
test.after(async () => { if (db) await db.stop(); });

/* ---------- 看得到什么 ---------- */

test('事工资料：各组只看自己组；文书、管理员看全部', async () => {
  const names = (d) => d.ministries.map((m) => m['事工名称']).sort();
  assert.deepStrictEqual(names(await rpc(U.faith, 'select public.get_ministry_system_data($1, 2)', [cy])), ['信仰组的事工']);
  assert.deepStrictEqual(names(await rpc(U.wit, 'select public.get_ministry_system_data($1, 2)', [cy])), ['见证组的事工']);
  assert.deepStrictEqual(names(await rpc(U.sec, 'select public.get_ministry_system_data($1, 2)', [cy])), ['信仰组的事工', '见证组的事工']);
  const d = await rpc(U.sec, 'select public.get_ministry_system_data($1, 2)', [cy]);
  assert.strictEqual(d.user.isOffice, true);
  assert.strictEqual((await rpc(U.chair, 'select public.get_ministry_system_data($1, 2)', [cy])).user.isOffice, false, '主席不是文书');
  await assert.rejects(rpc(null, 'select public.get_ministry_system_data($1, 2)', [cy]), /permission denied/);
});

test('事工历史：别组看不到', async () => {
  assert.strictEqual((await rpc(U.faith, 'select public.get_ministry_history($1)', [U.mFaith])).ministry['事工名称'], '信仰组的事工');
  await assert.rejects(rpc(U.faith, 'select public.get_ministry_history($1)', [U.mWit]), /不能查看其他组/);
  await assert.rejects(rpc(U.fin, 'select public.get_ministry_history($1)', [U.mWit]), /还没有组别任期/);
});

/* ---------- 改 ---------- */

test('年度计划：自己组可以新增（序号自动编），别组不行；上一届锁定只读', async () => {
  await tx(U.faith, async (c) => {
    const r1 = (await c.query('select public.save_ministry_plan($1) r', [plan({ name: '新事工一', budget: '150' })])).rows[0].r;
    const r2 = (await c.query('select public.save_ministry_plan($1) r', [plan({ name: '新事工二' })])).rows[0].r;
    // 信仰组今年已经有一个事工（U.mFaith），所以新的接在后面（序号规则另有测试：ministry_serial.test.js）
    assert.deepStrictEqual([r1.ministry['序号'], r2.ministry['序号']], ['2.2', '2.3']);
    assert.strictEqual(Number(r1.ministry['预算']), 150);
    await fails(c, 'select public.save_ministry_plan($1)', [plan({ group: '见证组' })], /不能查看其他组/);
    await fails(c, 'select public.save_ministry_plan($1)', [plan({ category: '乱写' })], /类别不正确/);
    await fails(c, 'select public.save_ministry_plan($1)', [plan({ ministryId: U.mWit })], /不能查看其他组/);
    // 上一届在 1 月 31 日前还有宽限期，所以这里用两届前的资料测试「锁定」（宽限期另有测试：handover_grace.test.js）
    await fails(c, 'select public.save_ministry_plan($1)', [plan({ ministryId: U.mOlder, year: String(cy - 2) })], /已锁定为只读/);
  });
  await assert.rejects(rpc(U.old, 'select public.save_ministry_plan($1)', [plan()]), /只能查看/);
  assert.strictEqual((await rpc(U.sys, 'select public.save_ministry_plan($1)', [plan({ ministryId: U.mOld, year: String(cy - 1), name: '管理员改的' })])).success, true, '管理员可以改上一届');
});

test('会议更新：同一个事工同一次会议只有一笔（再存就是更新）', async () => {
  await tx(U.faith, async (c) => {
    const d = { ministryId: U.mFaith, year: String(cy), meetingNo: '2', status: '进行中', progress: '第一次', expense: '30' };
    const a = (await c.query('select public.save_ministry_update($1) r', [d])).rows[0].r;
    const b = (await c.query('select public.save_ministry_update($1) r', [{ ...d, progress: '改过了', expense: '' }])).rows[0].r;
    assert.strictEqual(a.updateId, b.updateId);
    const u = (await asOwner(c, 'select progress, expense from public.ministry_updates where ministry_id = $1', [U.mFaith]));
    assert.deepStrictEqual([u.length, u[0].progress, u[0].expense], [1, '改过了', null]);
    await fails(c, 'select public.save_ministry_update($1)', [{ ...d, ministryId: U.mWit }], /不能查看其他组/);
    await fails(c, 'select public.save_ministry_update($1)', [{ ...d, meetingNo: '5' }], /会议次数不正确/);
  });
});

test('事工统计：自己组可以记，别组不行', async () => {
  await tx(U.faith, async (c) => {
    const r = (await c.query('select public.save_ministry_stat($1) r', [{ ministryId: U.mFaith, year: String(cy), meetingNo: '2', item: '出席', value: '12', unit: '人' }])).rows[0].r;
    assert.match(r.statId, /^STAT-/);
    await fails(c, 'select public.save_ministry_stat($1)', [{ ministryId: U.mWit, year: String(cy), meetingNo: '2', item: 'x' }], /不能查看其他组/);
    await fails(c, 'select public.save_ministry_stat($1)', [{ ministryId: U.mFaith, year: String(cy), meetingNo: '2', item: '' }], /请填写统计项目/);
  });
});

/* ---------- 提交、会议 ---------- */

test('组别提交：组员提交会通知文书；只有文书 / 管理员能改状态', async () => {
  await tx(U.faith, async (c) => {
    const r = (await c.query('select public.submit_ministry_group_report($1, 2, $2, $3) r', [cy, '', '请查看'])).rows[0].r;
    assert.strictEqual(r.message, '信仰组 已提交，文书会收到 Email 通知。');
    const m = (await asOwner(c, "select to_emails from public.email_outbox where subject like '信仰组 已提交%'"))[0];
    assert.deepStrictEqual(m.to_emails, ['sec@example.com']);
    await fails(c, 'select public.submit_ministry_group_report($1, 2, $2, $3)', [cy, '见证组', ''], /不能查看其他组/);
    await fails(c, 'select public.set_ministry_group_submission_status($1, 2, $2, $3, $4)', [cy, '信仰组', '已确认', ''], /只有文书或管理员/);
  });
  await tx(U.sec, async (c) => {
    await c.query('select public.set_ministry_group_submission_status($1, 2, $2, $3, $4)', [cy, '信仰组', '已退回', '请补资料']);
    const x = (await asOwner(c, 'select status, note from public.ministry_submissions where year = $1 and meeting_no = 2', [cy]))[0];
    assert.deepStrictEqual([x.status, x.note], ['已退回', '请补资料']);
    await fails(c, 'select public.set_ministry_group_submission_status($1, 2, $2, $3, $4)', [cy, '信仰组', '乱写', ''], /提交状态不正确/);
  });
});

test('会议：只有文书 / 管理员能改；会议报告中心会自动建好四次会议', async () => {
  const center = await rpc(U.sec, 'select public.get_meeting_center_data($1)', [cy]);
  assert.strictEqual(center.meetings.length, 4);
  assert.deepStrictEqual(center.meetings.map((m) => m['会议类型']), ['年度策划', '', '', '']);
  assert.deepStrictEqual(center.progress['2']['信仰组'], { total: 1, updated: 0 });
  await assert.rejects(rpc(U.faith, 'select public.save_ministry_meeting($1)', [{ year: String(cy), meetingNo: '2' }]), /只有文书或管理员/);
  await tx(U.sec, async (c) => {
    const r = (await c.query('select public.save_ministry_meeting($1) r', [{ year: String(cy), meetingNo: '2', meetingDate: `${cy}-05-03`, status: '进行中' }])).rows[0].r;
    assert.strictEqual(r.meetingId, `MTG-${cy}-02`);
  });
});

/* ---------- 报告资料、议案 ---------- */

test('会议报告资料：只有文书 / 管理员；不含已停用的事工；更新只到这一次会议', async () => {
  await db.client.query("insert into public.ministries (year, grp, category, name, status) values ($1, '信仰组', '聚会', '停用的', '已停用')", [cy]);
  await db.client.query("insert into public.ministry_updates (ministry_id, year, meeting_no, grp, progress) values ($1, $2, 3, '信仰组', '第三次的')", [U.mFaith, cy]);
  const src = await rpc(U.sec, 'select public.get_ministry_report_source($1, 2)', [cy]);
  assert.ok(!src.ministries.some((m) => m['事工名称'] === '停用的'));
  assert.ok(!src.updates.some((u) => u['本次进度'] === '第三次的'), '第二次会议的报告不含第三次的更新');
  assert.deepStrictEqual(src.groupStaff['信仰组'], '张三');
  for (const k of ['faith', 'chair', 'fin', 'old']) {
    await assert.rejects(rpc(U[k], 'select public.get_ministry_report_source($1, 2)', [cy]), /只有文书或管理员|只能查看/, k);
  }
});

test('议案首页：文书、主席可以编辑；职员不行；清除后回到预设', async () => {
  const g = await rpc(U.faith, 'select public.get_meeting_cover($1, 2)', [cy]);
  assert.deepStrictEqual([g.saved, g.canEdit, g.staffRoles['主席']], [false, false, '主席甲']);
  assert.strictEqual((await rpc(U.chair, 'select public.get_meeting_cover($1, 2)', [cy])).canEdit, true);
  await assert.rejects(rpc(U.faith, 'select public.save_meeting_cover($1, 2, $2)', [cy, { date: `${cy}-05-03` }]), /只有文书、主席或管理员/);
  await tx(U.chair, async (c) => {
    await c.query('select public.save_meeting_cover($1, 2, $2)', [cy, { date: `${cy}-05-10`, venue: '播恩堂' }]);
    const r = (await c.query('select public.get_meeting_cover($1, 2) r', [cy])).rows[0].r;
    assert.deepStrictEqual([r.saved, r.cover.venue, r.meeting['会议日期']], [true, '播恩堂', `${cy}-05-10T00:00:00`]);
    await c.query('select public.save_meeting_cover($1, 2, null)', [cy]);
    assert.strictEqual((await c.query('select public.get_meeting_cover($1, 2) r', [cy])).rows[0].r.saved, false);
  });
});

/* ---------- 财政报告签名 ---------- */

const sign = (c, key, url, month = 3) => c.query('select public.sign_finance_report($1, $2, $3, $4) r', [cy, month, key, url]).then((x) => x.rows[0].r);
const as = (c, who) => asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[who], role: 'authenticated' })]);
const outbox = (c, like) => asOwner(c, 'select to_emails, cc_emails, subject from public.email_outbox where subject like $1 order by id', [like]);

test('财政报告签名：各签各的；别组、卸任、匿名被挡；格式不对会挡', async () => {
  await assert.rejects(rpc(U.faith, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'treasurer', PNG]), /只有财政、查账或管理员/);
  await assert.rejects(rpc(U.old, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'treasurer', PNG]), /只能查看/);
  await assert.rejects(rpc(null, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'treasurer', PNG]), /permission denied/);
  await assert.rejects(rpc(U.fin, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'auditor', PNG]), /只有查账可以签「查账签名」/);
  await assert.rejects(rpc(U.aud, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'treasurer', PNG]), /只有财政可以签「财政签名」/);
  await assert.rejects(rpc(U.fin, 'select public.sign_finance_report($1, 3, $2, $3)', [cy, 'treasurer', 'javascript:alert(1)']), /签名图片不正确/);
  await assert.rejects(rpc(U.fin, 'select public.sign_finance_report($1, 13, $2, $3)', [cy, 'treasurer', PNG]), /月份不正确/);
  await assert.rejects(rpc(U.fin, 'select public.store_finance_signatures($1, 3, $2)', [cy, { auditor: PNG }]), /does not exist/, '旧的一次存两格已拿掉');
  // 管理员两格都可以签（备用）
  const r = await rpc(U.sys, 'select public.get_finance_signatures($1, 3) r', [cy]);
  assert.deepStrictEqual(r.canSign, { treasurer: true, auditor: true });
  assert.deepStrictEqual((await rpc(U.fin, 'select public.get_finance_signatures($1, 3) r', [cy])).canSign, { treasurer: true, auditor: false });
  assert.deepStrictEqual((await rpc(U.aud, 'select public.get_finance_signatures($1, 3) r', [cy])).canSign, { treasurer: false, auditor: true });
});

test('财政报告签名流程：财政签 → 通知查账；查账签（财政的保留）→ 通知文书；文书议案拿得到两个签名', async () => {
  const PNG2 = PNG.replace('ErkJggg==', 'ErkJggA=');
  await tx(U.fin, async (c) => {
    const a = await sign(c, 'treasurer', PNG);
    assert.deepStrictEqual(Object.keys(a.sigs), ['treasurer']);
    assert.strictEqual(a.meta.treasurer.by, '财政乙');
    assert.match(a.message, /已通知查账/);
    let o = await outbox(c, '%财政已签名，请查账签名');
    assert.strictEqual(o.length, 1);
    assert.deepStrictEqual([o[0].to_emails, o[0].cc_emails], [['aud@example.com'], ['fin@example.com']]);
    assert.match(o[0].subject, new RegExp(`^${cy} 年一月至三月财政报告`));
    await sign(c, 'treasurer', PNG);   // 同一张再按一次：不重复通知
    assert.strictEqual((await outbox(c, '%请查账签名')).length, 1);

    await as(c, 'aud');
    const b = await sign(c, 'auditor', PNG2);
    assert.deepStrictEqual([b.sigs.treasurer, b.sigs.auditor], [PNG, PNG2], '查账签名时财政的签名保留');
    assert.match(b.message, /已通知文书/);
    o = await outbox(c, '%财政、查账都已签名');
    assert.strictEqual(o.length, 1);
    assert.deepStrictEqual([o[0].to_emails, [...o[0].cc_emails].sort()], [['sec@example.com'], ['aud@example.com', 'fin@example.com']]);

    await as(c, 'sec');
    const m = (await c.query('select public.get_finance_report_for_meeting($1, 3) r', [cy])).rows[0].r;
    assert.deepStrictEqual([m.sigs.treasurer, m.sigs.auditor], [PNG, PNG2]);
    assert.match(m.report.title, /一月至三月财政报告/);

    await as(c, 'aud');
    const cl = await sign(c, 'auditor', '');
    assert.deepStrictEqual(Object.keys(cl.sigs), ['treasurer'], '拿掉自己的签名，财政的还在');
    assert.strictEqual((await outbox(c, '%都已签名')).length, 1, '拿掉签名不寄信');
  });
  await assert.rejects(rpc(U.faith, 'select public.get_finance_report_for_meeting($1, 3)', [cy]), /只有文书或管理员/);
});

test('签名后数字改了：旧签名不再放进报告、标明有改动；重新签会再通知；没关系的月份不受影响', async () => {
  await tx(U.fin, async (c) => {
    const txn = (d) => c.query('select public.save_finance_txn($1) r', [{ type: '支出', amount: '30', account: '现金', category: '文具', ...d }]).then((x) => x.rows[0].r.id);
    const stale = async () => (await c.query('select public.get_finance_data($1) r', [cy])).rows[0].r.staleSigs.map((x) => x.month);
    const sigs = async (m) => (await c.query('select public.get_finance_signatures($1, $2) r', [cy, m])).rows[0].r;
    await sign(c, 'treasurer', PNG); await sign(c, 'treasurer', PNG, 1);
    await as(c, 'aud'); await sign(c, 'auditor', PNG);
    assert.deepStrictEqual(await stale(), []);
    const id = await txn({ date: `${cy}-03-20` });
    let r = await sigs(3);
    assert.deepStrictEqual([r.sigs, r.meta.treasurer.changed, r.meta.auditor.changed], [{}, true, true]);
    assert.strictEqual((await sigs(1)).meta.treasurer.changed, false, '一月的报告没有受影响');
    assert.deepStrictEqual(await stale(), [3]);
    await as(c, 'sec');
    let m = (await c.query('select public.get_finance_report_for_meeting($1, 3) r', [cy])).rows[0].r;
    assert.deepStrictEqual([m.sigs, m.sigChanged], [{}, true]);
    await as(c, 'fin');
    await sign(c, 'treasurer', PNG);   // 同一张签名图，但是数字改过：算新的签名
    assert.strictEqual((await outbox(c, `${cy} 年一月至三月财政报告：财政已签名，请查账签名`)).length, 2);
    r = await sigs(3);
    assert.deepStrictEqual([Object.keys(r.sigs), r.meta.treasurer.changed, r.meta.auditor.changed], [['treasurer'], false, true]);
    await as(c, 'aud'); await sign(c, 'auditor', PNG);
    assert.deepStrictEqual(await stale(), []);
    await as(c, 'sec');
    m = (await c.query('select public.get_finance_report_for_meeting($1, 3) r', [cy])).rows[0].r;
    assert.deepStrictEqual([Object.keys(m.sigs).sort(), m.sigChanged], [['auditor', 'treasurer'], false]);
    // 改回原本的数字：报告跟签名时又一样，不算有改动
    await as(c, 'fin');
    const tmp = await txn({ date: `${cy}-02-01` });
    assert.deepStrictEqual(await stale(), [3]);
    await c.query('select public.void_finance_txn($1)', [tmp]);
    assert.deepStrictEqual(await stale(), []);
    await c.query('select public.void_finance_txn($1)', [id]);
    assert.deepStrictEqual(await stale(), [3]);
  });
});

test('预算案（month 0）也保存签名，议案附预算案时带进去', async () => {
  await tx(U.fin, async (c) => {
    await sign(c, 'treasurer', PNG, 0);
    assert.strictEqual((await outbox(c, `${cy} 年财政预算案：财政已签名，请查账签名`)).length, 1);
    await as(c, 'aud');
    await sign(c, 'auditor', PNG, 0);
    assert.strictEqual((await outbox(c, `${cy} 年财政预算案：财政、查账都已签名`)).length, 1);
    await as(c, 'sec');
    const m = (await c.query('select public.get_finance_report_for_meeting($1, 0) r', [cy])).rows[0].r;
    assert.deepStrictEqual(Object.keys(m.sigs).sort(), ['auditor', 'treasurer']);
    assert.ok(m.report.title, '预算案用全年报告的数字');
    const m3 = (await c.query('select public.get_finance_report_for_meeting($1, 3) r', [cy])).rows[0].r;
    assert.deepStrictEqual(m3.sigs, {}, '预算案的签名不会跑到月份报告');
  });
});

/* ---------- 存档 ---------- */

test('报告存档：财政报告要财政；会议报告要文书；会议状态变成「报告已生成」', async () => {
  const path = `${cy}/1700000000-report.docx`;
  await assert.rejects(rpc(U.sec, 'select public.save_generated_report($1)', [{ kind: 'finance', title: 'x', path }]), /只有财政、查账或管理员/);
  await assert.rejects(rpc(U.fin, 'select public.save_generated_report($1)', [{ kind: 'report', title: 'x', path }]), /只有文书或管理员/);
  await tx(U.sec, async (c) => {
    await fails(c, 'select public.save_generated_report($1)', [{ kind: 'report', title: 'x', path: '../x' }], /请先生成/);
    await c.query('select public.save_generated_report($1)', [{ kind: 'motion', year: String(cy), meetingNo: '2', title: '第二次会议议案', path }]);
    const m = (await asOwner(c, 'select status, report_doc_path from public.ministry_meetings where year = $1 and meeting_no = 2', [cy]))[0];
    assert.deepStrictEqual([m.status, m.report_doc_path], ['报告已生成', path]);
    const docs = (await c.query('select public.list_meeting_docs() r')).rows[0].r.meetings;
    const d = docs.find((x) => x['会议名称'] === '第二次会议议案');
    assert.deepStrictEqual([d['档案类型'], d['Word路径'], d['保存人']], ['会议议案', path, '文书丙（文书）']);
    assert.strictEqual(d['档案路径'], '', '没有 PDF 时，不能把 Word 当成 PDF');
  });
});

test('报告存档：PDF 和 Word 分开存；PDF 路径要真的是 .pdf；会议卡片拿得到档名', async () => {
  const path = `${cy}/1700000001-abc.docx`, pdfPath = `${cy}/1700000002-abc.pdf`;
  const save = 'select public.save_generated_report($1)';
  await assert.rejects(rpc(null, save, [{ kind: 'report', title: 'x', path, pdfPath }]));
  await assert.rejects(rpc(U.faith, save, [{ kind: 'report', title: 'x', path, pdfPath }]), /只有文书或管理员/);
  await tx(U.sec, async (c) => {
    await fails(c, save, [{ kind: 'report', title: 'x', path, pdfPath: path }], /PDF 档案不正确/);
    await fails(c, save, [{ kind: 'report', title: 'x', path, pdfPath: '../a.pdf' }], /PDF 档案不正确/);
    await c.query(save, [{ kind: 'motion', year: String(cy), meetingNo: '2', title: '第二次会议议案', path, pdfPath }]);
    const d = (await c.query('select public.list_meeting_docs() r')).rows[0].r.meetings.find((x) => x['Word路径'] === path);
    assert.strictEqual(d['档案路径'], pdfPath);
    const m = (await c.query('select public.get_meeting_center_data($1) r', [cy])).rows[0].r.meetings.find((x) => Number(x['会议次数']) === 2);
    assert.deepStrictEqual([m['报告Doc路径'], m['报告PDF路径'], m['报告名称']], [path, pdfPath, '第二次会议议案']);
    // 之后只存 Word：旧的 PDF 不能留在卡片上
    await c.query(save, [{ kind: 'motion', year: String(cy), meetingNo: '2', title: '第二次会议议案', path: `${cy}/1700000003-abc.docx` }]);
    const m2 = (await c.query('select public.get_meeting_center_data($1) r', [cy])).rows[0].r.meetings.find((x) => Number(x['会议次数']) === 2);
    assert.strictEqual(m2['报告PDF路径'], '');
  });
});

test('删除会议档案：财政报告和其他档案各有谁可以删；只隐藏不清掉；会议卡片跟着更新', async () => {
  const DEL = 'select public.delete_meeting_doc($1) r', save = 'select public.save_generated_report($1) r';
  const docs = async (c) => (await c.query('select public.list_meeting_docs() r')).rows[0].r.meetings;
  const mk = (who, name, type, path) => db.client.query('insert into public.meeting_docs (meeting_date, name, doc_type, file_path, uploaded_by_id) values (current_date, $1, $2, $3, $4) returning id',
    [name, type, path, who]).then((r) => r.rows[0].id);
  const fin = await mk(U.fin, '删除测试预算案', '财政报告', `${cy}/1-f.pdf`), up = await mk(U.faith, '删除测试会议记录', '会议记录', `${cy}/2-u.pdf`);
  // 匿名、卸任、没有权限的职员
  await assert.rejects(rpc(null, DEL, [up]));
  await assert.rejects(rpc(U.old, DEL, [up]), /只能查看/);
  await assert.rejects(rpc(U.wit, DEL, [up]), /只有行政组或上传的人/);
  await assert.rejects(rpc(U.faith, DEL, [fin]), /财政报告只有财政/);
  await assert.rejects(rpc(U.sec, DEL, [fin]), /财政报告只有财政/);
  await assert.rejects(rpc(U.chair, DEL, [fin]), /财政报告只有财政/);
  await assert.rejects(rpc(U.sec, DEL, ['MTG-9999']), /找不到/);
  // 清单上的「可删除」跟实际一样
  const flag = async (who, id) => (await rpc(who, 'select public.list_meeting_docs()')).meetings.find((x) => x['记录编号'] === id)['可删除'];
  assert.deepStrictEqual([await flag(U.faith, up), await flag(U.wit, up), await flag(U.sec, up), await flag(U.old, up)], [true, false, true, false]);
  assert.deepStrictEqual([await flag(U.fin, fin), await flag(U.aud, fin), await flag(U.sys, fin), await flag(U.sec, fin), await flag(U.faith, fin)], [true, true, true, false, false]);
  // 可以删的人
  for (const [who, id] of [[U.faith, up], [U.sec, up], [U.chair, up], [U.fin, fin], [U.aud, fin], [U.sys, fin]]) {
    await tx(who, async (c) => {
      assert.strictEqual((await c.query(DEL, [id])).rows[0].r.success, true);
      assert.ok(!(await docs(c)).some((x) => x['记录编号'] === id), '清单上不再出现');
      await fails(c, DEL, [id], /已经删除了/);
      const row = (await asOwner(c, 'select deleted_at is not null del, deleted_by, file_path from public.meeting_docs where id = $1', [id]))[0];
      assert.ok(row.del && row.deleted_by && row.file_path, '资料要保留');
      assert.strictEqual((await asOwner(c, `select count(*)::int n from public.audit_logs where action = '删除会议档案' and data_id = $1`, [id]))[0].n, 1);
    });
  }
  // 真的走一次：自己上传 → 系统记住是谁 → 自己可以删
  await tx(U.faith, async (c) => {
    const id = (await c.query('select public.save_meeting_doc($1) r', [{ date: `${cy}-01-03`, name: '自己上传的', type: '会议记录', path: `${cy}/4-u.pdf` }])).rows[0].r.id;
    assert.strictEqual((await docs(c)).find((x) => x['记录编号'] === id)['可删除'], true);
    assert.strictEqual((await c.query(DEL, [id])).rows[0].r.success, true);
  });
  // 会议卡片：删最新的那份 → 回到之前存的；全部删掉 → 按钮拿掉，状态不再是「报告已生成」
  await tx(U.sec, async (c) => {
    const one = async (n) => { await c.query(save, [{ kind: 'report', year: String(cy), meetingNo: '3', title: '删除测试第三次会议报告', path: `${cy}/3-${n}.docx`, pdfPath: `${cy}/3-${n}.pdf` }]);
      return (await docs(c)).find((x) => x['Word路径'] === `${cy}/3-${n}.docx`)['记录编号']; };
    const card = async () => { const m = (await c.query('select public.get_meeting_center_data($1) r', [cy])).rows[0].r.meetings.find((x) => Number(x['会议次数']) === 3); return [m['报告Doc路径'], m['报告PDF路径'], m['状态']]; };
    const a = await one('a'), b = await one('b');
    await c.query(DEL, [b]);
    assert.deepStrictEqual(await card(), [`${cy}/3-a.docx`, `${cy}/3-a.pdf`, '报告已生成']);
    await c.query(DEL, [a]);
    assert.deepStrictEqual(await card(), ['', '', '进行中']);
  });
});

/* ---------- 交换节目：事工日期一起搬；轮值表看得到事工日期 ---------- */

test('交换节目：两组相关的事工换日期、改关联节目', async () => {
  const d = (n) => { const x = new Date(Date.now() + 8 * 3600e3); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  const ev = async (date, name, grp) => (await db.client.query('insert into public.events (date, name, grp) values ($1, $2, $3) returning id', [date, name, grp])).rows[0].id;
  const a = await ev(d(10), '信仰聚会', '信仰组'), b = await ev(d(17), '见证聚会', '见证组');
  await db.client.query('update public.ministries set event_id = $1 where id = $2', [a, U.mFaith]);
  await db.client.query('update public.ministries set event_id = $1 where id = $2', ['', U.mWit]);
  await db.client.query('update public.ministries set planned_date = $1 where id = $2', [d(17), U.mWit]);
  const roster = await rpc(U.chair, 'select public.get_roster_data()');
  assert.ok(roster.ministryDates.some((x) => x.id === U.mFaith && x.date === d(10) && x.linked), '轮值表要看得到事工日期');
  await tx(U.faith, async (c) => {
    const req = (await c.query('select public.request_program_swap($1) r', [{ eventId: a, targetId: b }])).rows[0].r;
    await asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.chair, role: 'authenticated' })]);
    await c.query('select public.approve_program_swap($1)', [req.id]);
    await asOwner(c, `select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.wit, role: 'authenticated' })]);
    const r = (await c.query('select public.approve_program_swap($1) r', [req.id])).rows[0].r;
    assert.match(r.message, /已更新 2 个相关事工的日期/);
    const ms = await asOwner(c, 'select id, planned_date::text pd, event_id from public.ministries where id = any($1)', [[U.mFaith, U.mWit]]);
    const f = ms.find((x) => x.id === U.mFaith), w = ms.find((x) => x.id === U.mWit);
    assert.deepStrictEqual([f.pd, f.event_id], [d(17), b], '信仰组的事工跟着节目搬到 B 日期');
    assert.deepStrictEqual([w.pd, w.event_id], [d(10), ''], '见证组没关联节目的事工按计划日期搬');
  });
});
