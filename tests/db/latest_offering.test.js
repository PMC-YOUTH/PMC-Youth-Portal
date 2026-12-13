// 总览「上次聚会」：最新一个日期的奉献纪录；所有在任职员看得到，卸任 / 匿名看不到
const test = require('node:test');
const assert = require('node:assert');
const { setup } = require('./helpers');

let H, db, U, rpc, cy;

test.before(async () => {
  H = await setup(); ({ db, U, rpc, cy } = H);
  await H.user('fin', 'fin@example.com', '财政乙', '财政', '财政');
  await H.user('faith', 'faith@example.com', '张三', '信仰组', '职员');
  await H.user('old', 'old@example.com', '王五', '宣教组', '职员', { year: cy - 1, status: '已卸任' });
});
test.after(async () => { if (db) await db.stop(); });

test('没有奉献纪录时回传 null', async () => {
  assert.strictEqual((await rpc(U.faith, 'select public.get_latest_offering()')).offering, null);
});

test('取最新日期：同一天金额加总、人数取最大；作废的不算；一般职员看得到', async () => {
  const add = async (date, amount, attendance, voided = false) => {
    const id = (await db.client.query(
      "insert into public.offerings (offering_date, event_name, attendance, amount) values ($1, '青年团契聚会', $2, $3) returning id",
      [date, attendance, amount])).rows[0].id;
    await db.client.query(
      "insert into public.finance_txns (txn_date, type, category, amount, account, ref_id, voided_at) values ($1, '收入', '奉献', $2, '奉献在手', $3, $4)",
      [date, amount, id, voided ? new Date() : null]);
  };
  await add(`${cy}-03-01`, 100, 30);
  await add(`${cy}-03-08`, 50.5, 28);
  await add(`${cy}-03-08`, 20, null);
  await add(`${cy}-03-15`, 999, 99, true); // 已作废
  for (const who of ['faith', 'fin']) {
    const o = (await rpc(U[who], 'select public.get_latest_offering()')).offering;
    assert.deepStrictEqual([o.date, o.eventName, o.attendance, Number(o.amount)], [`${cy}-03-08`, '青年团契聚会', 28, 70.5]);
  }
});

test('卸任、匿名不能看', async () => {
  await assert.rejects(rpc(U.old, 'select public.get_latest_offering()'), /只能查看/);
  await assert.rejects(rpc(null, 'select public.get_latest_offering()'), /permission denied/);
});

test('只算当届：奉献纪录都是上一年的话回传 null（画面显示 0）', async () => {
  await db.client.query("update public.offerings set offering_date = offering_date - interval '1 year'");
  try {
    assert.strictEqual((await rpc(U.faith, 'select public.get_latest_offering()')).offering, null);
  } finally {
    await db.client.query("update public.offerings set offering_date = offering_date + interval '1 year'");
  }
});
