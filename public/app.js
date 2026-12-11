/* 匿名评审打分系统 - 前端逻辑 */
(() => {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const main = $('#main');
  const modalRoot = $('#modalRoot');

  // 沙箱 iframe 中 sessionStorage / history 可能被安全策略阻止，统一安全包装，避免初始化中断
  const memStore = Object.create(null);
  const store = {
    get(k) { try { const v = store.get(k); return v === null ? (memStore[k] || null) : v; } catch (e) { return memStore[k] || null; } },
    set(k, v) { memStore[k] = v; try { store.set(k, v); } catch (e) {} },
    remove(k) { delete memStore[k]; try { store.remove(k); } catch (e) {} }
  };
  function safeReplace(urlStr) { try { history.replaceState(null, '', urlStr); } catch (e) {} }

  // 专家端与后台端使用两个独立网址：
  //   专家端  / 或 /index.html
  //   后台端  /admin.html
  // 模式完全由页面路径决定，专家端页面不存在任何进入后台的入口。
  let pathname = '';
  try { pathname = location.pathname || ''; } catch (e) { pathname = ''; }
  const isAdminPage = /(^|\/)admin\.html?$/i.test(pathname);
  let mode = isAdminPage ? 'admin' : 'expert';
  let urlParams;
  try { urlParams = new URLSearchParams(location.search); } catch (e) { urlParams = new URLSearchParams(''); }
  const autoCode = String(urlParams.get('c') || urlParams.get('code') || '').toUpperCase();
  let adminToken = store.get('ss_admin_token') || '';
  let expertSession = parseJSON(store.get('ss_expert_session'));
  let expertDone = parseJSON(store.get('ss_expert_done'));

  let adminState = null;          // { projects: [] }
  let adminProject = null;        // 当前项目详情
  let adminTab = 'overview';
  let scoreState = null;          // 专家打分状态
  let saveTimer = null;

  function parseJSON(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } }
  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  /* ---------- 通用 UI ---------- */
  let toastTimer = null;
  function toast(msg, type) {
    const t = $('#toast');
    t.textContent = msg;
    t.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = 'toast'; }, 2600);
  }

  function openModal({ title, body, foot, onMount }) {
    modalRoot.innerHTML =
      '<div class="modal-mask" id="modalMask">' +
        '<div class="modal" role="dialog" aria-modal="true">' +
          '<div class="modal-head">' + esc(title) + '</div>' +
          '<div class="modal-body">' + body + '</div>' +
          '<div class="modal-foot">' + (foot || '') + '</div>' +
        '</div>' +
      '</div>';
    const mask = $('#modalMask');
    mask.addEventListener('click', e => { if (e.target === mask) closeModal(); });
    if (onMount) onMount($('.modal', mask));
  }
  function closeModal() { modalRoot.innerHTML = ''; }

  function confirmModal(title, message, onConfirm, danger) {
    openModal({
      title,
      body: '<p>' + message + '</p>',
      foot: '<button type="button" class="btn btn-ghost" data-act="cancel">取消</button>' +
            '<button type="button" class="btn ' + (danger ? 'btn-danger-solid' : 'btn-primary') + '" data-act="ok">确认</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const btn = $('[data-act="ok"]', modal);
          btn.disabled = true;
          try { await onConfirm(); closeModal(); }
          catch (e) { toast(e.message || '操作失败', 'err'); btn.disabled = false; }
        };
      }
    });
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta);
      }
      toast('已复制到剪贴板', 'ok');
    } catch (e) { toast('复制失败，请手动选择', 'err'); }
  }

  /* ---------- 接口 ---------- */
  // 计算 API 基础地址：优先使用后端注入的全局配置，其次用当前 origin；
  // 若以 file:// 打开则回退到默认服务地址，保证请求发往后端而非文件系统。
  function apiBase() {
    if (typeof window !== 'undefined' && window.APP_API_BASE) return window.APP_API_BASE.replace(/\/+$/, '');
    let origin = '';
    try { origin = location.origin; } catch (e) { origin = ''; }
    if (!origin || origin === 'null' || /^file:/i.test(location.protocol || '')) return 'http://localhost:3000';
    return origin;
  }
  async function api(path, opts) {
    opts = opts || {};
    const headers = { 'Content-Type': 'application/json' };
    if (opts.admin !== false && adminToken) headers['Authorization'] = 'Bearer ' + adminToken;
    let res;
    try {
      res = await fetch(apiBase() + path, {
        method: opts.method || 'GET',
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
    } catch (e) {
      throw new Error('无法连接服务器，请确认服务已启动并通过 http 地址访问');
    }
    let json;
    try { json = await res.json(); } catch (e) { throw new Error('服务器返回异常'); }
    if (!json.ok) throw new Error(json.error || '请求失败');
    return json.data;
  }

  function render() {
    main.className = 'main ' + mode + '-mode';
    if (mode === 'expert') renderExpert();
    else renderAdmin();
  }

  /* =================== 专家端 =================== */
  function renderExpert() {
    if (expertDone) { renderExpertDone(); return; }
    if (!expertSession) { renderExpertLogin(); return; }
    renderScoring();
  }

  function renderExpertLogin() {
    main.innerHTML =
      '<div class="hero">' +
        '<div class="hero-icon">评</div>' +
        '<h1>评审专家登录</h1>' +
        '<p>输入主办方分发的评审码，进入打分</p>' +
      '</div>' +
      '<div class="card">' +
        '<div class="field">' +
          '<label class="label" for="codeInput">评审码（6 位）</label>' +
          '<input id="codeInput" class="input center" maxlength="6" placeholder="------" autocomplete="off" spellcheck="false">' +
          '<div class="hint">评审码即您的匿名身份，请勿告知其他专家</div>' +
        '</div>' +
        '<button id="loginBtn" class="btn btn-primary btn-block btn-lg">进入打分</button>' +
      '</div>' +
      '<div class="notice"><span class="i">🔒</span><span>除您本人外，任何其他专家都无法看到您的登录与打分情况。所有评分数据由系统统一汇总。</span></div>';

    const input = $('#codeInput');
    input.addEventListener('input', () => { input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
    input.addEventListener('keydown', e => { if (e.key === 'Enter') doExpertLogin(); });
    $('#loginBtn').onclick = doExpertLogin;
    setTimeout(() => input.focus(), 80);
  }

  async function doExpertLogin() {
    const code = $('#codeInput').value.trim().toUpperCase();
    if (code.length !== 6) return toast('请输入 6 位评审码', 'err');
    const btn = $('#loginBtn'); btn.disabled = true; btn.textContent = '验证中…';
    try {
      const data = await api('/api/expert/login', { method: 'POST', body: { token: code }, admin: false });
      expertSession = { token: data.token, alias: data.alias, projectName: data.projectName, projectId: data.projectId };
      store.set('ss_expert_session', JSON.stringify(expertSession));
      scoreState = {
        token: data.token, min: data.scoreMin, max: data.scoreMax,
        projectName: data.projectName, candidates: data.candidates,
        scores: data.myScores || {}
      };
      renderScoring();
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; btn.textContent = '进入打分'; }
  }

  function renderScoring() {
    if (!scoreState) {
      // 刷新后从 session 恢复，需要重新拉取数据
      loadExpertSession().then(() => { if (scoreState) renderScoring(); });
      main.innerHTML = '<div class="empty">正在恢复打分数据…</div>';
      return;
    }
    const s = scoreState;
    const scored = s.candidates.filter(c => typeof s.scores[c.id] === 'number').length;
    const pct = s.candidates.length ? Math.round(scored / s.candidates.length * 100) : 0;

    main.innerHTML =
      '<div class="card tight">' +
        '<div class="card-head">' +
          '<div><div class="card-title">' + esc(s.projectName) + '</div>' +
          '<div class="card-sub">评审码 ' + esc(s.token) + ' · 匿名评分</div></div>' +
          '<span class="badge indigo">打分中</span>' +
        '</div>' +
        '<div class="progress-wrap">' +
          '<div class="progress-top"><span>评分进度</span><span><b>' + scored + '</b> / ' + s.candidates.length + ' 位</span></div>' +
          '<div class="progress-bar"><div class="progress-fill" id="pFill" style="width:' + pct + '%"></div></div>' +
        '</div>' +
      '</div>' +
      '<div id="candList"></div>' +
      '<div class="submit-bar">' +
        '<button id="submitBtn" class="btn btn-primary btn-block btn-lg"' + (scored < s.candidates.length ? ' disabled' : '') + '>确认提交评分</button>' +
        '<div class="submit-note" id="submitNote">' +
          (scored < s.candidates.length ? '请为全部 ' + s.candidates.length + ' 位候选人评分后提交' : '提交后将被锁定，不可再次进入或修改') +
        '</div>' +
      '</div>';

    const list = $('#candList');
    s.candidates.forEach(c => {
      const val = s.scores[c.id];
      const div = document.createElement('div');
      div.className = 'candidate' + (typeof val === 'number' ? ' saved' : '');
      div.dataset.id = c.id;
      div.innerHTML =
        '<div class="candidate-top">' +
          '<div class="cand-no">' + esc(c.number) + '</div>' +
          '<div class="cand-info"><div class="cand-name">' + esc(c.name) + '</div>' +
          (c.note ? '<div class="cand-note">' + esc(c.note) + '</div>' : '') + '</div>' +
          '<div class="cand-score-box"><div class="cand-score-num' + (typeof val !== 'number' ? ' empty' : '') + '" data-view="' + c.id + '">' +
          (typeof val === 'number' ? esc(val) : '—') + '</div><div class="cand-score-unit">分</div></div>' +
        '</div>' +
        '<div class="score-control">' +
          '<input type="range" data-range="' + c.id + '" min="' + s.min + '" max="' + s.max + '" step="1" value="' + (typeof val === 'number' ? val : s.min) + '">' +
          '<input type="number" class="score-num-input" data-num="' + c.id + '" min="' + s.min + '" max="' + s.max + '" step="1" placeholder="—" value="' + (typeof val === 'number' ? val : '') + '">' +
        '</div>' +
        '<div class="score-meta"><span>最低 ' + s.min + ' 分</span><span data-state="' + c.id + '">' + (typeof val === 'number' ? '已记录' : '未评分') + '</span><span>最高 ' + s.max + ' 分</span></div>';
      list.appendChild(div);
    });

    list.addEventListener('input', onScoreInput);
    $('#submitBtn').onclick = () => {
      confirmModal(
        '确认提交评分？',
        '提交后您的评分将被<strong>永久锁定</strong>，无法重新进入或修改。请确认所有分数无误。',
        doExpertSubmit, true
      );
    };
  }

  async function loadExpertSession() {
    try {
      const data = await api('/api/expert/login', { method: 'POST', body: { token: expertSession.token }, admin: false });
      scoreState = {
        token: data.token, min: data.scoreMin, max: data.scoreMax,
        projectName: data.projectName, candidates: data.candidates, scores: data.myScores || {}
      };
    } catch (e) { toast(e.message, 'err'); }
  }

  function onScoreInput(e) {
    const t = e.target;
    let cid = null, val = null;
    if (t.dataset.range) {
      cid = t.dataset.range; val = Number(t.value);
      const num = main.querySelector('[data-num="' + cid + '"]');
      if (num) num.value = val;
    } else if (t.dataset.num) {
      cid = t.dataset.num; val = Number(t.value);
      const range = main.querySelector('[data-range="' + cid + '"]');
      if (range && !Number.isNaN(val)) range.value = val;
    }
    if (!cid) return;
    const s = scoreState;
    if (val === '' || Number.isNaN(val)) {
      delete s.scores[cid];
    } else {
      val = Math.max(s.min, Math.min(s.max, val));
      s.scores[cid] = val;
    }
    const view = main.querySelector('[data-view="' + cid + '"]');
    if (view) {
      const has = typeof s.scores[cid] === 'number';
      view.textContent = has ? s.scores[cid] : '—';
      view.classList.toggle('empty', !has);
    }
    const st = main.querySelector('[data-state="' + cid + '"]');
    if (st) st.textContent = typeof s.scores[cid] === 'number' ? '待保存…' : '未评分';
    const card = main.querySelector('.candidate[data-id="' + cid + '"]');
    if (card) card.classList.toggle('saved', typeof s.scores[cid] === 'number');

    const scored = s.candidates.filter(c => typeof s.scores[c.id] === 'number').length;
    const fill = $('#pFill'); if (fill) fill.style.width = (s.candidates.length ? scored / s.candidates.length * 100 : 0) + '%';
    const btn = $('#submitBtn'); if (btn) btn.disabled = scored < s.candidates.length;
    const note = $('#submitNote');
    if (note) note.textContent = scored < s.candidates.length ? '请为全部 ' + s.candidates.length + ' 位候选人评分后提交' : '提交后将被锁定，不可再次进入或修改';

    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraft, 450);
  }

  async function saveDraft() {
    if (!scoreState || !scoreState.token) return;
    try {
      await api('/api/expert/scores', { method: 'POST', body: { token: scoreState.token, scores: scoreState.scores }, admin: false });
      scoreState.candidates.forEach(c => {
        const st = main.querySelector('[data-state="' + c.id + '"]');
        if (st) st.textContent = typeof scoreState.scores[c.id] === 'number' ? '已保存' : '未评分';
      });
    } catch (e) { toast('草稿保存失败：' + e.message, 'err'); }
  }

  async function doExpertSubmit() {
    const btn = $('#submitBtn'); if (btn) btn.disabled = true;
    clearTimeout(saveTimer);
    try {
      await saveDraft();
      await api('/api/expert/submit', { method: 'POST', body: { token: scoreState.token }, admin: false });
      expertDone = { token: scoreState.token, projectName: scoreState.projectName };
      store.set('ss_expert_done', JSON.stringify(expertDone));
      store.remove('ss_expert_session');
      expertSession = null; scoreState = null;
      renderExpertDone();
    } catch (e) {
      toast(e.message, 'err');
      if (btn) btn.disabled = false;
    }
  }

  function renderExpertDone() {
    main.innerHTML =
      '<div class="card">' +
        '<div class="success-box">' +
          '<div class="success-icon">✓</div>' +
          '<h2>评分提交成功</h2>' +
          '<p>' + esc(expertDone.projectName) + ' 的评分已提交</p>' +
          '<p>评审码 ' + esc(expertDone.token) + '</p>' +
        '</div>' +
        '<div class="warn-box" style="margin-top:8px">评分已永久锁定：您无法重新进入打分页面，也无法修改或再次确认。感谢您的评审。</div>' +
        '<button id="exitExpert" class="btn btn-ghost btn-block" style="margin-top:16px">退出登录</button>' +
      '</div>';
    $('#exitExpert').onclick = () => {
      expertDone = null; store.remove('ss_expert_done'); renderExpertLogin();
    };
  }

  /* =================== 管理后台 =================== */
  function renderAdmin() {
    if (!adminToken) { renderAdminLogin(); return; }
    if (adminProject) { renderAdminProject(); return; }
    renderAdminDashboard();
  }

  function renderAdminLogin() {
    main.innerHTML =
      '<div class="admin-header"><div><h1>后台管理</h1><p>项目管理 · 评审码分发 · 数据汇总排名</p></div></div>' +
      '<div class="card" style="max-width:420px;margin:40px auto">' +
        '<div class="field">' +
          '<label class="label" for="adPwd">管理密码</label>' +
          '<input id="adPwd" class="input" type="password" placeholder="请输入管理密码" autocomplete="current-password">' +
          '<div class="hint">默认密码 admin123，部署时可通过环境变量修改</div>' +
        '</div>' +
        '<button id="adLogin" class="btn btn-primary btn-block btn-lg">进入后台</button>' +
      '</div>';
    const input = $('#adPwd');
    input.addEventListener('keydown', e => { if (e.key === 'Enter') doAdminLogin(); });
    $('#adLogin').onclick = doAdminLogin;
    setTimeout(() => input.focus(), 80);
  }

  async function doAdminLogin() {
    const pwd = $('#adPwd').value;
    if (!pwd) return toast('请输入管理密码', 'err');
    const btn = $('#adLogin'); btn.disabled = true; btn.textContent = '登录中…';
    try {
      const data = await api('/api/admin/login', { method: 'POST', body: { password: pwd }, admin: false });
      adminToken = data.token;
      store.set('ss_admin_token', adminToken);
      renderAdminDashboard();
    } catch (e) { toast(e.message, 'err'); btn.disabled = false; btn.textContent = '进入后台'; }
  }

  async function renderAdminDashboard() {
    main.innerHTML = '<div class="empty">正在加载…</div>';
    try {
      adminState = await api('/api/admin/state');
      const ps = adminState.projects;
      const totalExperts = ps.reduce((a, p) => a + p.expertCount, 0);
      const totalSubmitted = ps.reduce((a, p) => a + p.submittedCount, 0);
      const active = ps.filter(p => p.status === 'active').length;

      main.innerHTML =
        '<div class="admin-header">' +
          '<div><h1>评审项目管理</h1><p>共 ' + ps.length + ' 个项目，数据仅管理员可见</p></div>' +
          '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
            '<button id="newProj" class="btn btn-primary">+ 新建项目</button>' +
            '<button id="baseUrlBtn" class="btn btn-ghost">访问地址</button>' +
            '<button id="pwdBtn" class="btn btn-ghost">修改密码</button>' +
            '<button id="logoutAdmin" class="btn btn-ghost">退出登录</button>' +
          '</div>' +
        '</div>' +
        '<div class="stats-grid">' +
          statCard('项目总数', ps.length, '📁') +
          statCard('进行中', active, '🟢') +
          statCard('评审专家', totalExperts, '👥') +
          statCard('已提交', totalSubmitted, '✅') +
        '</div>' +
        '<div id="projectGrid" class="project-grid"></div>';

      const grid = $('#projectGrid');
      if (!ps.length) {
        grid.innerHTML = '<div class="empty" style="grid-column:1/-1"><span class="big">📋</span>还没有项目，点击「新建项目」开始</div>';
      } else {
        ps.forEach(p => {
          const pct = p.expertCount ? Math.round(p.submittedCount / p.expertCount * 100) : 0;
          const card = document.createElement('div');
          card.className = 'project-card';
          card.innerHTML =
            '<div>' +
              '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center">' +
                '<h3>' + esc(p.name) + '</h3>' +
                '<span class="badge ' + (p.status === 'active' ? 'green' : 'gray') + '">' + (p.status === 'active' ? '进行中' : '已结束') + '</span>' +
              '</div>' +
              '<div class="meta">' + (p.description ? esc(p.description) + ' · ' : '') + p.candidateCount + ' 位候选人 · 分值 ' + p.scoreMin + '–' + p.scoreMax + '</div>' +
              '<div class="meta">评审提交 ' + p.submittedCount + ' / ' + p.expertCount + '（' + pct + '%）· ' + fmtTime(p.createdAt) + '创建</div>' +
              '<div class="progress-mini"><div style="width:' + pct + '%"></div></div>' +
            '</div>' +
            '<div class="project-actions">' +
              '<button class="btn btn-primary btn-sm" data-open="' + p.id + '">管理 / 查看排名</button>' +
              '<button class="btn btn-ghost btn-sm" data-edit="' + p.id + '">设置</button>' +
              '<button class="btn btn-danger btn-sm" data-del="' + p.id + '">删除</button>' +
            '</div>';
          grid.appendChild(card);
        });
        grid.addEventListener('click', e => {
          const open = e.target.closest('[data-open]');
          const edit = e.target.closest('[data-edit]');
          const del = e.target.closest('[data-del]');
          if (open) openProject(open.dataset.open);
          if (edit) editProjectModal(edit.dataset.edit);
          if (del) {
            const p = ps.find(x => x.id === del.dataset.del);
            confirmModal('删除项目', '确定删除「' + esc(p.name) + '」？该项目所有候选人、评审码与评分数据将一并删除，且不可恢复。',
              async () => { await api('/api/admin/projects/' + del.dataset.del, { method: 'DELETE' }); toast('已删除', 'ok'); renderAdminDashboard(); }, true);
          }
        });
      }
      $('#newProj').onclick = newProjectModal;
      $('#pwdBtn').onclick = changePasswordModal;
      $('#baseUrlBtn').onclick = baseUrlModal;
      $('#logoutAdmin').onclick = () => {
        adminToken = ''; adminProject = null;
        store.remove('ss_admin_token');
        renderAdminLogin();
      };
    } catch (e) {
      if (e.message.includes('身份')) { adminToken = ''; store.remove('ss_admin_token'); renderAdminLogin(); }
      else main.innerHTML = '<div class="empty">加载失败：' + esc(e.message) + '</div>';
    }
  }

  function statCard(label, value, icon) {
    return '<div class="stat"><span class="stat-icon">' + icon + '</span><div class="stat-label">' + label + '</div><div class="stat-value">' + value + '</div></div>';
  }

  function newProjectModal() {
    openModal({
      title: '新建打分项目',
      body:
        '<div class="field"><label class="label">项目名称 *</label><input id="npName" class="input" placeholder="例如：2026 创新创业大赛"></div>' +
        '<div class="field"><label class="label">项目说明</label><input id="npDesc" class="input" placeholder="选填"></div>' +
        '<div class="row">' +
          '<div class="field"><label class="label">最低分</label><input id="npMin" class="input" type="number" value="0"></div>' +
          '<div class="field"><label class="label">最高分</label><input id="npMax" class="input" type="number" value="100"></div>' +
        '</div>',
      foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">创建项目</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const btn = $('[data-act="ok"]', modal); btn.disabled = true;
          try {
            await api('/api/admin/projects', {
              method: 'POST',
              body: { name: $('#npName', modal).value, description: $('#npDesc', modal).value, scoreMin: Number($('#npMin', modal).value), scoreMax: Number($('#npMax', modal).value) }
            });
            closeModal(); toast('项目已创建', 'ok'); renderAdminDashboard();
          } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        };
      }
    });
  }

  function changePasswordModal() {
    openModal({
      title: '修改管理密码',
      body:
        '<div class="field"><label class="label">当前密码</label><input id="opwd" class="input" type="password" autocomplete="current-password"></div>' +
        '<div class="field"><label class="label">新密码（4–64 位）</label><input id="npwd" class="input" type="password" autocomplete="new-password"></div>' +
        '<div class="field"><label class="label">确认新密码</label><input id="cpwd" class="input" type="password" autocomplete="new-password"></div>' +
        '<div class="hint">密码修改后立即生效，下次登录请使用新密码。</div>',
      foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">确认修改</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const oldPassword = $('#opwd', modal).value;
          const newPassword = $('#npwd', modal).value;
          if (newPassword !== $('#cpwd', modal).value) return toast('两次输入的新密码不一致', 'err');
          const btn = $('[data-act="ok"]', modal); btn.disabled = true;
          try {
            await api('/api/admin/password', { method: 'POST', body: { oldPassword, newPassword } });
            closeModal(); toast('管理密码已修改', 'ok');
          } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        };
      }
    });
  }

  function baseUrlModal() {
    const cur = (adminState && adminState.settings && adminState.settings.baseUrl) || '';
    openModal({
      title: '二维码访问地址',
      body:
        '<div class="hint" style="margin-bottom:12px">设置专家扫码后访问的地址。本机测试可留空（自动使用当前地址）；若专家通过手机或其他电脑访问，请填写服务器可访问的地址，例如 <b>http://192.168.1.10:3000</b> 或部署域名。</div>' +
        '<div class="field"><label class="label">访问地址（留空则使用当前地址）</label><input id="baseUrlInput" class="input" value="' + esc(cur) + '" placeholder="http://192.168.1.10:3000"></div>',
      foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">保存</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const btn = $('[data-act="ok"]', modal); btn.disabled = true;
          try {
            const data = await api('/api/admin/settings', { method: 'PATCH', body: { baseUrl: $('#baseUrlInput', modal).value } });
            adminState.settings.baseUrl = data.baseUrl;
            closeModal(); toast('访问地址已保存', 'ok');
          } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        };
      }
    });
  }

  function editProjectModal(pid) {
    const p = adminState.projects.find(x => x.id === pid);
    if (!p) return;
    openModal({
      title: '项目设置',
      body:
        '<div class="field"><label class="label">项目名称</label><input id="epName" class="input" value="' + esc(p.name) + '"></div>' +
        '<div class="field"><label class="label">项目说明</label><input id="epDesc" class="input" value="' + esc(p.description) + '"></div>' +
        '<div class="row">' +
          '<div class="field"><label class="label">最低分</label><input id="epMin" class="input" type="number" value="' + p.scoreMin + '"></div>' +
          '<div class="field"><label class="label">最高分</label><input id="epMax" class="input" type="number" value="' + p.scoreMax + '"></div>' +
        '</div>' +
        '<div class="field"><label class="label">项目状态</label><select id="epStatus" class="select"><option value="active"' + (p.status === 'active' ? ' selected' : '') + '>进行中</option><option value="closed"' + (p.status === 'closed' ? ' selected' : '') + '>已结束</option></select></div>',
      foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">保存</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const btn = $('[data-act="ok"]', modal); btn.disabled = true;
          try {
            await api('/api/admin/projects/' + pid, { method: 'PATCH', body: {
              name: $('#epName', modal).value, description: $('#epDesc', modal).value,
              scoreMin: Number($('#epMin', modal).value), scoreMax: Number($('#epMax', modal).value),
              status: $('#epStatus', modal).value
            }});
            closeModal(); toast('已保存', 'ok'); renderAdminDashboard();
          } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        };
      }
    });
  }

  async function openProject(pid) {
    adminProject = { id: pid };
    adminTab = 'overview';
    await loadAdminProject();
  }

  async function loadAdminProject() {
    main.innerHTML = '<div class="empty">正在加载项目数据…</div>';
    try {
      const pid = adminProject.id;
      const details = await api('/api/admin/projects/' + pid + '/details');
      // details 接口返回 { project, candidates, experts, results }，不含顶层 id；
      // 必须保留项目 id，否则后续候选人/评审码/导出接口会拼成 /undefined/ 导致「项目不存在」。
      details.id = pid;
      adminProject = details;
      renderAdminProject();
    } catch (e) {
      toast(e.message, 'err'); adminProject = null; renderAdminDashboard();
    }
  }

  function renderAdminProject() {
    const p = adminProject.project;
    const tabs = [
      ['overview', '概览'], ['candidates', '候选人'], ['experts', '评审码'], ['results', '排名结果']
    ];
    main.innerHTML =
      '<div class="admin-header">' +
        '<div><h1>' + esc(p.name) + ' <span class="badge ' + (p.status === 'active' ? 'green' : 'gray') + '">' + (p.status === 'active' ? '进行中' : '已结束') + '</span></h1>' +
        '<p>' + esc(p.description || '暂无说明') + ' · 分值 ' + p.scoreMin + '–' + p.scoreMax + '</p></div>' +
        '<button id="backList" class="btn btn-ghost">← 项目列表</button>' +
      '</div>' +
      '<div class="tabs">' + tabs.map(t =>
        '<button class="tab' + (adminTab === t[0] ? ' active' : '') + '" data-tab="' + t[0] + '">' + t[1] + '</button>'
      ).join('') + '</div>' +
      '<div id="tabContent"></div>';

    $('.tabs').addEventListener('click', e => {
      const b = e.target.closest('[data-tab]');
      if (b) { adminTab = b.dataset.tab; renderAdminProject(); }
    });
    $('#backList').onclick = () => { adminProject = null; renderAdminDashboard(); };

    if (adminTab === 'overview') renderTabOverview();
    else if (adminTab === 'candidates') renderTabCandidates();
    else if (adminTab === 'experts') renderTabExperts();
    else renderTabResults();
  }

  function renderTabOverview() {
    const p = adminProject.project;
    const pct = p.expertCount ? Math.round(p.submittedCount / p.expertCount * 100) : 0;
    $('#tabContent').innerHTML =
      '<div class="stats-grid">' +
        statCard('候选人', p.candidateCount, '🧑‍🎓') +
        statCard('评审专家', p.expertCount, '👥') +
        statCard('已登录', p.loggedInCount, '🔑') +
        statCard('已提交', p.submittedCount, '✅') +
      '</div>' +
      '<div class="card">' +
        '<div class="card-head"><h2 class="card-title">评审进度</h2><span class="badge indigo">' + pct + '%</span></div>' +
        '<div class="progress-bar"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
        '<div class="hint" style="margin-top:12px">共 ' + p.expertCount + ' 位专家，' + p.loggedInCount + ' 位已登录，' + p.submittedCount + ' 位已提交评分。仅管理员可查看此信息。</div>' +
        '<div style="margin-top:16px;display:flex;gap:8px;flex-wrap:wrap">' +
          '<button class="btn btn-soft" id="goCand">管理候选人</button>' +
          '<button class="btn btn-soft" id="goExp">分发评审码</button>' +
          '<button class="btn btn-ghost" id="expCSV">导出结果 CSV</button>' +
        '</div>' +
      '</div>' +
      '<div class="notice"><span class="i">🔒</span><span>专家之间互相匿名：每位专家只能看到自己的登录与打分状态，无法查看其他专家的任何信息。评分一经提交即永久锁定。</span></div>';
    $('#goCand').onclick = () => { adminTab = 'candidates'; renderAdminProject(); };
    $('#goExp').onclick = () => { adminTab = 'experts'; renderAdminProject(); };
    $('#expCSV').onclick = downloadCSV;
  }

  function renderTabCandidates() {
    const list = adminProject.candidates;
    let html =
      '<div class="card">' +
        '<div class="card-head"><h2 class="card-title">候选人名单（' + list.length + '）</h2>' +
        '<button class="btn btn-primary btn-sm" id="addCand">+ 添加候选人</button></div>' +
        (list.length ? '' : '<div class="empty">暂无候选人</div>');
    list.forEach(c => {
      html +=
        '<div class="list-item">' +
          '<div class="cand-no">' + esc(c.number) + '</div>' +
          '<div class="grow"><div class="name">' + esc(c.name) + '</div>' + (c.note ? '<div class="sub">' + esc(c.note) + '</div>' : '') + '</div>' +
          '<button class="btn btn-danger btn-sm" data-del-cand="' + c.id + '">删除</button>' +
        '</div>';
    });
    html += '</div>';
    $('#tabContent').innerHTML = html;

    $('#addCand').onclick = () => {
      openModal({
        title: '添加候选人',
        body:
          '<div class="hint" style="margin-bottom:10px">每行一位，格式：<b>姓名</b> 或 <b>编号,姓名,备注</b>。可一次粘贴多位。</div>' +
          '<textarea id="candBatch" class="textarea" placeholder="张三&#10;002,李四,创意组&#10;003,王五"></textarea>',
        foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">添加</button>',
        onMount(modal) {
          $('[data-act="cancel"]', modal).onclick = closeModal;
          $('[data-act="ok"]', modal).onclick = async () => {
            const lines = $('#candBatch', modal).value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
            if (!lines.length) return toast('请至少填写一位候选人', 'err');
            const candidates = lines.map(line => {
              const parts = line.split(/[,，\t]/).map(x => x.trim()).filter(x => x !== '');
              if (parts.length >= 2) return { number: parts[0], name: parts[1], note: parts.slice(2).join(' ') };
              return { name: parts[0] };
            });
            const btn = $('[data-act="ok"]', modal); btn.disabled = true;
            try {
              await api('/api/admin/projects/' + adminProject.id + '/candidates', { method: 'POST', body: { candidates } });
              closeModal(); toast('已添加 ' + candidates.length + ' 位', 'ok'); loadAdminProject();
            } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
          };
        }
      });
    };

    $('#tabContent').addEventListener('click', e => {
      const b = e.target.closest('[data-del-cand]');
      if (!b) return;
      const c = list.find(x => x.id === b.dataset.delCand);
      confirmModal('删除候选人', '确定删除「' + esc(c.name) + '」？该候选人的所有评分也会一并移除。',
        async () => { await api('/api/admin/candidates/' + c.id, { method: 'DELETE' }); toast('已删除', 'ok'); loadAdminProject(); }, true);
    });
  }

  function renderTabExperts() {
    const { experts, project } = adminProject;
    let html =
      '<div class="card">' +
        '<div class="card-head"><h2 class="card-title">评审码管理（' + experts.length + '）</h2>' +
        '<div style="display:flex;gap:6px;flex-wrap:wrap">' +
          '<button class="btn btn-primary btn-sm" id="genTokens">+ 设置专家/登录码</button>' +
          '<button class="btn btn-ghost btn-sm" id="batchQR">批量二维码</button>' +
          '<button class="btn btn-ghost btn-sm" id="entryQR">入口二维码</button>' +
        '</div></div>' +
        '<div class="hint" style="margin-bottom:12px">设置专家数量并为每人指定登录码，或随机生成。专家凭登录码匿名进入；提交后永久锁定。可为每位专家生成专属二维码，扫码直接进入。只有管理员能看到全部状态。</div>';
    if (!experts.length) html += '<div class="empty">尚未生成评审码</div>';
    experts.forEach(e => {
      const badge = e.submitted ? '<span class="badge green">已提交</span>'
        : e.loggedIn ? '<span class="badge amber">打分中</span>' : '<span class="badge gray">未登录</span>';
      html +=
        '<div class="list-item">' +
          '<span class="token">' + esc(e.token) + '</span>' +
          '<span class="grow sub">' + (e.submitted ? '提交于 ' + fmtTime(e.submitAt) : e.loggedIn ? '登录于 ' + fmtTime(e.loginAt) : '待分发') + ' · 已评 ' + e.scoreCount + ' 项</span>' +
          badge +
          '<button class="btn btn-ghost btn-sm" data-qr="' + esc(e.token) + '">二维码</button>' +
          '<button class="btn btn-ghost btn-sm" data-copy="' + esc(e.token) + '">复制</button>' +
          (e.submitted ? '' :
            '<button class="btn btn-ghost btn-sm" data-edit-exp="' + esc(e.token) + '">改码</button>' +
            '<button class="btn btn-danger btn-sm" data-del-exp="' + esc(e.token) + '">删除</button>') +
        '</div>';
    });
    html += '</div>';
    $('#tabContent').innerHTML = html;

    $('#genTokens').onclick = () => {
      openModal({
        title: '设置评审专家与登录码',
        body:
          '<div class="mode-radio">' +
            '<label><input type="radio" name="genMode" value="auto" checked> 随机生成</label>' +
            '<label><input type="radio" name="genMode" value="custom"> 自定义登录码</label>' +
          '</div>' +
          '<div class="field"><label class="label">评审专家数量（1–200）</label>' +
            '<input id="genCount" class="input" type="number" value="5" min="1" max="200"></div>' +
          '<div id="customArea" style="display:none">' +
            '<div class="hint" style="margin-bottom:10px">为每位专家逐位指定登录码（4–16 位字母或数字，全局唯一）。修改数量后请重新生成填写框。</div>' +
            '<div id="tokenFields"></div>' +
            '<div class="btn-row"><button class="btn btn-ghost btn-sm" id="fillRandom">未填项填入随机码</button></div>' +
          '</div>' +
          '<div id="autoHint" class="hint">系统将随机生成 6 位登录码，创建后也可逐位修改。</div>',
        foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">确认创建</button>',
        onMount(modal) {
          const countInput = $('#genCount', modal);
          function buildFields() {
            const n = Math.max(1, Math.min(200, Number(countInput.value) || 1));
            let html = '';
            for (let i = 1; i <= n; i++) {
              html += '<div class="token-field-row"><label>专家 ' + i + '</label>' +
                      '<input class="input token-input" maxlength="16" placeholder="例如 EXP001" autocomplete="off"></div>';
            }
            $('#tokenFields', modal).innerHTML = html;
          }
          function refreshMode() {
            const isCustom = $('input[name=genMode]:checked', modal).value === 'custom';
            $('#customArea', modal).style.display = isCustom ? '' : 'none';
            $('#autoHint', modal).style.display = isCustom ? 'none' : '';
            if (isCustom) buildFields();
          }
          modal.querySelectorAll('input[name=genMode]').forEach(function (r) { r.onchange = refreshMode; });
          countInput.onchange = function () {
            if ($('input[name=genMode]:checked', modal).value === 'custom') buildFields();
          };
          $('#fillRandom', modal).onclick = function () {
            $('#tokenFields', modal).querySelectorAll('.token-input').forEach(function (inp) {
              if (!inp.value.trim()) {
                const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
                let t = '';
                for (let i = 0; i < 6; i++) t += chars[Math.floor(Math.random() * chars.length)];
                inp.value = t;
              }
            });
          };
          refreshMode();
          $('[data-act="cancel"]', modal).onclick = closeModal;
          $('[data-act="ok"]', modal).onclick = async () => {
            const isCustom = $('input[name=genMode]:checked', modal).value === 'custom';
            let payload;
            if (isCustom) {
              const tokens = Array.from($('#tokenFields', modal).querySelectorAll('.token-input'))
                .map(function (inp) { return inp.value.trim().toUpperCase(); }).filter(Boolean);
              if (!tokens.length) return toast('请至少填写一个登录码', 'err');
              payload = { tokens: tokens };
            } else {
              payload = { count: Number(countInput.value) || 1 };
            }
            const btn = $('[data-act="ok"]', modal); btn.disabled = true;
            try {
              const data = await api('/api/admin/projects/' + adminProject.id + '/experts', { method: 'POST', body: payload });
              const tokens = data.created.map(function (x) { return x.token; }).join('\n');
              openModal({
                title: '评审专家已创建（' + data.created.length + ' 位）',
                body: '<div class="hint" style="margin-bottom:10px">请分发登录码，每位专家仅可使用一次。也可点击「二维码」生成扫码入口。</div>' +
                      '<textarea class="textarea" id="tokenArea" readonly style="height:180px">' + esc(tokens) + '</textarea>',
                foot: '<button class="btn btn-ghost" data-act="copy">全部复制</button><button class="btn btn-primary" data-act="done">完成</button>',
                onMount(m2) {
                  $('[data-act="copy"]', m2).onclick = () => copyText($('#tokenArea', m2).value);
                  $('[data-act="done"]', m2).onclick = () => { closeModal(); loadAdminProject(); };
                }
              });
            } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
          };
        }
      });
    };

    $('#batchQR').onclick = () => showBatchQR(experts);
    $('#entryQR').onclick = () => showEntryQR();

    $('#tabContent').addEventListener('click', e => {
      const copy = e.target.closest('[data-copy]');
      const qr = e.target.closest('[data-qr]');
      const edit = e.target.closest('[data-edit-exp]');
      const del = e.target.closest('[data-del-exp]');
      if (copy) copyText(copy.dataset.copy);
      if (qr) showTokenQR(qr.dataset.qr);
      if (edit) changeTokenModal(edit.dataset.editExp);
      if (del) {
        confirmModal('删除评审码', '确定删除评审码「' + del.dataset.delExp + '」？其未提交的评分将被清除。',
          async () => { await api('/api/admin/experts/' + encodeURIComponent(del.dataset.delExp), { method: 'DELETE' }); toast('已删除', 'ok'); loadAdminProject(); }, true);
      }
    });
  }

  function qrBase() {
    const configured = (adminState && adminState.settings && adminState.settings.baseUrl) || '';
    let origin = '';
    try { origin = location.origin; } catch (e) { origin = ''; }
    if (!origin || origin === 'null') {
      try { origin = location.protocol + '//' + location.host; } catch (e) { origin = ''; }
    }
    return (configured || origin || '').replace(/\/+$/, '');
  }

  function downloadQR(url, name) {
    const a = document.createElement('a');
    a.href = QRCode.toDataURL(url, { scale: 8, quiet: 4 });
    a.download = '二维码-' + name + '.png';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    toast('二维码已下载', 'ok');
  }

  function showTokenQR(token) {
    const url = qrBase() + '/?c=' + encodeURIComponent(token);
    openModal({
      title: '专家扫码入口 · ' + token,
      body:
        '<div class="qr-box"><canvas id="qrCanvas"></canvas></div>' +
        '<div class="qr-url">' + esc(url) + '</div>' +
        '<div class="hint" style="margin-top:8px">专家扫码后直接进入打分页面，无需手动输入登录码。已提交的登录码扫码会提示无法进入。</div>',
      foot: '<button class="btn btn-ghost" data-act="copy">复制链接</button><button class="btn btn-primary" data-act="dl">下载二维码</button>',
      onMount(modal) {
        QRCode.drawCanvas($('#qrCanvas', modal), url, { scale: 8, displaySize: 240, quiet: 4 });
        $('[data-act="copy"]', modal).onclick = () => copyText(url);
        $('[data-act="dl"]', modal).onclick = () => downloadQR(url, token);
      }
    });
  }

  function showBatchQR(experts) {
    if (!experts.length) return toast('请先创建评审专家', 'err');
    let grid = '<div class="qr-grid">';
    experts.forEach(function (e) {
      grid += '<div class="qr-item"><canvas data-qrcanvas="' + esc(e.token) + '"></canvas>' +
              '<span class="token">' + esc(e.token) + '</span>' +
              '<button class="btn btn-ghost btn-sm" data-save-qr="' + esc(e.token) + '" style="margin-top:8px">下载</button></div>';
    });
    grid += '</div>';
    openModal({
      title: '批量二维码（' + experts.length + ' 位）',
      body: grid + '<div class="hint" style="margin-top:10px">扫码直接进入对应专家的打分页面。请确保「访问地址」已设置为专家可访问的地址。</div>',
      foot: '<button class="btn btn-primary" data-act="done">完成</button>',
      onMount(modal) {
        experts.forEach(function (e) {
          const url = qrBase() + '/?c=' + encodeURIComponent(e.token);
          const canvas = modal.querySelector('[data-qrcanvas="' + e.token + '"]');
          if (canvas) QRCode.drawCanvas(canvas, url, { scale: 5, displaySize: 120, quiet: 3 });
        });
        modal.addEventListener('click', function (ev) {
          const b = ev.target.closest('[data-save-qr]');
          if (!b) return;
          downloadQR(qrBase() + '/?c=' + encodeURIComponent(b.dataset.saveQr), b.dataset.saveQr);
        });
        $('[data-act="done"]', modal).onclick = closeModal;
      }
    });
  }

  function showEntryQR() {
    const url = qrBase() + '/';
    openModal({
      title: '专家端入口二维码',
      body: '<div class="qr-box"><canvas id="qrCanvas"></canvas></div>' +
            '<div class="qr-url">' + esc(url) + '</div>' +
            '<div class="hint" style="margin-top:8px">扫码进入专家端登录页，专家需自行输入登录码。适合统一入口展示。</div>',
      foot: '<button class="btn btn-ghost" data-act="copy">复制链接</button><button class="btn btn-primary" data-act="dl">下载二维码</button>',
      onMount(modal) {
        QRCode.drawCanvas($('#qrCanvas', modal), url, { scale: 8, displaySize: 240, quiet: 4 });
        $('[data-act="copy"]', modal).onclick = () => copyText(url);
        $('[data-act="dl"]', modal).onclick = () => downloadQR(url, '专家端入口');
      }
    });
  }

  function changeTokenModal(oldToken) {
    openModal({
      title: '修改登录码',
      body:
        '<div class="field"><label class="label">原登录码</label><input class="input" value="' + esc(oldToken) + '" readonly></div>' +
        '<div class="field"><label class="label">新登录码（4–16 位字母或数字）</label><input id="newTok" class="input" maxlength="16" value="' + esc(oldToken) + '"></div>' +
        '<div class="hint">修改后请使用新登录码进入；已提交的登录码不可修改。</div>',
      foot: '<button class="btn btn-ghost" data-act="cancel">取消</button><button class="btn btn-primary" data-act="ok">确认修改</button>',
      onMount(modal) {
        $('[data-act="cancel"]', modal).onclick = closeModal;
        $('[data-act="ok"]', modal).onclick = async () => {
          const btn = $('[data-act="ok"]', modal); btn.disabled = true;
          try {
            await api('/api/admin/experts/' + encodeURIComponent(oldToken), {
              method: 'PATCH', body: { token: $('#newTok', modal).value }
            });
            closeModal(); toast('登录码已修改', 'ok'); loadAdminProject();
          } catch (e) { toast(e.message, 'err'); btn.disabled = false; }
        };
      }
    });
  }

  function renderTabResults() {
    const { results, candidates, experts } = adminProject;
    let html =
      '<div class="card">' +
        '<div class="card-head"><h2 class="card-title">汇总排名</h2>' +
        '<button class="btn btn-ghost btn-sm" id="expCSV2">导出 CSV</button></div>';
    if (!candidates.length) html += '<div class="empty">暂无候选人</div>';
    else if (!experts.some(e => e.submitted)) html += '<div class="empty">暂无已提交的评分，排名将在专家提交后生成</div>';
    else {
      html +=
        '<div class="table-wrap"><table><thead><tr>' +
          '<th>名次</th><th>编号</th><th>姓名</th><th>评委数</th><th>总分</th><th>平均分</th><th>明细</th>' +
        '</tr></thead><tbody>';
      results.forEach(r => {
        const rankCls = r.rank === 1 ? 'rank-1' : r.rank === 2 ? 'rank-2' : r.rank === 3 ? 'rank-3' : '';
        html +=
          '<tr>' +
            '<td class="' + rankCls + '">第 ' + r.rank + ' 名</td>' +
            '<td>' + esc(r.number) + '</td>' +
            '<td><b>' + esc(r.name) + '</b></td>' +
            '<td class="num">' + r.count + '</td>' +
            '<td class="num">' + r.total + '</td>' +
            '<td class="num avg-strong">' + r.average + '</td>' +
            '<td><button class="btn btn-ghost btn-sm" data-detail="' + r.id + '">查看</button></td>' +
          '</tr>';
        html +=
          '<tr class="expand-row" id="detail-' + r.id + '" style="display:none"><td colspan="7">' +
            (r.scores.length ? '<div class="chips">' + r.scores.map(s => '<span class="chip">' + esc(s.alias) + '：' + esc(s.value) + ' 分</span>').join('') + '</div>' : '<span class="sub">暂无评分</span>') +
          '</td></tr>';
      });
      html += '</tbody></table></div>' +
        '<div class="hint" style="margin-top:10px">排名依据平均分降序；同分并列名次。评委数 = 已提交评分的专家数量。</div>';
    }
    html += '</div>';
    $('#tabContent').innerHTML = html;

    const exp2 = $('#expCSV2'); if (exp2) exp2.onclick = downloadCSV;
    $('#tabContent').addEventListener('click', e => {
      const b = e.target.closest('[data-detail]');
      if (!b) return;
      const row = $('#detail-' + b.dataset.detail);
      if (row) row.style.display = row.style.display === 'none' ? '' : 'none';
    });
  }

  async function downloadCSV() {
    try {
      const res = await fetch(apiBase() + '/api/admin/projects/' + adminProject.id + '/export', {
        headers: { 'Authorization': 'Bearer ' + adminToken }
      });
      if (!res.ok) throw new Error('导出失败');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = (adminProject.project ? adminProject.project.name : 'results') + '-排名结果.csv';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast('已导出', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  }

  /* ---------- 扫码自动登录 ---------- */
  async function autoLogin(code) {
    main.innerHTML = '<div class="empty">正在通过二维码进入打分页面…</div>';
    try {
      const data = await api('/api/expert/login', { method: 'POST', body: { token: code }, admin: false });
      expertSession = { token: data.token, alias: data.alias, projectName: data.projectName, projectId: data.projectId };
      store.set('ss_expert_session', JSON.stringify(expertSession));
      scoreState = {
        token: data.token, min: data.scoreMin, max: data.scoreMax,
        projectName: data.projectName, candidates: data.candidates, scores: data.myScores || {}
      };
      // 清理地址栏参数，避免刷新时重复进入
      try {
        const u = new URL(location.href);
        u.searchParams.delete('c'); u.searchParams.delete('code');
        safeReplace(u.toString());
      } catch (e) { /* 沙箱环境忽略 */ }
      renderScoring();
      toast('已通过二维码进入打分', 'ok');
    } catch (e) {
      main.innerHTML =
        '<div class="card">' +
          '<div class="hero" style="padding-top:8px"><div class="hero-icon" style="background:linear-gradient(135deg,#f59e0b,#ef4444)">!</div>' +
          '<h1>无法进入打分</h1><p>' + esc(e.message) + '</p></div>' +
          '<button id="manualLogin" class="btn btn-primary btn-block">手动输入评审码</button>' +
        '</div>';
      $('#manualLogin').onclick = renderExpertLogin;
    }
  }

  /* ---------- 启动 ---------- */
  if (autoCode && mode === 'expert') autoLogin(autoCode);
  else render();
})();
