// 换届宽限期：交接到新一届后，上一届的事工资料在新一年 1 月 31 日前还可以由该组修改；之后锁定（管理员例外）
// 情境照正式版：职员只有「下一届」任期 → 交接前只能看 → 管理员交接 → 新一届开始做事，同时补完上一届的年度总结
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, rpc, tx, fails, asOwner, cy;
const iso = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

test.before(async () => {
  H = await setup(); ({ db, U, rpc, tx, fails, asOwner, cy } = H);
  await H.user('sys', 'sys@example.com', '系统管理员', null, null, { sysAdmin: true });
  // 只有下一届任期的职员（跟正式版现在一样）
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员', { year: cy + 1 });
  await H.user('wit', 'wit@example.com', '李四', '见证组', '职员', { year: cy + 1 });
  // 这一届在任、下一届没有任期的人：交接后变成只能看
  await H.user('old', 'old@example.com', '王五', '信仰组', '职员');
  const ins = (grp, name, year) => db.client.query(
    "insert into public.ministries (year, grp, category, name) values ($1, $2, '聚会', $3) returning id", [year, grp, name]).then((r) => r.rows[0].id);
  U.mThis = await ins('信仰组', '今年信仰组的事工', cy);
  U.mWitThis = await ins('见证组', '今年见证组的事工', cy);
  U.mLast = await ins('信仰组', '去年信仰组的事工', cy - 1);
});
test.after(async () => { if (db) await db.stop(); });

const upd = (id, year, extra = {}) => Object.assign({ ministryId: id, year: String(year), meetingNo: '4', status: '已完成', result: '年度总结' }, extra);

test('宽限期规则：上一届改到新一年 1 月 31 日；2 月 1 日起锁；更早的年份一直锁；今年和以后都能改', async () => {
  const ed = async (y, today) => (await db.client.query('select private.year_editable($1, $2::date) v', [y, today])).rows[0].v;
  assert.strictEqual(await ed(cy - 1, iso(cy, 1, 1)), true);
  assert.strictEqual(await ed(cy - 1, iso(cy, 1, 31)), true);
  assert.strictEqual(await ed(cy - 1, iso(cy, 2, 1)), false);
  assert.strictEqual(await ed(cy - 1, iso(cy, 12, 31)), false);
  assert.strictEqual(await ed(cy - 2, iso(cy, 1, 1)), false);
  assert.strictEqual(await ed(cy, iso(cy, 6, 1)), true);
  assert.strictEqual(await ed(cy + 1, iso(cy, 6, 1)), true);
});

test('交接前：只有下一届任期的职员只能查看', async () => {
  await assert.rejects(rpc(U.faith, 'select public.save_ministry_update($1)', [upd(U.mThis, cy)]), /没有当届任期|只能查看/);
});

test('交接后：新一届可以做新一年的事、补上一届自己组的年度总结；别组、两届前不行；旧一届没连任的人只能看', async () => {
  await tx(U.sys, async (c) => {
    const r = (await c.query('select public.handover_to_year($1) r', [cy + 1])).rows[0].r;
    assert.strictEqual(r.success, true);
    // 现在当届 = cy + 1，今天一定在 (cy + 1) 年 2 月 1 日之前 → 上一届（cy）还在宽限期

    await asOwner(c, "select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U.faith, role: 'authenticated' })]);
    // 新一年的计划
    const p = (await c.query('select public.save_ministry_plan($1) r', [{ year: String(cy + 1), group: '信仰组', category: '聚会', name: '新一年的事工' }])).rows[0].r;
    assert.strictEqual(p.success, true);
    // 上一届自己组：补年度总结（第四次会议）、交组报告
    const u = (await c.query('select public.save_ministry_update($1) r', [upd(U.mThis, cy)])).rows[0].r;
    assert.strictEqual(u.success, true);
    const s = (await c.query('select public.submit_ministry_group_report($1, 4, $2, $3) r', [cy, '信仰组', ''])).rows[0].r;
    assert.strictEqual(s.success, true);
    // 别组、两届前：不行
    await fails(c, 'select public.save_ministry_update($1)', [upd(U.mWitThis, cy)], /不能查看其他组/);
    await fails(c, 'select public.save_ministry_update($1)', [upd(U.mLast, cy - 1)], /已锁定为只读/);

    // 旧一届没连任的人：只能看
    await asOwner(c, "select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U.old, role: 'authenticated' })]);
    await fails(c, 'select public.save_ministry_update($1)', [upd(U.mThis, cy)], /只能查看|没有当届任期/);

    // 管理员：两届前也可以改
    await asOwner(c, "select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U.sys, role: 'authenticated' })]);
    assert.strictEqual((await c.query('select public.save_ministry_update($1) r', [upd(U.mLast, cy - 1)])).rows[0].r.success, true);
  });
});
