// 删除事工（标记为已停用）：该组自己 / 文书 / 管理员可以；别组、主席（非该组）、卸任、匿名被挡；以前年份锁住
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, rpc, tx, fails, asOwner, cy;
/** 同一交易里换成另一个用户 */
const be = (c, key) => c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U[key], role: 'authenticated' })]);
const ins = (c, grp, name, year, serial = '') => asOwner(c,
  "insert into public.ministries (year, grp, category, serial, name) values ($1, $2, '聚会', $3, $4) returning id",
  [year, grp, serial, name]).then((r) => r[0].id);
const statusOf = (c, id) => asOwner(c, 'select status from public.ministries where id = $1', [id]).then((r) => r[0].status);
const DEL = 'select public.delete_ministry_plan($1) r';

test.before(async () => {
  H = await setup(); ({ db, U, rpc, tx, fails, asOwner, cy } = H);
  await H.user('sys', 'sys@example.com', '系统管理员', null, null, { sysAdmin: true });
  await H.user('chair', 'chair@example.com', '主席甲', '行政组', '主席');
  await H.user('sec', 'sec@example.com', '文书丙', '文书', '文书');
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员');
  await H.user('wit', 'wit@example.com', '李四', '见证组', '职员');
  await H.user('old', 'old@example.com', '王五', '信仰组', '职员', { year: cy - 1, status: '已卸任' });
});
test.after(async () => { if (db) await db.stop(); });

test('该组自己可以删；别组、主席（非该组）、卸任被挡；删了之后事工页看不到；不能删两次', async () => {
  await tx(U.faith, async (c) => {
    const id = await ins(c, '信仰组', '写错的事工', cy, '2.9');
    await ins(c, '信仰组', '正常的事工', cy, '2.1');
    for (const [who, re] of [['wit', /不能查看其他组/], ['chair', /不能查看其他组/], ['old', /只能查看/]]) {
      await be(c, who); await fails(c, DEL, [id], re);
    }
    assert.strictEqual(await statusOf(c, id), '计划中');
    await be(c, 'faith');
    assert.strictEqual((await c.query(DEL, [id])).rows[0].r.success, true);
    assert.strictEqual(await statusOf(c, id), '已停用', '只标记，资料保留');
    const d = (await c.query('select public.get_ministry_system_data($1, 1) r', [cy])).rows[0].r;
    assert.deepStrictEqual(d.ministries.map((m) => m['事工名称']), ['正常的事工']);
    await fails(c, DEL, [id], /已经删除/);
    await fails(c, DEL, ['MIN-9999'], /找不到/);
  });
  await assert.rejects(rpc(null, DEL, ['MIN-0001']), /permission denied/);
});

test('文书、管理员可以删任何组的；新事工序号不算已删除的', async () => {
  await tx(U.sec, async (c) => {
    const a = await ins(c, '见证组', '见证组写错', cy, '3.1');
    const b = await ins(c, '宣教组', '宣教组写错', cy, '4.1');
    await c.query(DEL, [a]);
    await be(c, 'sys'); await c.query(DEL, [b]);
    assert.deepStrictEqual([await statusOf(c, a), await statusOf(c, b)], ['已停用', '已停用']);
    await be(c, 'wit');
    const r = (await c.query('select public.save_ministry_plan($1) r', [{ year: String(cy), group: '见证组', category: '聚会', name: '重新建立' }])).rows[0].r;
    assert.strictEqual((await asOwner(c, 'select serial from public.ministries where id = $1', [r.ministryId]))[0].serial, '3.1');
  });
});

test('以前年份：前年的锁住，只有管理员能删', async () => {
  await tx(U.faith, async (c) => {
    const older = await ins(c, '信仰组', '前年的事工', cy - 2);
    await fails(c, DEL, [older], /已锁定为只读/);
    await be(c, 'sys'); await c.query(DEL, [older]);
    assert.strictEqual(await statusOf(c, older), '已停用');
  });
});
