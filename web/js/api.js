/* PMC Youth Portal 前端 API：旧 GAS 函数名称 → Supabase。
 * 权限全部在资料库函数里检查；这里只做呼叫、格式转换和使用者看得懂的错误讯息。
 * 回传格式沿用旧版：{ success: true/false, message, ... }。 */
(function () {
  var cfg = window.PMC_CONFIG || {};
  // 测试版（/dev/）和正式版在同一个网址底下，浏览器储存是共用的：登入资料要按专案分开存，
  // 不然测试版的登入凭证会被带去正式版，正式版就会拒绝（No suitable key or wrong key type）。
  var ref = (String(cfg.supabaseUrl || '').match(/^https?:\/\/([^.]+)\./) || [])[1] || 'local';
  var AUTH_KEY = 'pmcyouth-auth-' + ref;
  // 登入凭证只放在这个分页（sessionStorage）：关掉分页就没有，不会留在共用的手机 / 电脑里
  var tabStore;
  try { tabStore = window.sessionStorage; tabStore.getItem(AUTH_KEY); } catch (e) { tabStore = undefined; }
  // 以前放在 localStorage 的登入凭证和后台资料快取，清掉
  try { Object.keys(localStorage).forEach(function (k) { if (/^(pmcyouth-auth|pmcy_admin_cache_)/.test(k)) localStorage.removeItem(k); }); } catch (e) {}
  var sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: !!tabStore, autoRefreshToken: true, detectSessionInUrl: true, storageKey: AUTH_KEY, storage: tabStore }
  });
  window.PMC_SB = sb;

  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  function baseUrl() { return location.origin + location.pathname.replace(/[^/]*$/, ''); }
  function adminUrl() { return baseUrl() + 'admin.html'; }

  async function rpc(name, params) {
    var r = await sb.rpc(name, params || {});
    if (r.error) throw new Error(friendly(r.error.message));
    return r.data;
  }
  /** 包一层：出错时回传 { success:false, message }，跟旧版一样 */
  function safe(fn) {
    return async function () {
      try { return await fn.apply(null, arguments); }
      catch (e) { return { success: false, message: friendly(e && e.message) }; }
    };
  }
  function friendly(msg) {
    msg = String(msg || '');
    if (/Invalid login credentials/i.test(msg)) return 'Email 或密码不正确。';
    if (/Email not confirmed/i.test(msg)) return '这个账号的 Email 还没确认，请联系管理员。';
    if (/User already registered/i.test(msg)) return '这个 Email 已经有账号了。请直接登入，再按「申请加入届别」；忘记密码请按「忘记密码」。';
    if (/rate limit|too many requests|For security purposes/i.test(msg)) return '尝试次数太多，请稍后再试。';
    if (/Password should be at least/i.test(msg)) return '密码至少要 8 个字符。';
    if (/JWT expired|not authenticated|permission denied/i.test(msg)) return '登录已过期，请重新登录。';
    if (/Failed to fetch|NetworkError/i.test(msg)) return '网络连线有问题，请稍后再试。';
    return msg || '操作失败';
  }

  /** 上传档案到 Storage：路径「年份/时间-乱码.副档名」；没有权限时回传看得懂的讯息 */
  async function uploadFile(bucket, fileName, mimeType, base64Data) {
    var b64 = String(base64Data || '').replace(/^.*,/, '');
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var type = mimeType || 'application/octet-stream';
    var ext = ((String(fileName || '').match(/\.([a-zA-Z0-9]{2,5})$/) || [])[1] || (type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '')).toLowerCase();
    var path = new Date().getFullYear() + '/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    var up = await sb.storage.from(bucket).upload(path, new Blob([bytes], { type: type }), { contentType: type, upsert: false });
    if (up.error) {
      if (/row-level security|Unauthorized|403/i.test(up.error.message)) return { success: false, message: '只有当届职员可以上传档案。' };
      if (/mime type|not supported/i.test(up.error.message)) return { success: false, message: '这种档案格式不能上传。' };
      if (/exceeded|too large|maximum allowed size/i.test(up.error.message)) return { success: false, message: '档案太大了。' };
      return { success: false, message: '上传失败：' + friendly(up.error.message) };
    }
    return { success: true, path: path };
  }
  function offeringData(d) {
    d = d || {};
    return { date: d.date || '', eventName: d.eventName || '', amount: d.amount == null ? '' : String(d.amount),
      attendance: d.attendance == null ? '' : String(d.attendance), counter: d.counter || '', remark: d.remark || '' };
  }
  /** 不公开的档案（会议记录、收据）换成 1 小时有效的链接；旧资料的外部链接保持不变。
   *  有给 nameKey：多放一个「…下载」链接，存下来的档名就是标题，不是储存空间里的乱码 */
  async function signLinks(rows, bucket, pathKey, linkKey, nameKey) {
    var paths = rows.filter(function (r) { return r[pathKey] && !r[linkKey]; }).map(function (r) { return r[pathKey]; });
    if (!paths.length) return rows;
    var res = await sb.storage.from(bucket).createSignedUrls(paths, 3600);
    var map = {};
    (res.data || []).forEach(function (x) { if (x && x.signedUrl) map[x.path] = x.signedUrl; });
    return rows.map(function (r) {
      if (!r[linkKey] && map[r[pathKey]]) {
        r[linkKey] = map[r[pathKey]];
        if (nameKey) r[linkKey.replace('链接', '下载')] = r[linkKey] + '&download=' + encodeURIComponent(cleanName(r[nameKey] || '档案') + (r[pathKey].match(/\.[A-Za-z0-9]+$/) || [''])[0]);
      }
      return r;
    });
  }
  async function withSignedLinks(rows) {
    rows = await signLinks(rows, 'meeting-docs', '档案路径', '档案链接', '会议名称');
    return signLinks(rows, 'meeting-docs', 'Word路径', 'Word链接', '会议名称');
  }
  function cleanName(t) { return String(t || '').replace(/[\\/:*?"<>|\r\n]/g, '').trim(); }
  async function reportSource(year, no) {
    var src = await rpc('get_ministry_report_source', { p_year: Number(year), p_meeting_no: Number(no) });
    return window.PMC_REPORTS.buildReportData(src);
  }
  async function meetingCover(year, no) {
    var r = await rpc('get_meeting_cover', { p_year: Number(year), p_no: Number(no) });
    var cover = r.cover || window.PMC_REPORTS.defaultCover(Number(year), Number(no), r.meeting || {},
      { roles: r.staffRoles || {}, all: r.staff || [] }, r.groupStaff || {}, r.groups || []);
    return { success: true, saved: !!r.saved, cover: cover, staff: r.staff || [], groups: r.groups || [], canEdit: !!r.canEdit };
  }
  /** 收据：上传后给预览用的签名链接 → 存进资料库的路径 */
  function receiptPathFromUrl(url) {
    var m = String(url || '').match(/\/object\/sign\/receipts\/([^?]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /** 数字栏位转成文字再送（资料库那边统一解析，空白 = 没填） */
  function stringifyNums(d) {
    var o = Object.assign({}, d || {});
    Object.keys(o).forEach(function (k) { if (typeof o[k] === 'number') o[k] = String(o[k]); });
    return o;
  }

  var API = {
    /* ---------- 网址 ---------- */
    getAdminUrl: async function () { return baseUrl() + '?page=admin'; },

    /* ---------- 登入 / 注册 / 密码 ---------- */
    adminLogin: safe(async function (email, password) {
      email = String(email || '').trim().toLowerCase();
      if (!email || !password) return { success: false, message: '请输入 Email 和密码。' };
      var r = await sb.auth.signInWithPassword({ email: email, password: String(password) });
      if (r.error) return { success: false, message: friendly(r.error.message) };
      try {
        var s = await rpc('get_my_session', { p_login: true });
        return { success: true, token: 'supabase', user: s.user, perms: s.perms, message: '登录成功。' };
      } catch (e) {
        await sb.auth.signOut();
        return { success: false, message: e.message };
      }
    }),

    adminLogout: async function () {
      var r = await sb.auth.signOut().catch(function (e) { return { error: e }; });
      if (r.error) { try { tabStore.removeItem(AUTH_KEY); } catch (e) {} }   // 没有网络也要清掉这个分页的登入凭证
      return { success: true };
    },

    getAdminSession: safe(async function () {
      var cur = await sb.auth.getSession();
      if (!cur.data || !cur.data.session) return { success: false };
      var s = await rpc('get_my_session', { p_login: false });
      return { success: true, user: s.user, perms: s.perms };
    }),

    registerAccount: safe(async function (data) {
      data = data || {};
      var name = String(data.name || '').trim().slice(0, 40);
      var email = String(data.email || '').trim().toLowerCase();
      var phone = String(data.phone || '').trim().slice(0, 30);
      var password = String(data.password || '');
      if (!name) return { success: false, message: '请填写姓名。' };
      if (!EMAIL_RE.test(email)) return { success: false, message: 'Email 格式不正确。' };
      if (password.length < 8) return { success: false, message: '密码至少要 8 个字符。' };
      if (!data.group) return { success: false, message: '请选择你的组别 / 职位。' };
      var r = await sb.auth.signUp({
        email: email, password: password,
        options: { data: { name: name, phone: phone, group: String(data.group), year: String(data.year || '') } }
      });
      if (r.error) {
        if (/Database error/i.test(r.error.message)) return { success: false, message: '注册失败：请检查姓名、组别和届别（只能申请当届或下一届）。' };
        return { success: false, message: friendly(r.error.message) };
      }
      // 还没批准，先登出
      await sb.auth.signOut();
      return { success: true, message: '注册成功！请等待管理员或主席批准，批准后会以 Email 通知你。' };
    }),

    requestPasswordReset: safe(async function (email) {
      email = String(email || '').trim().toLowerCase();
      if (!EMAIL_RE.test(email)) return { success: false, message: 'Email 格式不正确。' };
      var r = await sb.auth.resetPasswordForEmail(email, { redirectTo: adminUrl() });
      if (r.error) return { success: false, message: friendly(r.error.message) };
      return { success: true, message: '如果这个 Email 有账号，重设密码的链接已经寄出，请到信箱查看（也看看垃圾邮件）。' };
    }),

    changeMyPassword: safe(async function (_token, oldPassword, newPassword) {
      newPassword = String(newPassword || '');
      if (newPassword.length < 8) return { success: false, message: '新密码至少要 8 个字符。' };
      var u = await sb.auth.getUser();
      var email = u.data && u.data.user && u.data.user.email;
      if (!email) return { success: false, message: '登录已过期，请重新登录。' };
      var check = await sb.auth.signInWithPassword({ email: email, password: String(oldPassword || '') });
      if (check.error) return { success: false, message: '目前密码不正确。' };
      var r = await sb.auth.updateUser({ password: newPassword });
      if (r.error) return { success: false, message: friendly(r.error.message) };
      return { success: true, message: '密码已更新。' };
    }),

    /* ---------- 任期申请 / 账号管理 ---------- */
    applyForTerm: safe(async function (_t, year, group) { return rpc('apply_for_term', { p_year: Number(year), p_choice: group }); }),
    listAccounts: safe(async function () { return rpc('list_accounts'); }),
    approveTerm: safe(async function (_t, termId, role, group) { return rpc('approve_term', { p_term_id: termId, p_role: role, p_group: group }); }),
    rejectTerm: safe(async function (_t, termId) { return rpc('reject_term', { p_term_id: termId }); }),
    updateTerm: safe(async function (_t, termId, changes) { return rpc('update_term', { p_term_id: termId, p_changes: changes || {} }); }),
    endTerm: safe(async function (_t, termId, opts) { return rpc('end_term', { p_term_id: termId, p_opts: opts || {} }); }),
    copyTermsToYear: safe(async function (_t, from, to) { return rpc('copy_terms_to_year', { p_from: Number(from), p_to: Number(to) }); }),
    handoverToYear: safe(async function (_t, year) { return rpc('handover_to_year', { p_new_year: Number(year) }); }),
    updateAccount: safe(async function (_t, userId, changes) { return rpc('update_account', { p_user_id: userId, p_changes: changes || {} }); }),
    resetAccountPassword: safe(async function (_t, userId) {
      var r = await rpc('prepare_password_reset', { p_user_id: userId });
      var sent = await sb.auth.resetPasswordForEmail(r.email, { redirectTo: adminUrl() });
      if (sent.error) return { success: false, message: '链接寄不出去：' + friendly(sent.error.message) };
      return { success: true, message: '重设密码的链接已寄到 ' + r.email + '。' };
    }),
    switchViewAs: safe(async function (_t, role, group) { return rpc('switch_view_as', { p_role: role || '', p_group: group || '' }); }),

    /* ---------- 公开首页 ---------- */
    getPublicPortalData: safe(async function () { return rpc('get_public_portal_data'); }),
    getPortalBranding: safe(async function () { return rpc('get_portal_branding'); }),
    submitFeedback: safe(async function (data) { return rpc('submit_feedback', { p_data: data || {} }); }),

    /* ---------- 后台：节目、事奉（契友、Claim、会议记录在之后的阶段补上） ---------- */
    getAdminEvents: safe(async function () {
      var r = await Promise.all([rpc('get_admin_events'), rpc('list_feedback'), rpc('list_members'), rpc('list_meeting_docs'), rpc('list_claims')]);
      var ev = r[0], fb = r[1], mem = r[2], mtg = r[3], clm = r[4];
      var links = await Promise.all([withSignedLinks(mtg.meetings || []), signLinks(clm.claims || [], 'receipts', '收据路径', '收据链接')]);
      return { success: true, events: ev.events, roster: ev.roster, swaps: ev.swaps, perms: ev.perms,
               feedback: fb.feedback || [], members: mem.members || [], ageLimit: mem.ageLimit || 0,
               meetings: links[0], claims: links[1] };
    }),
    saveAdminMember: safe(async function (_t, data) { return rpc('save_member', { p_data: data || {} }); }),
    uploadMeetingDoc: safe(async function (_t, data, fileName, mimeType, base64Data) {
      data = data || {};
      if (!String(data.name || '').trim()) return { success: false, message: '请填写会议名称。' };
      var up = await uploadFile('meeting-docs', fileName, mimeType, base64Data);
      if (!up.success) return up;
      return rpc('save_meeting_doc', { p_data: { date: data.date || '', name: data.name, type: data.type || '', path: up.path } });
    }),
    addAdminEvent: safe(async function (_t, data) { return rpc('save_event', { p_data: Object.assign({}, data || {}, { eventId: '' }) }); }),
    updateAdminEvent: safe(async function (_t, data) { return rpc('save_event', { p_data: data || {} }); }),
    saveAdminRoster: safe(async function (_t, data) { return rpc('save_extra_roster', { p_data: data || {} }); }),
    deleteAdminRoster: safe(async function (_t, id) { return rpc('delete_extra_roster', { p_id: id }); }),
    saveEventRoster: safe(async function (_t, eventId, assign) { return rpc('save_event_roster', { p_event_id: eventId, p_assign: assign || {} }); }),
    updateFeedback: safe(async function (_t, id, status, note) {
      return rpc('update_feedback', { p_id: id, p_status: status || '', p_note: note == null ? null : String(note) });
    }),

    /* ---------- Claim、奉献 ---------- */
    uploadClaimReceipt: safe(async function (_t, fileName, mimeType, base64Data) {
      var up = await uploadFile('receipts', fileName, mimeType || 'image/jpeg', base64Data);
      if (!up.success) return up;
      var signed = await sb.storage.from('receipts').createSignedUrl(up.path, 3600);
      var url = signed.data && signed.data.signedUrl || '';
      return { success: true, url: url, fileId: up.path, driveUrl: url, path: up.path };
    }),
    submitClaim: safe(async function (_t, d) {
      d = d || {};
      var path = d.receiptPath || receiptPathFromUrl(d.receiptUrl);
      return rpc('submit_claim', { p_data: { date: d.date || '', eventId: d.eventId || '', description: d.description || '', category: d.category || '',
        group: d.group || '', amount: d.amount == null ? '' : String(d.amount), receiptPath: path, confirmDuplicate: d.confirmDuplicate === true } });
    }),
    reviewClaim: safe(async function (_t, id, decision, remark) { return rpc('review_claim', { p_id: id, p_decision: decision || '', p_remark: remark || '' }); }),
    markClaimPaid: safe(async function (_t, id, method, remark) { return rpc('mark_claim_paid', { p_id: id, p_method: method || '', p_remark: remark || '' }); }),
    unapproveClaim: safe(async function (_t, id, reason) { return rpc('unapprove_claim', { p_id: id, p_reason: reason || '' }); }),
    confirmClaimReceived: safe(async function (_t, id) { return rpc('confirm_claim_received', { p_id: id }); }),
    submitOffering: safe(async function (_t, d) { return rpc('submit_offering', { p_data: offeringData(d) }); }),
    updateOffering: safe(async function (_t, id, d) { return rpc('update_offering', { p_id: id, p_data: offeringData(d) }); }),

    getLatestOffering: safe(async function () { return rpc('get_latest_offering'); }),

    /* ---------- 财政 ---------- */
    getFinanceData: safe(async function (_t, year) { return rpc('get_finance_data', { p_year: Number(year) || 0 }); }),
    saveFinanceTxn: safe(async function (_t, d) {
      d = Object.assign({}, d || {});
      if (d.amount != null) d.amount = String(d.amount);
      return rpc('save_finance_txn', { p_data: d });
    }),
    deleteFinanceTxn: safe(async function (_t, id) { return rpc('void_finance_txn', { p_id: id }); }),
    saveFinanceBudget: safe(async function (_t, year, items) {
      var clean = (items || []).map(function (x) { return Object.assign({}, x, { budget: x.budget == null ? '' : String(x.budget) }); });
      return rpc('save_finance_budget', { p_year: Number(year), p_items: clean });
    }),

    /* ---------- 事工管理 ---------- */
    getMinistrySystemData: safe(async function (_t, year, no) { return rpc('get_ministry_system_data', { p_year: Number(year) || 0, p_meeting_no: Number(no) || 0 }); }),
    saveMinistryMeeting: safe(async function (_t, d) { return rpc('save_ministry_meeting', { p_data: d || {} }); }),
    saveMinistryPlan: safe(async function (_t, d) { return rpc('save_ministry_plan', { p_data: stringifyNums(d) }); }),
    deleteMeetingDoc: safe(async function (_t, id) { return rpc('delete_meeting_doc', { p_id: String(id || '') }); }),
    deleteMinistryPlan: safe(async function (_t, id) { return rpc('delete_ministry_plan', { p_id: String(id || '') }); }),
    reorderMinistries: safe(async function (_t, year, group, ids) { return rpc('reorder_ministries', { p_year: Number(year), p_group: String(group || ''), p_ids: ids || [] }); }),
    saveMinistryUpdate: safe(async function (_t, d) { return rpc('save_ministry_update', { p_data: stringifyNums(d) }); }),
    getMinistryHistory: safe(async function (_t, id) { return rpc('get_ministry_history', { p_id: id }); }),
    saveMinistryStat: safe(async function (_t, d) { return rpc('save_ministry_stat', { p_data: stringifyNums(d) }); }),
    submitMinistryGroupReport: safe(async function (_t, year, no, group, remark) {
      return rpc('submit_ministry_group_report', { p_year: Number(year), p_meeting_no: Number(no), p_group: group || '', p_remark: remark || '' });
    }),
    setMinistryGroupSubmissionStatus: safe(async function (_t, year, no, group, status, remark) {
      return rpc('set_ministry_group_submission_status', { p_year: Number(year), p_meeting_no: Number(no), p_group: group || '', p_status: status || '', p_remark: remark || '' });
    }),

    /* ---------- 会议报告中心、议案、报告生成 ---------- */
    getMeetingCenterData: safe(async function (_t, year) {
      var r = await rpc('get_meeting_center_data', { p_year: Number(year) || 0 });
      r.meetings = await signLinks(r.meetings || [], 'meeting-docs', '报告Doc路径', '报告Doc链接', '报告名称');
      r.meetings = await signLinks(r.meetings, 'meeting-docs', '报告PDF路径', '报告PDF链接', '报告名称');
      return r;
    }),
    getMinistryReportData: safe(async function (_t, year, no) { return reportSource(year, no); }),
    getMeetingCover: safe(async function (_t, year, no) { return meetingCover(year, no); }),
    saveMeetingCover: safe(async function (_t, year, no, cover) { return rpc('save_meeting_cover', { p_year: Number(year), p_no: Number(no), p_cover: cover == null ? null : cover }); }),
    getFinanceReportPreviewForMeeting: safe(async function (_t, year, month) {
      var r = await rpc('get_finance_report_for_meeting', { p_year: Number(year), p_month: Number(month) });
      return { success: true, report: r.report };
    }),
    generateMinistryMeetingReport: safe(async function (_t, year, no, options) {
      options = options || {};
      var t0 = Date.now();
      var version = options.version === 'motion' ? 'motion' : 'report';
      var data = await reportSource(year, no);
      var cover = version === 'motion' ? (await meetingCover(year, no)).cover : null;
      var fin = null;
      if (options.financeMonth === 'budget') {   // 附预算案：用全年的预算数字 + 预算案保存的签名
        var fb = await rpc('get_finance_report_for_meeting', { p_year: Number(year), p_month: 0 });
        fin = { report: fb.report, sigs: fb.sigs || {}, month: 0, budget: true, sigChanged: !!fb.sigChanged };
      } else if (options.financeMonth) {
        var f = await rpc('get_finance_report_for_meeting', { p_year: Number(year), p_month: Number(options.financeMonth) });
        fin = { report: f.report, sigs: f.sigs || {}, month: Number(options.financeMonth), sigChanged: !!f.sigChanged };
      }
      var out = await window.PMC_REPORTS.buildMeetingReport(data, version, cover, fin);
      return { success: true, title: out.title, docx: out.docx, view: { data: data, cover: cover, fin: fin }, sigChanged: !!(fin && fin.sigChanged), kind: version, year: Number(year), meetingNo: Number(no), ms: Date.now() - t0 };
    }),
    getFinanceReportPreview: safe(async function (_t, year, month) { return rpc('get_finance_report_preview', { p_year: Number(year), p_month: Number(month) }); }),
    getFinanceSignatures: safe(async function (_t, year, month) { return rpc('get_finance_signatures', { p_year: Number(year), p_month: Number(month) }); }),
    signFinanceReport: safe(async function (_t, year, month, key, dataUrl) {
      return rpc('sign_finance_report', { p_year: Number(year), p_month: Number(month), p_key: key, p_data_url: dataUrl || '' });
    }),
    generateFinanceReport: safe(async function (_t, year, month, _formats, sigs) {
      var t0 = Date.now();
      // 还没按「保存签名」的签名，生成时一起保存（只会是自己可以签的那一格）
      for (var k of ['treasurer', 'auditor']) {
        if (!sigs || sigs[k] === undefined) continue;
        try { await rpc('sign_finance_report', { p_year: Number(year), p_month: Number(month), p_key: k, p_data_url: sigs[k] || '' }); }
        catch (e) { if (!/只能查看/.test(e.message)) throw e; }   // 卸任的人只能看，不保存签名
      }
      var sg = await rpc('get_finance_signatures', { p_year: Number(year), p_month: Number(month) });
      var saved = sg.sigs || {}, sigChanged = Object.keys(sg.meta || {}).some(function (k) { return sg.meta[k].changed; });
      if (Number(month) === 0) {   // 预算案：只用全年报告里的预算数字
        var full = (await rpc('get_finance_report_preview', { p_year: Number(year), p_month: 12 })).report;
        var b = await window.PMC_REPORTS.buildFinanceBudget(full, saved);
        return { success: true, title: b.title, docx: b.docx, view: { report: full, budget: true, sigs: saved }, sigChanged: sigChanged, kind: 'finance', year: Number(year), month: 0, ms: Date.now() - t0 };
      }
      var rep = (await rpc('get_finance_report_preview', { p_year: Number(year), p_month: Number(month) })).report;
      var out = await window.PMC_REPORTS.buildFinanceReport(rep, saved);
      return { success: true, title: out.title, docx: out.docx, view: { report: rep, sigs: saved }, sigChanged: sigChanged, kind: 'finance', year: Number(year), month: Number(month), ms: Date.now() - t0 };
    }),
    saveGeneratedToDrive: safe(async function (_t, p) {
      p = p || {};
      if (!p.docx) return { success: false, message: '没有档案可以保存，请先生成。' };
      var title = cleanName(p.title || '报告'), pdf = null;
      if (p.pdf) {
        pdf = await uploadFile('meeting-docs', title + '.pdf', 'application/pdf', p.pdf);
        if (!pdf.success) return pdf;
      }
      var up = await uploadFile('meeting-docs', title + '.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', p.docx);
      if (!up.success) return up;
      return rpc('save_generated_report', { p_data: { kind: p.kind || '', year: String(p.year || ''), meetingNo: String(p.meetingNo || ''),
        month: String(p.month || ''), title: title, path: up.path, pdfPath: pdf ? pdf.path : '' } });
    }),
    exportRosterPdf: async function () {
      if (typeof window.printRosterPreview === 'function') { window.printRosterPreview(); return { success: false, message: '已打开列印画面：请在列印选项选「存成 PDF」。' }; }
      return { success: false, message: '请用「列印」按钮，再选「存成 PDF」。' };
    },

    /* ---------- 轮值表 ---------- */
    getRosterData: safe(async function () { return rpc('get_roster_data'); }),
    getRosterDraft: safe(async function (_t, id) { return rpc('get_roster_draft', { p_id: id }); }),
    saveRosterPool: safe(async function (_t, rows) { return rpc('save_roster_pool', { p_rows: rows || [] }); }),
    saveRosterDraft: safe(async function (_t, draft) { return rpc('save_roster_draft', { p_draft: draft || {} }); }),
    publishRosterDraft: safe(async function (_t, draft) { return rpc('publish_roster_draft', { p_draft: draft || {} }); }),

    /* ---------- 节目交换 ---------- */
    requestProgramSwap: safe(async function (_t, data) { return rpc('request_program_swap', { p_data: data || {} }); }),
    approveProgramSwap: safe(async function (_t, id) { return rpc('approve_program_swap', { p_id: id }); }),
    rejectProgramSwap: safe(async function (_t, id, note) { return rpc('reject_program_swap', { p_id: id, p_note: note || '' }); }),
    cancelProgramSwap: safe(async function (_t, id) { return rpc('cancel_program_swap', { p_id: id }); }),

    /* ---------- 网站设定、活动报告 ---------- */
    getSiteSettings: safe(async function () { return rpc('get_site_settings'); }),
    exportTableList: safe(async function () { return rpc('export_table_list'); }),
    exportTable: safe(async function (_t, table) { return rpc('export_table', { p_table: table }); }),
    saveSiteSettings: safe(async function (_t, data) { return rpc('save_site_settings', { p_data: data || {} }); }),
    saveActivityReport: safe(async function (_t, data) { return rpc('save_activity_report', { p_data: data || {} }); }),
    deleteActivityReport: safe(async function (_t, id) { return rpc('delete_activity_report', { p_id: id }); }),
    uploadSiteImage: safe(async function (_t, fileName, mimeType, base64Data) {
      var up = await uploadFile('site-photos', fileName, mimeType || 'image/jpeg', base64Data);
      if (!up.success) return up;
      var url = sb.storage.from('site-photos').getPublicUrl(up.path).data.publicUrl;
      return { success: true, url: url, thumb: url };
    }),

    /* ---------- 暂时的替代 ---------- */
    refreshAdminCache: async function () { return { success: true, message: '资料已同步' }; }
  };
  window.PMC_API = API;

  /* ---------- 点了 Email 里的重设密码链接回来：请对方设定新密码 ---------- */
  sb.auth.onAuthStateChange(function (event) {
    if (event === 'PASSWORD_RECOVERY') setTimeout(showNewPasswordForm, 0);
  });
  function showNewPasswordForm() {
    if (document.getElementById('pmcNewPw')) return;
    var box = document.createElement('div');
    box.id = 'pmcNewPw';
    box.setAttribute('style', 'position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:16px;');
    box.innerHTML =
      '<div style="background:#fff;color:#1E2B24;border-radius:14px;padding:20px;max-width:360px;width:100%;font:15px/1.6 system-ui,sans-serif;">' +
      '<div style="font-weight:700;font-size:17px;margin-bottom:8px;">设定新密码</div>' +
      '<p style="margin:0 0 12px;color:#66756C;font-size:13px;">请输入新密码（至少 8 个字符），设定好后用新密码登入。</p>' +
      '<input id="pmcNewPw1" type="password" autocomplete="new-password" placeholder="新密码" style="width:100%;padding:10px;margin-bottom:8px;border:1px solid #E1E7E2;border-radius:8px;font-size:15px;box-sizing:border-box;">' +
      '<input id="pmcNewPw2" type="password" autocomplete="new-password" placeholder="再输入一次" style="width:100%;padding:10px;margin-bottom:8px;border:1px solid #E1E7E2;border-radius:8px;font-size:15px;box-sizing:border-box;">' +
      '<div id="pmcNewPwMsg" style="color:#b91c1c;font-size:13px;min-height:20px;"></div>' +
      '<button id="pmcNewPwBtn" style="width:100%;padding:11px;border:0;border-radius:8px;background:#1F4D3A;color:#fff;font-size:15px;">保存新密码</button></div>';
    document.body.appendChild(box);
    document.getElementById('pmcNewPwBtn').onclick = async function () {
      var a = document.getElementById('pmcNewPw1').value, b = document.getElementById('pmcNewPw2').value;
      var msg = document.getElementById('pmcNewPwMsg');
      if (a.length < 8) { msg.textContent = '密码至少要 8 个字符。'; return; }
      if (a !== b) { msg.textContent = '两次输入的密码不一样。'; return; }
      var r = await sb.auth.updateUser({ password: a });
      if (r.error) { msg.textContent = friendly(r.error.message); return; }
      await sb.auth.signOut();
      box.remove();
      alert('新密码已设定，请用新密码登入。');
      location.href = adminUrl();
    };
  }
})();
