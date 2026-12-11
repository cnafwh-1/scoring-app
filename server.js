/**
 * 匿名评审打分系统 - 后端服务
 * 纯 Node.js 实现（仅使用内置模块），JSON 文件持久化。
 *
 * 核心规则：
 * 1. 专家凭匿名令牌登录，令牌即匿名身份；专家之间互相不可见。
 * 2. 打分过程中可反复修改，服务端只保存草稿；一旦提交（submit）永久锁定。
 * 3. 后台管理员可查看全部登录/打分情况与汇总排名。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(ROOT, 'public');

// 云端持久化（可选）：配置 Supabase 后使用云数据库，避免免费平台重启丢失数据。
// 仅使用 Node.js 内置 fetch，无需安装任何依赖。
const SUPABASE_URL = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SUPABASE_KEY = String(process.env.SUPABASE_KEY || '');
const CLOUD_MODE = !!(SUPABASE_URL && SUPABASE_KEY);
const CLOUD_TABLE = 'app_state';

// 初始管理密码（仅首次创建数据库时使用；之后以数据库中保存的密码哈希为准）
const INITIAL_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const pwdHash = p => crypto.createHash('sha256').update('scoring::' + p).digest('hex');

// 管理员会话（内存），token -> expiresAt(ms)
const adminSessions = new Map();
const ADMIN_SESSION_TTL = 1000 * 60 * 60 * 8; // 8 小时

/* ----------------------------- 持久化 ----------------------------- */
function defaultDB() {
  return {
    settings: { adminPasswordHash: pwdHash(INITIAL_ADMIN_PASSWORD), baseUrl: '' },
    projects: []
  };
}

function normalizeDB(data) {
  const def = defaultDB();
  if (!data || typeof data !== 'object' || !Array.isArray(data.projects)) return def;
  // 兼容旧版本：补齐 settings
  if (!data.settings || typeof data.settings !== 'object') data.settings = def.settings;
  if (!data.settings.adminPasswordHash) data.settings.adminPasswordHash = def.settings.adminPasswordHash;
  if (typeof data.settings.baseUrl !== 'string') data.settings.baseUrl = '';
  return data;
}

function loadLocalDB() {
  try {
    if (!fs.existsSync(DB_FILE)) return defaultDB();
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    if (!raw.trim()) return defaultDB();
    return normalizeDB(JSON.parse(raw));
  } catch (e) {
    console.error('[DB] 本地读取失败，使用空数据：', e.message);
    return defaultDB();
  }
}

let db = defaultDB();
let saveQueue = Promise.resolve();

// 云端读取：GET /rest/v1/app_state?id=eq.main&select=data
async function cloudLoad() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${CLOUD_TABLE}?id=eq.main&select=data`, {
    headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY }
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
  const rows = await res.json();
  return Array.isArray(rows) && rows.length && rows[0].data ? normalizeDB(rows[0].data) : defaultDB();
}

// 云端写入：upsert 单行（ Prefer: resolution=merge-duplicates ）
async function cloudWrite(snapshot) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${CLOUD_TABLE}`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: 'Bearer ' + SUPABASE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify({ id: 'main', data: snapshot })
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
}

async function initDB() {
  if (CLOUD_MODE) {
    try { db = await cloudLoad(); console.log('[DB] 已连接云端数据库'); }
    catch (e) { console.error('[DB] 云端读取失败，使用空数据：', e.message); db = defaultDB(); }
  } else {
    db = loadLocalDB();
    console.log('[DB] 使用本地文件存储');
  }
}

function saveDB() {
  if (CLOUD_MODE) {
    const snapshot = JSON.parse(JSON.stringify(db));
    saveQueue = saveQueue.then(() => cloudWrite(snapshot)).catch(e => console.error('[DB] 云端保存失败：', e.message));
    return saveQueue;
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmp, DB_FILE);
  } catch (e) {
    console.error('[DB] 保存失败：', e.message);
  }
  return Promise.resolve();
}

/* ----------------------------- 工具 ----------------------------- */
function uid(prefix) {
  return prefix + '_' + crypto.randomBytes(5).toString('hex');
}

function makeToken() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去除易混淆字符
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

function newTokenUnique() {
  let t;
  do { t = makeToken(); } while (findProjectByToken(t));
  return t;
}

function normalizeToken(raw) {
  return String(raw == null ? '' : raw).trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function validateTokenFormat(t) {
  if (t.length < 4 || t.length > 16) return '登录码须为 4–16 位字母或数字';
  if (!/^[A-Z0-9]+$/.test(t)) return '登录码只能包含字母和数字';
  return null;
}

function tokenExists(t, exceptProjectId) {
  for (const p of db.projects) {
    if (exceptProjectId && p.id === exceptProjectId) continue;
    if (p.experts.some(e => e.token === t)) return true;
  }
  return false;
}

function findProjectByToken(token) {
  if (!token) return null;
  for (const p of db.projects) {
    if (p.experts.some(e => e.token === token)) return p;
  }
  return null;
}

function findProject(id) {
  return db.projects.find(p => p.id === id) || null;
}

function nowISO() { return new Date().toISOString(); }

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function ok(res, data) { sendJSON(res, 200, { ok: true, data }); }
function fail(res, status, msg) { sendJSON(res, status, { ok: false, error: msg }); }

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => {
      raw += c;
      if (raw.length > 2 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

/* ----------------------------- 管理员鉴权 ----------------------------- */
function requireAdmin(req) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const exp = adminSessions.get(token);
  if (!exp) return false;
  if (Date.now() > exp) { adminSessions.delete(token); return false; }
  return true;
}

/* ----------------------------- 汇总排名 ----------------------------- */
function computeResults(project) {
  const submitted = project.experts.filter(e => e.submitted);
  const rows = project.candidates.map(c => {
    const vals = [];
    for (const e of submitted) {
      const s = project.scores[e.token];
      if (s && typeof s[c.id] === 'number' && !Number.isNaN(s[c.id])) {
        vals.push({ alias: e.alias, value: s[c.id] });
      }
    }
    const total = vals.reduce((sum, v) => sum + v.value, 0);
    const average = vals.length ? total / vals.length : 0;
    return {
      id: c.id, number: c.number, name: c.name,
      scores: vals,
      count: vals.length,
      total: Math.round(total * 100) / 100,
      average: Math.round(average * 100) / 100
    };
  });

  // 标准竞赛排名（并列同名次，后续跳过名次）
  const sorted = [...rows].sort((a, b) => b.average - a.average);
  let prev = null, rank = 0;
  sorted.forEach((row, i) => {
    if (prev === null || row.average < prev) rank = i + 1;
    row.rank = rank;
    prev = row.average;
  });

  return sorted;
}

function projectSummary(p) {
  return {
    id: p.id, name: p.name, description: p.description, status: p.status,
    scoreMin: p.scoreMin, scoreMax: p.scoreMax, createdAt: p.createdAt,
    candidateCount: p.candidates.length,
    expertCount: p.experts.length,
    loggedInCount: p.experts.filter(e => e.loggedIn).length,
    submittedCount: p.experts.filter(e => e.submitted).length
  };
}

/* ----------------------------- 路由 ----------------------------- */
async function handleAPI(req, res, url) {
  const pathname = url.pathname;
  const method = req.method;
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]

  // ---- 专家端 ----
  if (pathname === '/api/expert/login' && method === 'POST') {
    const b = await readBody(req);
    const token = String(b.token || '').trim().toUpperCase();
    if (!token) return fail(res, 400, '请输入评审码');
    const p = findProjectByToken(token);
    if (!p) return fail(res, 404, '评审码无效，请联系管理员');
    const e = p.experts.find(x => x.token === token);
    if (!e) return fail(res, 404, '评审码无效');
    if (e.submitted) return fail(res, 403, '该评审码已完成提交，无法再次进入');
    e.loggedIn = true;
    if (!e.loginAt) e.loginAt = nowISO();
    saveDB();
    return ok(res, {
      token, alias: e.alias, projectId: p.id, projectName: p.name,
      scoreMin: p.scoreMin, scoreMax: p.scoreMax,
      candidates: p.candidates.map(c => ({ id: c.id, number: c.number, name: c.name, note: c.note })),
      myScores: { ...(p.scores[token] || {}) }
    });
  }

  if (pathname === '/api/expert/scores' && method === 'POST') {
    const b = await readBody(req);
    const token = String(b.token || '').trim().toUpperCase();
    const p = findProjectByToken(token);
    if (!p) return fail(res, 404, '评审码无效');
    const e = p.experts.find(x => x.token === token);
    if (!e || !e.loggedIn) return fail(res, 403, '请先登录');
    if (e.submitted) return fail(res, 403, '已提交，不可修改');
    const incoming = b.scores && typeof b.scores === 'object' ? b.scores : {};
    const draft = { ...(p.scores[token] || {}) };
    for (const c of p.candidates) {
      if (Object.prototype.hasOwnProperty.call(incoming, c.id)) {
        const v = incoming[c.id];
        if (v === '' || v === null || v === undefined) delete draft[c.id];
        else if (typeof v === 'number' && !Number.isNaN(v)) draft[c.id] = v;
      }
    }
    p.scores[token] = draft;
    e.lastSaveAt = nowISO();
    saveDB();
    return ok(res, { saved: true, count: Object.keys(draft).length });
  }

  if (pathname === '/api/expert/submit' && method === 'POST') {
    const b = await readBody(req);
    const token = String(b.token || '').trim().toUpperCase();
    const p = findProjectByToken(token);
    if (!p) return fail(res, 404, '评审码无效');
    const e = p.experts.find(x => x.token === token);
    if (!e || !e.loggedIn) return fail(res, 403, '请先登录');
    if (e.submitted) return fail(res, 403, '已提交，不可重复提交');
    const draft = p.scores[token] || {};
    const missing = p.candidates.filter(c => typeof draft[c.id] !== 'number');
    if (missing.length) return fail(res, 400, '还有 ' + missing.length + ' 位候选人未评分，请完成后再提交');
    e.submitted = true;
    e.submitAt = nowISO();
    saveDB();
    return ok(res, { submitted: true });
  }

  // ---- 管理员端 ----
  if (pathname === '/api/admin/login' && method === 'POST') {
    const b = await readBody(req);
    if (pwdHash(String(b.password || '')) !== db.settings.adminPasswordHash) return fail(res, 401, '管理密码错误');
    const token = crypto.randomBytes(24).toString('hex');
    adminSessions.set(token, Date.now() + ADMIN_SESSION_TTL);
    return ok(res, { token });
  }

  if (!requireAdmin(req)) return fail(res, 401, '管理员身份已失效，请重新登录');

  if (pathname === '/api/admin/state' && method === 'GET') {
    return ok(res, {
      projects: db.projects.map(projectSummary),
      settings: { baseUrl: db.settings.baseUrl || '' }
    });
  }

  if (pathname === '/api/admin/password' && method === 'POST') {
    const b = await readBody(req);
    const oldPwd = String(b.oldPassword || '');
    const newPwd = String(b.newPassword || '');
    if (pwdHash(oldPwd) !== db.settings.adminPasswordHash) return fail(res, 403, '当前密码错误');
    if (newPwd.length < 4 || newPwd.length > 64) return fail(res, 400, '新密码长度须为 4–64 位');
    if (pwdHash(newPwd) === db.settings.adminPasswordHash) return fail(res, 400, '新密码不能与当前密码相同');
    db.settings.adminPasswordHash = pwdHash(newPwd);
    saveDB();
    return ok(res, { changed: true });
  }

  if (pathname === '/api/admin/settings' && method === 'PATCH') {
    const b = await readBody(req);
    if (b.baseUrl !== undefined) {
      let u = String(b.baseUrl || '').trim().replace(/\/+$/, '');
      if (u && !/^https?:\/\//i.test(u)) u = 'http://' + u;
      if (u) {
        try { new URL(u); } catch (e) { return fail(res, 400, '访问地址格式不正确'); }
      }
      db.settings.baseUrl = u;
    }
    saveDB();
    return ok(res, { baseUrl: db.settings.baseUrl });
  }

  if (pathname === '/api/admin/projects' && method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '请输入项目名称');
    let min = Number(b.scoreMin), max = Number(b.scoreMax);
    if (!Number.isFinite(min)) min = 0;
    if (!Number.isFinite(max)) max = 100;
    if (max <= min) return fail(res, 400, '最高分必须大于最低分');
    const p = {
      id: uid('p'), name, description: String(b.description || '').trim(),
      status: 'active', scoreMin: min, scoreMax: max, createdAt: nowISO(),
      candidates: [], experts: [], scores: {}
    };
    db.projects.unshift(p);
    saveDB();
    return ok(res, projectSummary(p));
  }

  if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'projects' && parts[3]) {
    const pid = parts[3];
    const p = findProject(pid);
    if (!p) return fail(res, 404, '项目不存在');

    if (parts.length === 4 && method === 'DELETE') {
      db.projects = db.projects.filter(x => x.id !== pid);
      saveDB();
      return ok(res, { deleted: true });
    }

    if (parts.length === 4 && method === 'PATCH') {
      const b = await readBody(req);
      if (b.name !== undefined) {
        const n = String(b.name).trim();
        if (n) p.name = n;
      }
      if (b.description !== undefined) p.description = String(b.description).trim();
      if (b.status !== undefined) p.status = b.status === 'closed' ? 'closed' : 'active';
      if (b.scoreMin !== undefined && Number.isFinite(Number(b.scoreMin))) p.scoreMin = Number(b.scoreMin);
      if (b.scoreMax !== undefined && Number.isFinite(Number(b.scoreMax))) p.scoreMax = Number(b.scoreMax);
      if (p.scoreMax <= p.scoreMin) return fail(res, 400, '最高分必须大于最低分');
      saveDB();
      return ok(res, projectSummary(p));
    }

    if (parts[4] === 'details' && method === 'GET') {
      const results = computeResults(p);
      return ok(res, {
        project: projectSummary(p),
        candidates: p.candidates.map(c => ({ id: c.id, number: c.number, name: c.name, note: c.note })),
        experts: p.experts.map(e => ({
          token: e.token, alias: e.alias, loggedIn: e.loggedIn, submitted: e.submitted,
          loginAt: e.loginAt, submitAt: e.submitAt,
          scoreCount: Object.keys(p.scores[e.token] || {}).length
        })),
        results
      });
    }

    if (parts[4] === 'candidates' && method === 'POST') {
      const b = await readBody(req);
      const list = Array.isArray(b.candidates) ? b.candidates : [b];
      const added = [];
      for (const item of list) {
        const name = String(item.name || '').trim();
        if (!name) continue;
        added.push({
          id: uid('c'),
          number: String(item.number || '').trim() || String(p.candidates.length + 1).padStart(3, '0'),
          name, note: String(item.note || '').trim()
        });
      }
      if (!added.length) return fail(res, 400, '请至少填写一位候选人姓名');
      p.candidates.push(...added);
      saveDB();
      return ok(res, { added: added.length });
    }

    if (parts[4] === 'experts' && method === 'POST') {
      const b = await readBody(req);
      const created = [];
      let tokens = [];

      // 自定义登录码：管理员逐位指定
      if (Array.isArray(b.tokens) && b.tokens.length) {
        tokens = b.tokens.map(normalizeToken);
        if (tokens.length > 200) return fail(res, 400, '一次最多创建 200 位专家');
        const seen = new Set();
        for (const t of tokens) {
          const err = validateTokenFormat(t);
          if (err) return fail(res, 400, '登录码「' + t + '」无效：' + err);
          if (seen.has(t) || tokenExists(t)) return fail(res, 400, '登录码「' + t + '」已存在，请更换');
          seen.add(t);
        }
      } else {
        let count = Number(b.count);
        if (!Number.isFinite(count) || count < 1) count = 1;
        count = Math.min(count, 200);
        for (let i = 0; i < count; i++) tokens.push(newTokenUnique());
      }

      for (const token of tokens) {
        const e = {
          token, alias: '评审 ' + token, loggedIn: false, submitted: false,
          loginAt: null, submitAt: null
        };
        p.experts.push(e);
        p.scores[token] = {};
        created.push({ token, alias: e.alias });
      }
      saveDB();
      return ok(res, { created });
    }

    if (parts[4] === 'export' && method === 'GET') {
      const results = computeResults(p);
      const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
      const header = ['名次', '编号', '姓名', '评委数', '总分', '平均分', ...p.experts.map(e => e.alias)];
      const lines = [header.map(esc).join(',')];
      results.forEach(r => {
        const byAlias = {};
        r.scores.forEach(s => { byAlias[s.alias] = s.value; });
        lines.push([r.rank, r.number, r.name, r.count, r.total, r.average, ...p.experts.map(e => byAlias[e.alias] ?? '')].map(esc).join(','));
      });
      const csv = '\uFEFF' + lines.join('\r\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="results.csv"',
        'Cache-Control': 'no-store'
      });
      return res.end(csv);
    }
  }

  if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'candidates' && parts[3] && method === 'DELETE') {
    const cid = parts[3];
    for (const p of db.projects) {
      const idx = p.candidates.findIndex(c => c.id === cid);
      if (idx !== -1) {
        p.candidates.splice(idx, 1);
        for (const token of Object.keys(p.scores)) delete p.scores[token][cid];
        saveDB();
        return ok(res, { deleted: true });
      }
    }
    return fail(res, 404, '候选人不存在');
  }

  // 修改某位专家的登录码（未提交前可改）
  if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'experts' && parts[3] && method === 'PATCH') {
    const oldToken = decodeURIComponent(parts[3]);
    const b = await readBody(req);
    const newToken = normalizeToken(b.token);
    const err = validateTokenFormat(newToken);
    if (err) return fail(res, 400, err);
    const p = findProjectByToken(oldToken);
    if (!p) return fail(res, 404, '评审码不存在');
    if (p.experts.some(e => e.submitted && e.token === oldToken)) return fail(res, 400, '已提交的登录码不可修改');
    if (p.experts.some(e => e.token === newToken) || tokenExists(newToken, p.id)) {
      return fail(res, 400, '该登录码已被使用，请更换');
    }
    const e = p.experts.find(x => x.token === oldToken);
    e.token = newToken;
    e.alias = '评审 ' + newToken;
    p.scores[newToken] = p.scores[oldToken] || {};
    delete p.scores[oldToken];
    saveDB();
    return ok(res, { token: newToken, alias: e.alias });
  }

  if (parts[0] === 'api' && parts[1] === 'admin' && parts[2] === 'experts' && parts[3] && method === 'DELETE') {
    const token = decodeURIComponent(parts[3]);
    const p = findProjectByToken(token);
    if (!p) return fail(res, 404, '评审码不存在');
    if (p.experts.some(e => e.submitted && e.token === token)) {
      return fail(res, 400, '该评审已提交，不可删除');
    }
    p.experts = p.experts.filter(e => e.token !== token);
    delete p.scores[token];
    saveDB();
    return ok(res, { deleted: true });
  }

  return fail(res, 404, '接口不存在');
}

/* ----------------------------- 静态文件 ----------------------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/' || p === '') p = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('404 Not Found'); }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

/* ----------------------------- 启动 ----------------------------- */
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // 健康检查端点（云平台探活用）
  if (url.pathname === '/api/health' && req.method === 'GET') {
    return sendJSON(res, 200, { ok: true, status: 'healthy', storage: CLOUD_MODE ? 'cloud' : 'local' });
  }
  if (url.pathname.startsWith('/api/')) {
    handleAPI(req, res, url).catch(e => {
      console.error('[API] 异常：', e);
      if (!res.headersSent) fail(res, 500, '服务器内部错误：' + e.message);
    });
  } else {
    serveStatic(req, res, url);
  }
});

initDB().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('评审打分系统已启动，监听端口 ' + PORT);
    console.log('专家端: /    后台端: /admin.html');
    console.log('存储模式: ' + (CLOUD_MODE ? '云端数据库 (Supabase)' : '本地文件'));
    console.log('初始管理密码: ' + INITIAL_ADMIN_PASSWORD + '（首次启动后可在后台修改，并持久化保存）');
  });
}).catch(e => {
  console.error('[启动失败] 数据库初始化异常：', e.message);
  process.exit(1);
});

// 进程退出前尽量把待写入的数据落盘 / 上云
function shutdown() {
  Promise.resolve(saveQueue).finally(() => process.exit(0));
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
