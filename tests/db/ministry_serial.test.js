// 事工序号由系统管理：编辑不会清掉序号；每组每年照「牧区 → 聚会 → 教区」、同类别照建立先后连续编号
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, tx, asOwner, cy, rpc;
const be = (c, key) => c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: U[key], role: 'authenticated' })]);
const save = (c, o) => c.query('select public.save_ministry_plan($1) r', [Object.assign({ year: String(cy), group: '信仰组', category: '聚会' }, o)]).then((r) => r.rows[0].r);
/** 某组今年的「序号 名称」，照序号排 */
const list = (c, grp, year = cy) => asOwner(c,
  "select serial || ' ' || name s from public.ministries where year = $1 and grp = $2 and status <> '已停用' order by (substring(serial from '\\.(\\d+)$'))::int",
  [year, grp]).then((r) => r.map((x) => x.s));

test.before(async () => {
  H = await setup(); ({ db, U, tx, asOwner, cy, rpc } = H);
  await H.user('sec', 'sec@example.com', '文书丙', '文书', '文书');
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员');
  await H.user('wit', 'wit@example.com', '李四', '见证组', '职员');
  await H.user('old', 'old@example.com', '王五', '信仰组', '职员', { year: cy - 1, status: '已卸任' });
});
test.after(async () => { if (db) await db.stop(); });

test('新增：照类别顺序编号；编辑（画面不送序号）不会清掉序号', async () => {
  await tx(U.faith, async (c) => {
    const a = await save(c, { name: '聚会一' });
    await save(c, { name: '教区一', category: '教区 & 年会青团事工' });
    await save(c, { name: '牧区一', category: '牧区青团事工' });
    await save(c, { name: '聚会二' });
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 牧区一', '2.2 聚会一', '2.3 聚会二', '2.4 教区一']);
    const r = await save(c, { ministryId: a.ministryId, name: '聚会一（改过）' });
    assert.strictEqual(r.ministry['序号'], '2.2', '编辑后序号还在');
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 牧区一', '2.2 聚会一（改过）', '2.3 聚会二', '2.4 教区一']);
  });
});

test('删除后面的往前补；改类别、改组别都会重新编号', async () => {
  await tx(U.sec, async (c) => {
    const p = await save(c, { name: '牧区一', category: '牧区青团事工' });
    const q = await save(c, { name: '聚会一' });
    await save(c, { name: '聚会二' });
    await save(c, { name: '教区一', category: '教区 & 年会青团事工' });
    await c.query('select public.delete_ministry_plan($1)', [p.ministryId]);
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会一', '2.2 聚会二', '2.3 教区一']);
    await save(c, { ministryId: q.ministryId, name: '聚会一', category: '教区 & 年会青团事工' });
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会二', '2.2 教区一', '2.3 聚会一'], '换类别：排到新类别最后');
    await save(c, { ministryId: q.ministryId, name: '聚会一', group: '见证组' });
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会二', '2.2 教区一']);
    assert.deepStrictEqual(await list(c, '见证组'), ['3.1 聚会一']);
  });
});

test('序号被清空的旧资料：重新编号补回来', async () => {
  await tx(U.sec, async (c) => {
    for (const [cat, serial, name] of [['聚会', '', '甲'], ['牧区青团事工', '', '乙'], ['聚会', '6.9', '丙']]) {
      await asOwner(c, "insert into public.ministries (year, grp, category, serial, name) values ($1, '团契组', $2, $3, $4)", [cy, cat, serial, name]);
    }
    await asOwner(c, "select private.renumber_ministries($1, '团契组')", [cy]);
    assert.deepStrictEqual(await list(c, '团契组'), ['6.1 乙', '6.2 甲', '6.3 丙']);
  });
});

const reorder = (c, ids, grp = '信仰组') => c.query('select public.reorder_ministries($1, $2, $3) r', [cy, grp, ids]).then((r) => r.rows[0].r);

test('拖拉排序：照新顺序编号；编辑后顺序不变；新增排在该类别最后', async () => {
  await tx(U.faith, async (c) => {
    const a = await save(c, { name: '聚会一' });
    const b = await save(c, { name: '聚会二' });
    const d = await save(c, { name: '聚会三' });
    const e = await save(c, { name: '教区一', category: '教区 & 年会青团事工' });
    const r = await reorder(c, [d.ministryId, a.ministryId, b.ministryId, e.ministryId]);
    assert.match(r.message, /序号已更新/);
    assert.strictEqual(r.serials[d.ministryId], '2.1');
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会三', '2.2 聚会一', '2.3 聚会二', '2.4 教区一']);
    await save(c, { ministryId: a.ministryId, name: '聚会一（改过）' });
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会三', '2.2 聚会一（改过）', '2.3 聚会二', '2.4 教区一'], '编辑不会跳号');
    await save(c, { name: '聚会四' });
    assert.deepStrictEqual(await list(c, '信仰组'), ['2.1 聚会三', '2.2 聚会一（改过）', '2.3 聚会二', '2.4 聚会四', '2.5 教区一']);
    // 拖到别的类别前面也不会跨类别：类别顺序优先
    const all = (await asOwner(c, "select id from public.ministries where year = $1 and grp = '信仰组' and status <> '已停用' order by sort_order", [cy])).map((x) => x.id);
    await reorder(c, [e.ministryId].concat(all.filter((x) => x !== e.ministryId)));
    assert.strictEqual((await list(c, '信仰组'))[4], '2.5 教区一');
    // 清单不完整（别人刚新增 / 删除）→ 挡
    await H.fails(c, 'select public.reorder_ministries($1, $2, $3)', [cy, '信仰组', all.slice(1)], /请重新整理页面/);
    await H.fails(c, 'select public.reorder_ministries($1, $2, $3)', [cy, '信仰组', all.slice(1).concat([all[1]])], /请重新整理页面/);
  });
});

test('拖拉排序权限：别组、卸任、匿名被挡；文书可以排任何组', async () => {
  await tx(U.faith, async (c) => {
    const a = await save(c, { name: '聚会一' });
    await be(c, 'wit');
    await H.fails(c, 'select public.reorder_ministries($1, $2, $3)', [cy, '信仰组', [a.ministryId]], /只能|权限|不能/);
    await be(c, 'sec');
    assert.strictEqual((await reorder(c, [a.ministryId])).success, true);
  });
  await assert.rejects(rpc(U.old, 'select public.reorder_ministries($1, $2, $3)', [cy, '信仰组', []]), /只能查看/);
  await assert.rejects(rpc(null, 'select public.reorder_ministries($1, $2, $3)', [cy, '信仰组', []]), /permission denied/);
});
