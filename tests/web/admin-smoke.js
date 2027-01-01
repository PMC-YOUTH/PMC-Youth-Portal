// 后台页面冒烟测试（不连真的 Supabase）：用 Playwright 开 web/admin.html，
// 把 Supabase 的 Auth / RPC 回应换成假资料，检查登入 → 进入后台 → 账号管理能正常显示、没有 JS 错误。
// 用法：node tests/web/admin-smoke.js（supabase-js、jszip 用 web/vendor/ 里的档）
// （需要可用的 Playwright + Chromium；不在 npm test 里跑）
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..', '..', 'web');
const SUPA = 'https://ivvsxzojghvyuvjobrtp.supabase.co';
const SITE = 'http://pmc.test/';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const userId = '00000000-0000-0000-0000-0000000000aa';
const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: userId, role: 'authenticated', exp: now + 3600, email: 'pmc.test@example.com' })}.sig`;
const authUser = { id: userId, aud: 'authenticated', role: 'authenticated', email: 'pmc.test@example.com', app_metadata: {}, user_metadata: {} };
const session = {
  success: true,
  user: { userId, name: '测试管理员', email: 'pmc.test@example.com', loginId: 'pmc.test@example.com', termYear: 2026, isSysAdmin: true,
    terms: [], role: '管理员', group: '', realGroup: '', readOnly: false, viewYear: 2026, viewAs: false },
  perms: { admin: true, exec: true, finance: true, memberPrivate: true, staff: true }
};
const accounts = {
  success: true, currentYear: 2026, fullAdmin: true,
  roles: ['管理员', '主席', '副主席', '财政', '查账', '文书', '职员'],
  groups: ['行政组', '信仰组', '见证组', '宣教组', '公民组', '团契组', '财政', '文书', '查账'],
  accounts: [{ userId, name: '测试管理员', email: 'pmc.test@example.com', phone: '', status: 'ACTIVE', sysAdmin: true, hasPassword: true, createdAt: '', lastLogin: '' },
             { userId: 'u2', name: '张三', email: 'zhang@example.com', phone: '', status: 'PENDING', sysAdmin: false, hasPassword: true, createdAt: '', lastLogin: '' }],
  terms: [{ termId: 't1', year: 2026, userId: 'u2', name: '张三', group: '信仰组', role: '职员', status: '待批准', start: '', end: '', note: '', createdAt: '' }]
};

const today = new Date().toISOString().slice(0, 10);
const evt = { '节目编号': 'EVT-0001', '日期': today + 'T00:00:00', '节目名称': '测试聚会', '主题': '', '地点': '播恩堂', '状态': 'ACTIVE',
  '公开显示': '是', '负责组': '信仰组', '领会': '张三', '经节手册': '', '领唱/助唱': '', '司琴/吉他手': '', '电脑控制员': '', '招待员': '' };
// 节目名称故意放会执行代码的 HTML：画面上只能显示文字，不能执行（XSS 回归测试）
const evil = Object.assign({}, evt, { '节目编号': 'EVT-0002', '节目名称': '<img src=x onerror="window.__xss=1">' });
// 以前年份的节目：总览「节目总数」只算当届（termYear 2026），不能算进去
const oldEvt = Object.assign({}, evt, { '节目编号': 'EVT-0003', '日期': '2020-01-04T00:00:00', '节目名称': '以前的聚会' });
const adminEvents = { success: true, events: [evt, evil, oldEvt], roster: [], swaps: [], perms: session.perms };
const latestOffering = { success: true, offering: { date: '2026-12-05', eventName: '青年团契聚会', attendance: 35, amount: 120 } };
const publicData = { success: true, weekEvents: [], monthEvents: [], reports: [], logoUrl: '', bannerUrl: '', heroTitle: '', heroSubtitle: '',
  weeks: [{ label: '本周', offset: 0, start: today, end: today, events: [Object.assign({}, evt, { '日期': today + ' 00:00:00', extraRoster: [{ role: '音响', name: '李四' }] })] }] };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  const rpcCalls = [];
  let uploadFails = false;
  const docUploads = [];
  const override = {};   // 个别测试要的假回应：函数名 → (送出的资料) => 回应（{ error } = 资料库拒绝）
  const sent = [];       // override 收到的资料
  const externals = [];   // 网页不应该再向外部（CDN）载入任何东西
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (!url.startsWith(SITE) && !url.startsWith(SUPA)) { externals.push(url.split('?')[0]); return route.abort(); }
    if (url.startsWith(SUPA + '/auth/v1/token')) {
      return route.fulfill({ json: { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: now + 3600, refresh_token: 'r', user: authUser } });
    }
    if (url.startsWith(SUPA + '/auth/v1/user')) return route.fulfill({ json: authUser });
    if (url.startsWith(SUPA + '/auth/v1/logout')) rpcCalls.push('auth-logout');
    if (url.startsWith(SUPA + '/auth/v1/logout')) return route.fulfill({ status: 204, body: '' });
    if (url.startsWith(SUPA + '/storage/v1/object/sign/')) {
      const bucket = url.split('/object/sign/')[1].split('/')[0];
      rpcCalls.push('sign-' + bucket);
      const paths = (JSON.parse(route.request().postData() || '{}').paths) || [];
      return route.fulfill({ json: paths.map((p) => ({ path: p, signedURL: `/object/sign/${bucket}/${p}?token=t`, error: null })) });
    }
    if (url.startsWith(SUPA + '/storage/v1/object/receipts/')) {
      rpcCalls.push('upload-receipt');
      return uploadFails ? route.fulfill({ status: 413, json: { statusCode: '413', error: 'Payload too large', message: 'The object exceeded the maximum allowed size' } })
        : route.fulfill({ json: { Key: 'receipts/x', Id: 'x' } });
    }
    if (url.startsWith(SUPA + '/storage/v1/object/meeting-docs/')) {
      const body = route.request().postDataBuffer() || Buffer.alloc(0);
      docUploads.push({ path: url.split('/meeting-docs/')[1], pdf: body.includes('%PDF-'), zip: body.includes('PK\x03\x04'), size: body.length });
      return route.fulfill({ json: { Key: 'meeting-docs/x', Id: 'x' } });
    }
    if (url.startsWith(SUPA + '/rest/v1/rpc/')) {
      const fn = url.split('/rpc/')[1].split('?')[0];
      rpcCalls.push(fn);
      const body = JSON.parse(route.request().postData() || '{}');
      if (override[fn]) { sent.push({ fn, body }); const o = override[fn](body); return route.fulfill(o.error ? { status: 400, json: { message: o.error, code: 'P0001' } } : { json: o }); }
      if (fn === 'get_my_session') return route.fulfill({ json: session });
      if (fn === 'list_accounts') return route.fulfill({ json: accounts });
      if (fn === 'get_admin_events') return route.fulfill({ json: adminEvents });
      if (fn === 'get_latest_offering') return route.fulfill({ json: latestOffering });
      if (fn === 'get_finance_report_for_meeting') return route.fulfill({ json: { success: true, sigs: {}, report: { year: 2026, month: 12, title: 't',
        income: [{ label: '奉献', budget: 5000, actual: 1 }], expense: [{ label: '信仰组', budget: 800, actual: 2 }], balances: { '奉献在手': 1, '现金在手': 2, '银行存款': 3 },
        incomeBudget: 5000, incomeTotal: 1, expenseBudget: 800, expenseTotal: 2, others: [], treasurer: '财政乙', auditor: '查账丙' } } });
      if (fn === 'reorder_ministries') {
        const ids = JSON.parse(route.request().postData() || '{}').p_ids || [];
        return route.fulfill({ json: { success: true, message: '顺序已保存，序号已更新。', serials: Object.fromEntries(ids.map((id, i) => [id, '2.' + (i + 1)])) } });
      }
      if (fn === 'sign_finance_report') return route.fulfill({ json: { success: true, sigs: {}, meta: { treasurer: { by: '财政乙', at: '2027-01-05 10:00' } }, message: '签名已保存，已通知查账来签名。' } });
      if (fn === 'list_feedback') return route.fulfill({ json: { success: true, feedback: [] } });
      if (fn === 'list_members') return route.fulfill({ json: { success: true, ageLimit: 0, members: [
        { '契友编号': 'CY-0001', '姓名': '测试契友', '称呼': '测试契友', '状态': 'ACTIVE', '入会状态': '未入会', '小组': '', '生日': '', '年龄': '' }] } });
      if (fn === 'list_claims') return route.fulfill({ json: { success: true, claims: [
        { '报销编号': 'CLM-0001', '申请人姓名': '测试管理员', '申请人邮箱': 'pmc.test@example.com', '报销日期': today + 'T00:00:00', '报销说明': '测试报销',
          '组别': '信仰组', '金额': 12.5, '状态': 'PENDING', '收据路径': '2026/r.jpg', '收据链接': '' }] } });
      if (fn === 'get_ministry_report_source') return route.fulfill({ json: { success: true, year: 2026, meetingNo: 2, meetingType: '第一次进度会议',
        groups: ['行政组', '信仰组', '见证组', '宣教组', '公民组', '团契组'], categories: ['聚会'], groupStaff: {},
        ministries: [{ '事工编号': 'MIN-0001', '组别': '信仰组', '类别': '聚会', '序号': '2.1', '事工名称': '祷告会' }], updates: [], stats: [] } });
      if (fn === 'get_meeting_cover') return route.fulfill({ json: { success: true, saved: false, cover: null, meeting: {}, staffRoles: { '主席': '甲' },
        staff: ['甲'], groupStaff: {}, groups: ['行政组', '信仰组', '见证组', '宣教组', '公民组', '团契组'], canEdit: true } });
      if (fn === 'list_meeting_docs') return route.fulfill({ json: { success: true, meetings: [
        { '记录编号': 'MTG-0001', '会议日期': today + 'T00:00:00', '会议名称': '测试会议', '档案类型': '会议记录', '档案路径': '2026/a.pdf', '档案链接': '' }] } });
      if (fn === 'get_public_portal_data') return route.fulfill({ json: publicData });
      if (fn === 'get_site_settings') return route.fulfill({ json: { success: true, canEdit: true, settings: { banner: '', heroTitle: '', heroSubtitle: '', instagram: '', logo: '' }, reports: [] } });
      if (fn === 'export_table_list') return route.fulfill({ json: { success: true, tables: ['members', 'finance_txns'] } });
      if (fn === 'export_table') {
        const tb = JSON.parse(route.request().postData() || '{}').p_table;
        const rows = tb === 'members'
          ? [{ id: 'CY-0001', name: '张三', remark: '=HYPERLINK("http://evil")', note: '他说"你好"', tags: { a: 1 } }, { id: 'CY-0002', name: '李四', phone: null }]
          : [{ id: 'FIN-0001', amount: 12.5, type: '收入' }];
        return route.fulfill({ json: { success: true, table: tb, rows } });
      }
      if (fn === 'get_portal_branding') return route.fulfill({ json: { success: true, logoUrl: '', bannerUrl: '', termYear: 2026 } });
      return route.fulfill({ json: { success: true, message: 'ok' } });
    }
    if (url.startsWith(SITE)) {
      let rel = url.slice(SITE.length).split('?')[0] || 'index.html';
      if (rel === 'config.js') rel = 'config.dev.js';
      const f = path.join(ROOT, rel);
      if (fs.existsSync(f)) return route.fulfill({ path: f });
      return route.fulfill({ status: 404, body: 'not found' });
    }
    return route.abort();
  });

  const fail = (m) => { console.error('FAIL ' + m); process.exitCode = 1; };

  await page.goto(SITE + 'admin.html');
  // 模拟旧版留下来的资料：重新打开时要清掉
  await page.evaluate(() => { localStorage.setItem('pmcy_admin_cache_x', '{"members":[1]}'); localStorage.setItem('pmcyouth-auth-ivvsxzojghvyuvjobrtp', '{}'); });
  await page.reload();
  await page.waitForSelector('#loginId');
  await page.fill('#loginId', 'pmc.test@example.com');
  await page.fill('#loginPin', 'password123');
  await page.evaluate(() => login());
  await page.waitForSelector('#appPage', { state: 'visible', timeout: 10000 }).catch(() => fail('登入后没有进入后台'));
  if (!rpcCalls.includes('get_my_session')) fail('没有呼叫 get_my_session');
  console.log('登入后的使用者：', await page.evaluate(() => currentUser && currentUser.name + ' / ' + currentUser.role));
  // 测试版和正式版同网址：登入资料要按专案分开存，不能用共用的位置
  // 而且只放在这个分页（sessionStorage），关掉分页就没有；以前留在 localStorage 的要清掉
  const authKeys = (where) => page.evaluate((w) => Object.keys(window[w]).filter((k) => /^(pmcyouth-auth|pmcy_admin_cache_)/.test(k)).sort(), where);
  const keys = (await authKeys('sessionStorage')).filter((k) => k.indexOf('pmcyouth-auth') === 0);
  if (keys.join() !== 'pmcyouth-auth-ivvsxzojghvyuvjobrtp') fail('登入资料的储存位置不对：' + keys.join());
  const left = await authKeys('localStorage');
  if (left.length) fail('契友资料或登入凭证还留在 localStorage：' + left.join());

  // 账号管理
  await page.evaluate(() => loadAccounts());
  await page.waitForTimeout(800);
  if (!rpcCalls.includes('list_accounts')) fail('没有呼叫 list_accounts');
  const hasPending = await page.evaluate(() => (document.getElementById('termTop') || document.body).closest('body').textContent.includes('张三') && !!accountsData);
  if (!hasPending) fail('账号管理没有显示待批准的申请');

  // 还没搬的功能：要走 failure handler，不能让页面坏掉
  const msg = await page.evaluate(() => new Promise((res) => {
    google.script.run.withSuccessHandler(() => res('ok?')).withFailureHandler((e) => res(e.message)).someFunctionNotPorted('x');
  }));
  if (!/搬移中/.test(msg)) fail('未搬功能的讯息不对：' + msg);

  // 节目资料（登入后会自动载入）
  await page.waitForTimeout(500);
  if (!rpcCalls.includes('get_admin_events')) fail('登入后没有载入节目');
  const hasEvent = await page.evaluate(() => document.body.textContent.includes('测试聚会'));
  // 总览：节目总数只算当届；上次聚会人数 / 奉献来自 get_latest_offering
  const dash = await page.evaluate(() => ['statEvents', 'statLastAttendance', 'statLastOffering', 'statLastOfferingDate'].map((id) => document.getElementById(id).innerText));
  const wantEvents = today.startsWith('2026') ? '2' : '0';
  if (dash[0] !== wantEvents) fail('节目总数应该只算 2026 届：' + dash[0]);
  // 财政：月份选单最后有「预算案」；预算案画面只有事项和预算，没有账户结余
  const bud = await page.evaluate(() => {
    const r = { year: 2027, month: 12, title: 'x', income: [{ label: '2026年余额', budget: '', actual: 5, opening: true }, { label: '奉献', budget: 5000, actual: 1 }],
      expense: [{ label: '信仰组', budget: 800, actual: 2 }], balances: { '奉献在手': 1, '现金在手': 2, '银行存款': 3 },
      incomeBudget: 5000, incomeTotal: 6, expenseBudget: 800, expenseTotal: 2, others: [], treasurer: '财政乙', auditor: '查账丙' };
    const d = document.createElement('div'); d.innerHTML = finBudgetHtml(r);
    return { opt: finMonthOptions().includes('<option value="0">预算案</option>'), text: d.textContent };
  });
  if (!bud.opt || !/2027年播恩堂青年团契预算案/.test(bud.text) || /奉献在手|现金在手|银行存款|实际|2026年余额/.test(bud.text) || !/5,000\.00/.test(bud.text))
    fail('预算案画面不对：' + JSON.stringify(bud));
  // 会议名称：第一次会议（年度策划）、第二次会议……
  const labels = await page.evaluate(() => [meetingLabel(1, '年度策划'), meetingLabel(2, ''), meetingLabel('4', null)]);
  if (labels.join('|') !== '第一次会议（年度策划）|第二次会议|第四次会议') fail('会议名称不对：' + labels.join('|'));
  // 删除事工：第一次会议的事工卡有「删除」，确认后呼叫 delete_ministry_plan，画面上移除
  const delRes = await page.evaluate(async () => {
    Object.assign(ministryData, { year: 2026, meetingNo: 1, ministries: [{ '事工编号': 'MIN-0001', '组别': '信仰组', '类别': '聚会', '事工名称': '写错的事工' }], updates: [], stats: [], events: [] });
    const html = renderMinistryCard(ministryData.ministries[0], null, 1);
    const keep = window.confirm; window.confirm = () => true;
    deleteMinistryPlanClient('MIN-0001');
    await new Promise((r) => setTimeout(r, 400));
    window.confirm = keep;
    return { btn: html.includes("deleteMinistryPlanClient('MIN-0001')"), left: ministryData.ministries.length };
  });
  if (!delRes.btn || delRes.left !== 0 || !rpcCalls.includes('delete_ministry_plan')) fail('删除事工不对：' + JSON.stringify(delRes));
  // 拖拉排序：把第三个事工拖到最前面 → 呼叫 reorder_ministries，序号照新顺序
  await page.evaluate(() => showSection('ministry'));
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const mk = (id, n, s) => ({ '事工编号': id, '组别': '信仰组', '类别': '聚会', '序号': s, '事工名称': n });
    Object.assign(ministryData, { year: 2026, meetingNo: 1, ministries: [mk('MIN-A', '甲', '2.1'), mk('MIN-B', '乙', '2.2'), mk('MIN-C', '丙', '2.3')], updates: [], stats: [], events: [] });
    renderMinistryLists(ministryData.ministries, {}, 1);
  });
  const vp = page.viewportSize();
  await page.setViewportSize({ width: vp.width, height: 2400 });   // 三张卡都在画面里
  await page.evaluate(() => document.getElementById('ministryList').scrollIntoView());
  const hs = await page.$$('#ministryList .mi-drag');
  const first = await page.$('#ministryList .ministry-card');
  if (hs.length !== 3) fail('事工卡没有拖拉把手：' + hs.length);
  else {
    const hb = await hs[2].boundingBox(), fb = await first.boundingBox();
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + hb.width / 2, fb.y + 5, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(500);
    const order = await page.evaluate(() => [...document.querySelectorAll('#ministryList .ministry-name')].map((x) => x.textContent.replace('⠿', '').trim()));
    // 手机：用触控把第三张拖到最上面
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const h3 = await (await page.$$('#ministryList .mi-drag'))[2].boundingBox(), f3 = await (await page.$('#ministryList .ministry-card')).boundingBox();
    const tp = (y) => [{ x: h3.x + h3.width / 2, y }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: tp(h3.y + h3.height / 2) });
    for (let k = 1; k <= 8; k++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: tp(h3.y + h3.height / 2 - (h3.y + h3.height / 2 - f3.y - 5) * k / 8) });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await page.waitForTimeout(500);
    const order2 = await page.evaluate(() => [...document.querySelectorAll('#ministryList .ministry-name')].map((x) => x.textContent.replace('⠿', '').trim()));
    if (order2.join('|') !== '2.1　乙|2.2　丙|2.3　甲') fail('触控拖拉排序不对：' + order2.join('|'));
    await page.setViewportSize(vp);
    if (!rpcCalls.includes('reorder_ministries') || order.join('|') !== '2.1　丙|2.2　甲|2.3　乙') fail('拖拉排序不对：' + order.join('|'));
  }
  // 文书看全部组：照序号排（组别 → 类别 → 序号），不是全部组混在同一个类别里
  const allOrder = await page.evaluate(() => {
    const mk = (id, g, c, sr) => ({ '事工编号': id, '组别': g, '类别': c, '序号': sr, '事工名称': id });
    renderMinistryLists([mk('E', '信仰组', '牧区青团事工', '2.1'), mk('D', '行政组', '教区 & 年会青团事工', '1.3'), mk('B', '行政组', '聚会', '1.2'), mk('A', '行政组', '牧区青团事工', '1.1'), mk('F', '信仰组', '聚会', '2.10'), mk('G', '信仰组', '聚会', '2.9')], {}, 1);
    return { names: [...document.querySelectorAll('#ministryList .ministry-name')].map((x) => x.textContent.replace('⠿', '').trim().split('　')[0]).join(','),
      groups: [...document.querySelectorAll('#ministryList .ministry-group-title')].map((x) => x.textContent).join(',') };
  });
  // 点组别卡片：跳到那一组（标题闪一下）
  const go = await page.evaluate(async () => {
    Object.assign(ministryData, { year: 2026, meetingNo: 1, groups: ['行政组', '信仰组'], ministries: [{ '事工编号': 'X1', '组别': '信仰组', '类别': '聚会', '序号': '2.1', '事工名称': 'x' }], updates: [], submissions: [], meetings: [] });
    try { renderMinistry(); } catch (e) { return { err: e.message }; }
    const card = [...document.querySelectorAll('#ministrySummary .ministry-summary-card.go')];
    const keep = [...document.getElementById('ministryList').children].length;
    miGoGroup('信仰组');
    return { cards: card.length, flash: !!document.querySelector('#ministryList .flash[data-group="信仰组"]'), keep };
  });
  if (!go.flash || go.cards !== 1) fail('点组别跳到那一组不对：' + JSON.stringify(go));
  if (allOrder.names !== '1.1,1.2,1.3,2.1,2.9,2.10' || allOrder.groups !== '行政组,信仰组') fail('事工清单没有照序号排：' + JSON.stringify(allOrder));
  // 粗体按钮：选取文字 → 前后加 **；再按一次拿掉
  const bold = await page.evaluate(() => {
    const t = document.getElementById('ministryResult'); t.value = '出席 12 人'; t.setSelectionRange(3, 5); mdBold('ministryResult'); const a = t.value;
    mdBold('ministryResult'); const b = t.value;
    return { bar: !!(t.previousElementSibling && t.previousElementSibling.classList.contains('md-bar')), a, b };
  });
  if (!bold.bar || bold.a !== '出席 **12** 人' || bold.b !== '出席 12 人') fail('粗体按钮不对：' + JSON.stringify(bold));

  // 当届还没有奉献纪录：显示 0
  const zero = await page.evaluate(() => { const keep = lastOffering; lastOffering = { success: true, termYear: 2027, offering: null }; renderLastOffering();
    const r = ['statLastAttendance', 'statLastOffering', 'statLastOfferingDate'].map((id) => document.getElementById(id).innerText); lastOffering = keep; renderLastOffering(); return r; });
  if (zero[0] !== '0' || zero[1].replace(/\s+/g, '') !== 'RM0.00' || !/2027 届\s*还没有奉献纪录/.test(zero[2])) fail('当届没有奉献时应该显示 0：' + zero.join(' | '));
  if (dash[1] !== '35' || dash[2].replace(/\s+/g, '') !== 'RM120.00' || !/05\/12\/2026/.test(dash[3])) fail('总览上次聚会 / 奉献不对：' + dash.join(' | '));
  if (!hasEvent) fail('节目列表没有显示测试节目');
  const extra = await page.evaluate(() => ({ m: document.body.textContent.includes('测试契友'), link: JSON.stringify(adminData && adminData.meetings || []) }));
  if (!extra.m) fail('契友名单没有显示');
  if (!/token=t/.test(extra.link)) fail('会议记录没有换成签名链接：' + extra.link);
  const rc = await page.evaluate(() => (adminData.claims[0] || {})['收据链接'] || '');
  if (!/receipts\/2026\/r\.jpg\?token=t/.test(rc)) fail('收据没有换成签名链接：' + rc);

  // XSS：打开 Claim 表单和奉献表单（都会列出节目名称），恶意节目名称不能被执行；危险链接要被挡掉
  await page.evaluate(() => { try { openClaimModal(); } catch (e) {} try { openOfferingModal(); } catch (e) {} });
  await page.waitForTimeout(500);
  const xss = await page.evaluate(() => ({ ran: !!window.__xss, opts: [...document.querySelectorAll('option')].some((o) => o.textContent.includes('<img src=x')),
    url: typeof safeUrl === 'function' ? [safeUrl('javascript:alert(1)'), safeUrl(' JavaScript:alert(1)'), safeUrl('https://example.com/a'), safeUrl('2026/a.pdf')] : ['没有 safeUrl'] }));
  if (xss.ran) fail('节目名称里的代码被执行了（XSS）');
  if (!xss.opts) fail('表单的节目选单没有把名称当文字显示');
  if (JSON.stringify(xss.url) !== JSON.stringify(['#', '#', 'https://example.com/a', '2026/a.pdf'])) fail('safeUrl 不对：' + JSON.stringify(xss.url));
  await page.evaluate(() => document.querySelectorAll('.modal-overlay.show').forEach((o) => o.classList.remove('show')));

  // 导出资料（CSV）：管理员看得到；下载的 ZIP 里每张表一个 CSV，内容正确、挡掉 Excel 公式
  await page.evaluate(() => showSection('settings')); await page.waitForTimeout(500);
  if (await page.evaluate(() => document.getElementById('setExportPanel').style.display === 'none')) fail('管理员看不到「导出资料」');
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.evaluate(() => exportAllCsv())]);
  if (!/^pmc-youth-backup-\d{8}-\d{4}\.zip$/.test(dl.suggestedFilename())) fail('下载档名不对：' + dl.suggestedFilename());
  const zipped = await require('jszip').loadAsync(fs.readFileSync(await dl.path()));
  const names = Object.keys(zipped.files).sort();
  if (JSON.stringify(names) !== JSON.stringify(['01-契友-members.csv', '02-财政交易-finance_txns.csv', '说明.txt'])) fail('ZIP 内容不对：' + names.join());
  const csv = await zipped.file('01-契友-members.csv').async('string');
  const want = '﻿"id","name","remark","note","tags","phone"\r\n' +
    '"CY-0001","张三","\'=HYPERLINK(""http://evil"")","他说""你好""","{""a"":1}",\r\n' +
    '"CY-0002","李四",,,,\r\n';
  if (csv !== want) fail('契友 CSV 内容不对：' + JSON.stringify(csv));
  if (!/契友（members）：2 笔/.test(await zipped.file('说明.txt').async('string'))) fail('说明.txt 没有笔数');

  // 在浏览器产生会议议案（Word）
  const gen = await page.evaluate(() => new Promise((res) => {
    google.script.run.withSuccessHandler((r) => res(r)).withFailureHandler((e) => res({ success: false, message: e.message }))
      .generateMinistryMeetingReport('x', 2026, 2, { version: 'motion' });
  }));
  if (!gen.success || !gen.docx || gen.docx.length < 1000) fail('浏览器产生议案失败：' + JSON.stringify(gen).slice(0, 200));
  else console.log('议案 Word：', gen.title, Math.round(gen.docx.length * 3 / 4 / 1024) + 'KB');

  // 会议报告附预算案：第一次会议预设选「预算案」，「一月至」要藏起来；产生 Word 不出错
  const rpb = await page.evaluate(() => new Promise((res) => {
    rpSetupOptions(2026, 1);
    const ui = { v: document.getElementById('rpFinMonth').value, pre: document.getElementById('rpFinMonthPre').style.display };
    google.script.run.withSuccessHandler((r) => res(Object.assign(ui, { ok: r.success, len: (r.docx || '').length })))
      .withFailureHandler((e) => res(Object.assign(ui, { ok: false, err: e.message })))
      .generateMinistryMeetingReport('x', 2026, 1, { version: 'report', financeMonth: 'budget' });
  }));
  if (rpb.v !== '0' || rpb.pre !== 'none' || !rpb.ok || rpb.len < 1000) fail('会议报告附预算案不对：' + JSON.stringify(rpb));

  // 财政报告签名：各签各的（查账那一格锁住）、保存签名接到 sign_finance_report
  const sg = await page.evaluate(() => new Promise((res) => {
    finSigShow({ success: true, sigs: {}, meta: {}, canSign: { treasurer: true, auditor: false } });
    const before = { aLocked: document.getElementById('sigA').classList.contains('locked'), tLocked: document.getElementById('sigT').classList.contains('locked'),
      aBtns: document.getElementById('sigABtns').style.display, aInfo: document.getElementById('sigAInfo').textContent };
    google.script.run.withSuccessHandler((r) => { finSigShow(Object.assign({}, r, { canSign: finSigCan })); res(Object.assign(before, { msg: r.message, tInfo: document.getElementById('sigTInfo').textContent })); })
      .signFinanceReport('x', 2027, 3, 'treasurer', 'data:image/png;base64,AAAA');
  }));
  if (!sg.aLocked || sg.tLocked || sg.aBtns !== 'none' || !/只有查账/.test(sg.aInfo) || !/已通知查账/.test(sg.msg) || !/已签名：财政乙/.test(sg.tInfo))
    fail('财政报告签名画面不对：' + JSON.stringify(sg));

  // 财政报告「打印 / 存成 PDF」：印画面预览 + 签名，不含红色提示
  const pr = await page.evaluate(() => {
    const r = { year: 2027, income: [{ label: '奉献', budget: 5000, actual: 0 }], expense: [{ label: '信仰组', budget: 410, actual: 0 }], incomeBudget: 5000, expenseBudget: 410, treasurer: '张三', auditor: '李四' };
    document.getElementById('frPreview').innerHTML = finBudgetHtml(r) + '<div class="rp-warn">x</div>';
    sigSetup('sigT'); sigSetup('sigA'); const c = document.getElementById('sigT'); c.getContext('2d').fillRect(10, 10, 50, 20); c._empty = false;
    let html = '', printed = false; const keep = window.open;
    window.open = () => ({ document: { write: (h) => { html += h; }, close() {} }, focus() {}, print() { printed = true; } });
    printFinReport(); window.open = keep;
    return { html, imgs: (html.match(/<img src="data:image\/png/g) || []).length };
  });
  if (!/2027年播恩堂青年团契预算案/.test(pr.html) || !/财政：张三/.test(pr.html) || !/查账：李四/.test(pr.html) || pr.imgs !== 1 || /rp-warn|fin-names/.test(pr.html) || !/size:A4/.test(pr.html) || (pr.html.match(/class="line"/g) || []).length !== 2)
    fail('财政报告打印不对：' + pr.html.slice(0, 300));

  // 打印视窗：上方有「返回后台」，按了会关掉分页（手机开新分页后没有返回键）
  const [pop] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => printFinReport())]);
  await pop.waitForSelector('.pbar .pb-back');
  const hidden = await pop.evaluate(() => [...document.styleSheets].some((ss) => [...ss.cssRules].some((r) => r.media && r.media.mediaText === 'print' && /pbar/.test(r.cssText))));
  await pop.click('.pbar .pb-back').catch((e) => { if (!pop.isClosed()) throw e; });   // 分页可能在点击动作结束前就关了，这正是要的结果
  await page.waitForTimeout(500);
  if (!pop.isClosed() || !hidden) fail('打印视窗的「返回后台」不对：closed=' + pop.isClosed() + ' printHidden=' + hidden);

  // 手机（iPhone 加入主屏幕不能打印）：财政报告直接产生 PDF 档，出现「分享 / 下载」视窗
  const pdfOf = async (fn) => {
    await page.evaluate((f) => { window.__keepUse = PMC_PDF.usePdfFile; PMC_PDF.usePdfFile = () => true; window[f](); }, fn);
    await page.waitForSelector('#pmcPdfReady [data-act="dl"]', { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const a = document.querySelector('#pmcPdfReady [data-act="dl"]'); const b = new Uint8Array(await (await fetch(a.href)).arrayBuffer());
      const head = String.fromCharCode(...b.slice(0, 5)), pages = (new TextDecoder('latin1').decode(b).match(/\/Type \/Page\b/g) || []).length;
      document.querySelector('#pmcPdfReady [data-act="close"]').click(); PMC_PDF.usePdfFile = window.__keepUse;
      return { head, size: b.length, pages, name: a.download, b64: process_b64(b) };
      function process_b64(u) { let s = ''; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); }
    });
    if (process.env.PDF_OUT) require('fs').writeFileSync(process.env.PDF_OUT + '/' + fn + '.pdf', Buffer.from(r.b64, 'base64'));
    return r;
  };
  const fp = await pdfOf('printFinReport');
  if (fp.head !== '%PDF-' || fp.pages !== 1 || fp.size < 5000 || !/预算案\.pdf$/.test(fp.name)) fail('手机财政报告 PDF 不对：' + JSON.stringify({ ...fp, b64: undefined }));

  // 轮值表导出 Word（用目前表格内容，在浏览器生成）
  const rsw = await page.evaluate(async () => {
    rosterDraft = { weeks: [
      { date: '2027-01-02', eventName: '迎新会', assign: { '负责组': '行政组', '领会': '张三' } },
      { date: '2027-04-03', eventName: '', suspended: true, note: '教区聚会', assign: {} }] };
    openRosterPdf();
    const pages = document.querySelectorAll('#pdfPreview .pdf-page').length;
    await downloadRosterWord();
    closeModal('rsPdfModal');
    return { pages, ok: /保存 Word/.test(document.getElementById('pdfResult').textContent), btn: document.getElementById('wordBtn').innerText };
  });
  if (rsw.pages !== 2 || !rsw.ok || rsw.btn !== '下载 Word') fail('轮值表导出 Word 不对：' + JSON.stringify(rsw));
  const rp = await pdfOf('printRosterPreview');
  if (rp.head !== '%PDF-' || rp.pages !== 2) fail('手机轮值表 PDF 不对：' + JSON.stringify({ ...rp, b64: undefined }));

  // ---------- 存档：PDF 是真的 PDF、Word 是真的 Word，档名是标题 ----------
  {
  const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const finRep = { year: 2027, month: 12, title: '2027年播恩堂青年团契财政报告', income: [{ label: '奉献', budget: 5000, actual: 1 }], expense: [{ label: '信仰组', budget: 410, actual: 2 }],
    balances: { '奉献在手': 1, '现金在手': 2, '银行存款': 3 }, incomeBudget: 5000, incomeTotal: 1, expenseBudget: 410, expenseTotal: 2, others: [], treasurer: '张三', auditor: '李四' };
  override.get_finance_report_preview = () => ({ success: true, report: finRep });
  override.get_finance_signatures = () => ({ success: true, sigs: { treasurer: PNG1 }, meta: {}, canSign: {} });
  override.get_finance_report_for_meeting = () => ({ success: true, report: finRep, sigs: { treasurer: PNG1, auditor: PNG1 } });
  override.save_generated_report = () => ({ success: true, message: 'ok' });
  override.get_ministry_report_source = () => ({ success: true, year: 2026, meetingNo: 2, meetingType: '第一次进度会议', groups: ['行政组', '信仰组'], categories: ['聚会'], groupStaff: {},
    ministries: [{ '事工编号': 'MIN-0001', '组别': '信仰组', '类别': '聚会', '序号': '2.1', '事工名称': '祷告会', '目的': '一起**祷告**\n    a) 分组\n| 日期 | 人数\n| 1/1 | 20' }], updates: [], stats: [] });
  const made = await page.evaluate(async () => {
    const run = (f, ...a) => new Promise((ok, no) => google.script.run.withSuccessHandler(ok).withFailureHandler(no)[f](...a));
    const out = {}, el = document.createElement('div'); document.body.appendChild(el);
    const one = async (slot, res) => {
      if (!res.success) throw new Error(res.message);
      const spec = genPdfSpec(res); await genAddPdf(res);
      const t = atob(res.pdf || ''); showGenResult(el, res, slot);
      out[slot] = { err: res.pdfError, head: t.slice(0, 5), pages: (t.match(/\/Type \/Page\b/g) || []).length, size: t.length, body: spec.body, pdf: res.pdf, title: res.title, view: 'view' in res,
        links: [...el.querySelectorAll('a')].map((a) => a.textContent + '|' + a.download) };
    };
    await one('finance', await run('generateFinanceReport', token, 2027, 0, null, {}));
    await one('meeting', await run('generateMinistryMeetingReport', token, 2026, 2, { version: 'motion', financeMonth: 'budget' }));
    el.remove(); return out;
  });
  if (process.env.PDF_OUT) for (const k of ['finance', 'meeting']) require('fs').writeFileSync(process.env.PDF_OUT + '/gen-' + k + '.pdf', Buffer.from(made[k].pdf, 'base64'));
  const gf = made.finance, gm = made.meeting;
  if (gf.err || gf.head !== '%PDF-' || gf.pages !== 1 || gf.view || (gf.body.match(/<img/g) || []).length !== 1 || !/预算案/.test(gf.title) ||
      !gf.links.includes('下载 PDF|' + gf.title + '.pdf') || !gf.links.includes('下载 Word（楷体）|' + gf.title + '.docx')) fail('财政报告生成 PDF 不对：' + JSON.stringify({ ...gf, pdf: undefined }));
  if (gm.err || gm.head !== '%PDF-' || gm.pages !== 4 || (gm.body.match(/<img/g) || []).length !== 2 || !/会议议程/.test(gm.body) || !/3\. 财政预算案 – 张三/.test(gm.body) ||
      !/<b>祷告<\/b>/.test(gm.body) || /\*\*/.test(gm.body) || !/class="rp-sub"/.test(gm.body) || !/class="rp-li"/.test(gm.body)) fail('议案生成 PDF 不对：' + JSON.stringify({ ...gm, pdf: undefined }));
  // 存档：PDF 和 Word 各传一个，路径分开
  await page.evaluate(() => { window.__confirm = window.confirm; window.confirm = () => true; saveGenToDrive('finance', document.createElement('button')); });
  await page.waitForTimeout(800);
  await page.evaluate(() => { window.confirm = window.__confirm; });
  const sv = (sent.filter((x) => x.fn === 'save_generated_report').at(-1) || { body: { p_data: {} } }).body.p_data;
  if (docUploads.length !== 2 || !docUploads[0].pdf || !/\.pdf$/.test(docUploads[0].path) || !docUploads[1].zip || !/\.docx$/.test(docUploads[1].path) ||
      sv.pdfPath !== docUploads[0].path || sv.path !== docUploads[1].path || sv.kind !== 'finance') fail('存档没有分开存 PDF 和 Word：' + JSON.stringify([docUploads, sv]));
  // 档案清单：按真正的格式出按钮，下载的档名是标题
  override.list_meeting_docs = () => ({ success: true, meetings: [
    { '记录编号': 'MTG-0009', '可删除': true, '会议名称': '甲：预算案', '会议日期': '2026-12-20T00:00:00', '档案类型': '财政报告', '档案路径': '', '档案链接': '', 'Word路径': '2026/1-a.docx', 'Word链接': '' },
    { '会议名称': '乙议案', '会议日期': '2026-12-19T00:00:00', '档案类型': '会议议案', '档案路径': '2026/2-b.pdf', '档案链接': '', 'Word路径': '2026/2-b.docx', 'Word链接': '' },
    { '会议名称': '丙', '会议日期': '2026-12-18T00:00:00', '档案类型': '会议记录', '档案路径': '2026/3-c.docx', '档案链接': '', 'Word路径': '', 'Word链接': '' },
    { '会议名称': '丁', '会议日期': '2026-12-17T00:00:00', '档案类型': '会议记录', '档案路径': '', '档案链接': 'https://example.com/old', 'Word路径': '', 'Word链接': '' }] });
  await page.evaluate(() => loadData()); await page.waitForTimeout(800);
  const rows = await page.evaluate(() => { renderMeetings(); return [...document.querySelectorAll('#meetingList .file-row')].map((r) => [...r.querySelectorAll('a')].map((a) => a.textContent + '|' + (new URL(a.href).searchParams.get('download') || '-'))); });
  if (JSON.stringify(rows) !== JSON.stringify([['下载 Word|甲：预算案.docx'], ['打开|-', '下载 PDF|乙议案.pdf', '下载 Word|乙议案.docx'], ['下载 Word|丙.docx'], ['打开|-']])) fail('档案按钮不对：' + JSON.stringify(rows));
  // 节目清单：今天 → 以后 → 没有日期，过了的排最下面（刚过的在最底）；年龄照年份算
  {
    const r = await page.evaluate(() => {
      const keep = adminData.events, day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + 'T00:00:00'; };
      adminData.events = [['远', 200], ['刚过', -1], ['今天', 0], ['很久以前', -90], ['下星期', 7], ['没日期', null]].map((x, i) => ({ '节目编号': 'E' + i, '节目名称': x[0], '日期': x[1] === null ? '' : day(x[1]), '状态': 'ACTIVE' }));
      renderEvents();
      const order = [...document.querySelectorAll('#eventList > *')].map((n) => n.classList.contains('list-sep') ? n.textContent : n.querySelector('[data-noi18n]').textContent);
      adminData.events = keep; renderEvents();
      const y = new Date().getFullYear();
      return { order, ages: [ageOf(new Date(y - 31, 11, 31)), ageOf(new Date(y - 30, 0, 1))] };
    });
    if (JSON.stringify(r.order) !== JSON.stringify(['今天', '下星期', '远', '没日期', '已经过了的节目（2）', '很久以前', '刚过'])) fail('节目排序不对：' + JSON.stringify(r.order));
    if (JSON.stringify(r.ages) !== '[31,30]') fail('年龄不对：' + JSON.stringify(r.ages));
  }
  // 删除：只有可以删的那份有按钮；先确认；删了从清单消失。手机宽度不能超出画面
  await page.evaluate(() => { document.querySelectorAll('.modal-overlay.show').forEach((o) => o.classList.remove('show')); showSection('meetings'); });
  const vp = page.viewportSize(); await page.setViewportSize({ width: 390, height: 800 }); await page.waitForTimeout(300);
  const wide = await page.evaluate(() => [...document.querySelectorAll('#meetingList .file-row')].map((r) => Math.round(r.getBoundingClientRect().right)).filter((x) => x > 390 || x <= 0));
  if (wide.length) fail('手机宽度：档案清单超出画面 ' + JSON.stringify(wide));
  if (process.env.SHOTS) await page.locator('#meetingList').screenshot({ path: process.env.SHOTS + '/archive-phone.png' });
  await page.setViewportSize(vp); await page.waitForTimeout(200);
  if (process.env.SHOTS) await page.locator('#meetingList').screenshot({ path: process.env.SHOTS + '/archive.png' });
  override.delete_meeting_doc = () => ({ success: true, message: '档案已删除。' });
  const dels = () => sent.filter((x) => x.fn === 'delete_meeting_doc');
  const ask = await page.evaluate(() => { const keep = window.confirm; let q = ''; window.confirm = (m) => { q = m; return false; }; const b = [...document.querySelectorAll('#meetingList .btn-danger')]; b[0].click(); window.confirm = keep; return { n: b.length, q }; });
  if (ask.n !== 1 || !/甲：预算案/.test(ask.q) || dels().length) fail('删除档案没有先问：' + JSON.stringify(ask));
  const kept = override.list_meeting_docs().meetings.slice(1); override.list_meeting_docs = () => ({ success: true, meetings: kept });
  await page.evaluate(() => { const keep = window.confirm; window.confirm = () => true; document.querySelector('#meetingList .btn-danger').click(); window.confirm = keep; });
  await page.waitForTimeout(800);
  const left = await page.evaluate(() => document.querySelectorAll('#meetingList .file-row').length);
  if (JSON.stringify(dels().map((x) => x.body)) !== JSON.stringify([{ p_id: 'MTG-0009' }]) || left !== 3) fail('删除档案不对：' + JSON.stringify([dels(), left]));
  ['get_finance_report_preview', 'get_finance_signatures', 'get_finance_report_for_meeting', 'save_generated_report', 'get_ministry_report_source', 'list_meeting_docs', 'delete_meeting_doc'].forEach((k) => delete override[k]);
  }

  // ---------- 2026-12-23 修正 ----------
  const dialogs = []; let answer = true;
  page.on('dialog', async (d) => { dialogs.push(d.message()); if (answer === false) await d.dismiss(); else await d.accept(typeof answer === 'string' ? answer : undefined); });
  const wait = (ms) => page.waitForTimeout(ms);
  await page.evaluate(() => { document.querySelectorAll('.modal-overlay.show').forEach((o) => o.classList.remove('show')); showSection('claims'); openClaimModal(); });
  const clm = () => page.evaluate(() => ({ open: document.getElementById('claimModal').classList.contains('show'), err: document.getElementById('clmErr').textContent,
    amt: document.getElementById('clmAmt').value, desc: document.getElementById('clmDesc').value, files: document.getElementById('clmFile').files.length,
    btn: document.getElementById('clmBtn').innerText, off: document.getElementById('clmBtn').disabled }));
  const uploads = () => rpcCalls.filter((x) => x === 'upload-receipt').length;
  const claimsSent = () => sent.filter((x) => x.fn === 'submit_claim');
  override.submit_claim = () => ({ error: '金额太大了，请检查。' });
  await page.fill('#clmAmt', '45.50'); await page.fill('#clmDesc', '买点心');
  await page.click('#clmBtn');
  if (!/附上收据/.test((await clm()).err)) fail('没有收据时应该提示');
  await page.setInputFiles('#clmFile', { name: 'r.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('abc') });
  // 上传失败：不能提交，表单要留着
  uploadFails = true; await page.click('#clmBtn'); await wait(500);
  let cf = await clm();
  if (!cf.open || !/收据上传失败.*档案太大/.test(cf.err) || cf.amt !== '45.50' || cf.files !== 1 || cf.off || claimsSent().length) fail('收据上传失败时不对：' + JSON.stringify(cf));
  // 伺服器拒绝：显示原因，表单要留着
  uploadFails = false; await page.click('#clmBtn'); await wait(500);
  cf = await clm();
  if (!cf.open || !/还没有提交：金额太大了/.test(cf.err) || cf.desc !== '买点心' || cf.off || cf.btn !== '提交') fail('提交被拒绝时不对：' + JSON.stringify(cf));
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/claim-err.png' });
  // 一样的 Claim：先问；按取消就不送，按确定才送；收据不用重新上传
  override.submit_claim = (b) => b.p_data.confirmDuplicate ? { success: true, message: '报销已提交，财政会收到 Email 通知。' } : { success: false, duplicate: true, id: 'CLM-0001', message: '你刚刚已经提交过一张一样的 Claim（CLM-0001，RM45.50）。' };
  const up0 = uploads(); answer = false; await page.click('#clmBtn'); await wait(400);
  cf = await clm();
  if (!cf.open || !/没有再提交/.test(cf.err) || !/一样的 Claim/.test(dialogs.at(-1) || '')) fail('重复的 Claim 没有先问：' + JSON.stringify(cf));
  answer = true; await page.click('#clmBtn'); await wait(600);
  cf = await clm();
  if (cf.open || cf.amt || cf.desc || cf.files || cf.err) fail('提交成功后表单没有清空：' + JSON.stringify(cf));
  if (uploads() !== up0) fail('重新提交时收据又上传了一次');
  if (!/^\d{4}\/.+\.jpg$/.test(claimsSent().at(-1).body.p_data.receiptPath)) fail('Claim 没有带收据：' + JSON.stringify(claimsSent().at(-1).body));

  // 标记已付款：只能选现金 / 银行转账；撤销批准要写原因
  override.mark_claim_paid = () => ({ success: true, message: 'ok' }); override.unapprove_claim = () => ({ success: true, message: 'ok' });
  await page.evaluate(() => { adminData.claims = [{ '报销编号': 'CLM-0002', '申请人姓名': '张三', '申请人邮箱': 'zhang@example.com', '报销日期': '2026-12-01T00:00:00', '报销说明': '点心', '组别': '信仰组', '金额': 50, '状态': 'APPROVED' }]; renderClaims(); });
  await page.click('#claimList button:has-text("标记已付款")');
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/pay.png' });
  await page.click('#payModal button:has-text("银行转账")'); await wait(400);
  if (JSON.stringify(sent.at(-1)) !== JSON.stringify({ fn: 'mark_claim_paid', body: { p_id: 'CLM-0002', p_method: '银行转账', p_remark: '' } })) fail('标记已付款不对：' + JSON.stringify(sent.at(-1)));
  answer = '金额写错';
  await page.evaluate(() => { adminData.claims = [{ '报销编号': 'CLM-0002', '申请人姓名': '张三', '申请人邮箱': 'zhang@example.com', '报销日期': '2026-12-01T00:00:00', '报销说明': '点心', '组别': '信仰组', '金额': 50, '状态': 'APPROVED' }]; renderClaims(); });
  await page.click('#claimList button:has-text("撤销批准")'); await wait(400);
  if (JSON.stringify(sent.at(-1)) !== JSON.stringify({ fn: 'unapprove_claim', body: { p_id: 'CLM-0002', p_reason: '金额写错' } })) fail('撤销批准不对：' + JSON.stringify(sent.at(-1)));
  answer = true;

  // 财政：签名后有改动的提示；同名预算项目列完整名称；自动产生的交易锁住；修改奉献
  const finRep = { year: 2026, month: 12, title: 't', income: [{ label: '奉献', budget: 5000, actual: 120 }], expense: [{ label: '信仰组', budget: 800, actual: 2 }], balances: { '奉献在手': 118, '现金在手': 0, '银行存款': 0 },
    incomeBudget: 5000, incomeTotal: 120, expenseBudget: 800, expenseTotal: 2, others: [], treasurer: '财政乙', auditor: '查账丙' };
  const txn = (o) => Object.assign({ '交易日期': '2026-03-02T00:00:00', '类别': '奉献', '组别': '', '说明': 'x', '金额': 120, '账户': '奉献在手', '转入账户': '', '备注': '', '记录人': '财政乙', '参考编号': '' }, o);
  override.get_finance_data = () => ({ success: true, year: 2026, month: 12, role: '管理员', canWrite: true, summary: finRep, staleSigs: [{ month: 3, label: 'x' }, { month: 0, label: 'y' }],
    budget: [{ type: '支出', item: '青年主日捐', desc: '（年会）', budget: 920 }, { type: '支出', item: '青年主日捐', desc: '（教区）', budget: 460 }, { type: '收入', item: '奉献', desc: '（RM120 * 47）', budget: 5640 }],
    txns: [txn({ '交易编号': 'FIN-0001', '类型': '收入', '参考编号': 'OFF-0001' }), txn({ '交易编号': 'FIN-0002', '类型': '支出', '类别': '活动', '账户': '现金', '参考编号': 'CLM-0002' }), txn({ '交易编号': 'FIN-0003', '类型': '支出', '类别': '文具' })],
    offerings: [{ id: 'OFF-0001', date: '2026-03-02T00:00:00', eventName: '以前的聚会名', attendance: 30, amount: 120, counter: '李四', remark: '备' }], groups: ['信仰组'], accounts: ['奉献在手', '现金', '银行'] });
  override.get_finance_report_preview = () => ({ success: true, report: finRep });
  override.get_finance_signatures = () => ({ success: true, sigs: {}, meta: { treasurer: { by: '财政乙', at: '2026-04-01 10:00', changed: true } }, canSign: { treasurer: true, auditor: false } });
  await page.evaluate(() => showSection('finance')); await wait(700);
  const stale = await page.evaluate(() => { const el = document.getElementById('finStale'); return { show: el.style.display !== 'none', text: el.textContent }; });
  if (!stale.show || !/签名后有改动.*一月至\s*三月.*预算案/.test(stale.text)) fail('没有提示签名后有改动：' + JSON.stringify(stale));
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/fin-stale.png' });
  await page.click('#finStale button >> nth=0'); await wait(500);
  const sigSt = await page.evaluate(() => ({ m: document.getElementById('frMonth').value, t: document.getElementById('sigTInfo').textContent, cls: document.getElementById('sigTInfo').className }));
  if (sigSt.m !== '3' || !/签名后数字有改动，请重新签名。之前的签名：财政乙/.test(sigSt.t) || /ok/.test(sigSt.cls)) fail('签名格没有说明有改动：' + JSON.stringify(sigSt));
  if (process.env.SHOTS) { await page.evaluate(() => document.getElementById('sigT').scrollIntoView()); await page.screenshot({ path: process.env.SHOTS + '/sig-changed.png' }); }
  await page.evaluate(() => closeModal('finRepModal'));
  const lock = (id) => page.evaluate((i) => { openTxnModal(i); const d = (x) => document.getElementById(x).disabled;
    return { type: d('txnType'), amt: d('txnAmt'), date: d('txnDate'), note: document.getElementById('txnAuto').style.display !== 'none', del: document.getElementById('txnDelBtn').style.display !== 'none',
      cats: [...document.querySelectorAll('#dlFinCats option')].map((o) => o.value).filter((v) => /青年主日捐|奉献$/.test(v)) }; }, id);
  const lk = [await lock('FIN-0002'), await lock('FIN-0003'), await lock('FIN-0001')];
  const flat = lk.map((x) => [x.type, x.amt, x.date, x.note, x.del].map(Number).join('')).join('|');
  if (flat !== '11010|00001|11111') fail('自动产生的交易锁得不对：' + flat);
  if (lk[0].cats.join() !== '青年主日捐（年会）,青年主日捐（教区）,奉献') fail('项目清单没有分开同名的预算：' + lk[0].cats.join());
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/txn-off.png' });
  override.update_offering = () => ({ success: true, message: '奉献已修改，财政记录也一起更新了。' });
  await page.click('#txnAuto button'); await wait(200);
  const of = await page.evaluate(() => ['offTitle', 'offBtn'].map((i) => document.getElementById(i).innerText).concat(['offDate', 'offEvent', 'offAttendance', 'offAmt', 'offCounter', 'offRemark'].map((i) => document.getElementById(i).value)).join('|'));
  if (of !== '修改奉献|保存修改|2026-03-02|以前的聚会名|30|120|李四|备') fail('修改奉献的表单不对：' + of);
  if (process.env.SHOTS) await page.screenshot({ path: process.env.SHOTS + '/off-edit.png' });
  await page.fill('#offAmt', '88.8'); await page.click('#offBtn'); await wait(500);
  const uo = sent.find((x) => x.fn === 'update_offering');
  if (!uo || uo.body.p_id !== 'OFF-0001' || uo.body.p_data.amount !== '88.8' || uo.body.p_data.eventName !== '以前的聚会名') fail('修改奉献送出的资料不对：' + JSON.stringify(uo));
  await page.evaluate(() => openOfferingModal());
  if ((await page.evaluate(() => [document.getElementById('offTitle').innerText, document.getElementById('offAmt').value, offEditId].join('|'))) !== '新增本周奉献||') fail('改完奉献后，新增奉献的表单不是空的');
  await page.evaluate(() => closeModal('offeringModal'));

  // 总览：提早交接后（当届 = 明年）不再问再下一届；当届 = 今年、十月以后才问
  const ask = await page.evaluate(() => {
    const keep = { ty: currentUser.termYear, terms: currentUser.terms, D: window.Date }, out = [];
    const at = (iso, ty) => {
      window.Date = class extends keep.D { constructor(...a) { if (a.length) super(...a); else super(iso); } static now() { return new keep.D(iso).getTime(); } };
      currentUser.termYear = ty; currentUser.terms = [{ year: ty, status: '在任' }]; renderDashboardPanels();
      out.push(/下一届（(\d+) 届）/.test(document.getElementById('sectionDashboard').textContent) ? 1 : 0);
    };
    at('2026-12-23T04:00:00Z', 2027); at('2027-03-01T04:00:00Z', 2027); at('2027-10-05T04:00:00Z', 2027);
    window.Date = keep.D; currentUser.termYear = keep.ty; currentUser.terms = keep.terms; renderDashboardPanels();
    return out.join('');
  });
  if (ask !== '001') fail('总览问下一届的时间不对：' + ask);
  ['get_finance_data', 'get_finance_report_preview', 'get_finance_signatures'].forEach((k) => delete override[k]);
  // 上面故意让上传和提交失败，浏览器会记 4xx：只拿掉这几条
  for (let i = errors.length - 1; i >= 0; i--) if (/status of (413|400)/.test(errors[i])) errors.splice(i, 1);

  // 登出：通知伺服器，这个分页里不留任何登入凭证和资料
  await page.evaluate(() => logout());
  await page.waitForSelector('#loginPage', { state: 'visible' });
  await wait(500);
  const rest = (await authKeys('sessionStorage')).concat(await authKeys('localStorage'));
  if (rest.length || !rpcCalls.includes('auth-logout')) fail('登出后还留着资料，或没有通知伺服器：' + rest.join());

  // 公开首页
  await page.goto(SITE + 'index.html');
  await page.waitForTimeout(1500);
  if (!rpcCalls.includes('get_public_portal_data')) fail('首页没有读取公开资料');
  const homeOk = await page.evaluate(() => document.body.textContent.includes('测试聚会') && document.body.textContent.includes('李四'));
  if (!homeOk) fail('首页没有显示本周节目或额外事奉');
  // 旧的后台网址 ?page=admin 要转到 admin.html
  await page.goto(SITE + '?page=admin');
  await page.waitForTimeout(800);
  if (!/admin\.html/.test(page.url())) fail('?page=admin 没有转到后台：' + page.url());

  if (externals.length) fail('网页还在载入外部档案：' + [...new Set(externals)].join(', '));
  const real = errors.filter((e) => !/favicon/.test(e));
  if (real.length) fail('页面有错误：\n  ' + real.join('\n  '));
  console.log('RPC 呼叫：', rpcCalls.join(', '));
  await page.screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});
  await browser.close();
  console.log(process.exitCode ? '冒烟测试失败' : '冒烟测试通过');
})();
