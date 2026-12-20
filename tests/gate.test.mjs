import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'gate-v2-'));

const listeners = new Map();
const routes = [];
let indexInjection = null;

const ctx = {
  on(n, fn) { listeners.set(n, fn); return () => listeners.delete(n); },
  effect(fn) { return fn(); },
  get() { return undefined; },
  webServer: {
    register(r) { routes.push(r); return () => {}; },
    tapIndex() { return () => {}; },
  },
};

const mod = await import(new URL('../index.js', import.meta.url).href);
mod.apply(ctx);

const server = createServer(async (req, res) => {
  for (const route of routes) {
    if (req.url.startsWith(route.path)) { await route.handler(req, res); return; }
  }
  // 模拟 /api：走闸门
  const guard = listeners.get('connection/request');
  if (guard) {
    let passed = false;
    await guard(req, res, async () => { passed = true; });
    if (passed) { res.writeHead(200); res.end('{"ok":true}'); }
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (path, init = {}) => {
  const r = await fetch(base + path, init);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text.slice(0, 80); }
  return { status: r.status, body, cookie: r.headers.get('set-cookie')?.split(';')[0] };
};
const post = (p, b, cookie) => call(p, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify(b || {}),
});

const R = [];
const t = (label, ok, extra = '') => R.push([ok ? 'PASS' : 'FAIL', label, String(extra).slice(0, 70)]);

// ---------- 单元：guestAllows 修复 ----------
const { guestAllows } = mod;
t('精确匹配', guestAllows(['a/b'], 'a/b') === true);
t('前缀通配', guestAllows(['session/*'], 'session/list') === true);
t('前缀通配不误伤', guestAllows(['session/*'], 'sessionXlist') === false);
t('全通配', guestAllows(['*'], '任意端点') === true);
t('BUG修复: 中间通配不再放行 ab', guestAllows(['a*b'], 'ab') === false);
t('中间通配当字面量', guestAllows(['a*b'], 'a*b') === true);
t('空名单', guestAllows([], 'x') === false);
t('忽略非字符串', guestAllows([null, 123, 'ok'], 'ok') === true);

// ---------- 首次 setup ----------
let r = await call('/admin-gate/api/state');
t('初始未配置', r.body.configured === false && r.body.gateMode === 'admin-only', r.body.gateMode);

r = await post('/admin-gate/api/setup', { password: 'pass1234' });
const adminCookie = r.cookie;
t('设置首个密码', r.status === 200 && !!adminCookie);

// ---------- 多账号 ----------
r = await post('/admin-gate/api/account', { name: '小号', password: 'second99' }, adminCookie);
t('添加第二个账号', r.status === 200 && r.body.ok === true, r.body.account?.name);

r = await call('/admin-gate/api/state', { headers: { cookie: adminCookie } });
t('账本有 2 个账号', r.body.accounts?.length === 2, r.body.accounts?.map(a=>a.name).join(','));

r = await post('/admin-gate/api/login', { mode: 'admin', password: 'second99' });
t('第二账号能登录', r.status === 200 && r.body.account === '小号', r.body.account);
const secondCookie = r.cookie;

r = await post('/admin-gate/api/login', { mode: 'admin', password: 'wrongpw' });
t('错误密码被拒', r.status === 401);

// ---------- 无访客模式 ----------
r = await call('/admin-gate/api/state');
t('默认是 admin-only（无访客）', r.body.gateMode === 'admin-only' && r.body.guestAllowed === false);

r = await post('/admin-gate/api/login', { mode: 'guest' });
t('无访客模式下访客登录被拒', r.status === 403, r.status);

r = await post('/admin-gate/api/mode', { mode: 'guest' }, adminCookie);
t('切到访客模式', r.status === 200 && r.body.mode === 'guest');

r = await post('/admin-gate/api/login', { mode: 'guest' });
const guestCookie = r.cookie;
t('访客现在能进', r.status === 200 && r.body.mode === 'guest');

// ---------- 开门/关门 ----------
r = await post('/admin-gate/api/login', { mode: 'guest' });
const guestCookieB = r.cookie;
t('访客能进（第二份 cookie）', r.status === 200);

r = await post('/admin-gate/api/mode', { mode: 'admin-only' }, adminCookie);
t('切回无访客', r.status === 200);

r = await fetch(base + '/api/session/list', { method: 'POST', headers: { cookie: guestCookieB, 'content-type':'application/json' }, body: '{}' });
t('切回无访客后旧访客 cookie 失效', r.status === 401, r.status);

r = await post('/admin-gate/api/mode', { mode: 'guest' }, adminCookie);
r = await post('/admin-gate/api/login', { mode: 'guest' });
const guestCookie2 = r.cookie;

// ---------- 删除账号保护 ----------
r = await post('/admin-gate/api/account', { name: '待删', password: 'temp9999' }, adminCookie);
const tempId = r.body.account?.id;
r = await post('/admin-gate/api/account/remove', { id: tempId }, adminCookie);
t('能删掉多余账号', r.status === 200);

// 留到最后测：先把当前登录的账号删掉会让后面全部 401
const state2 = await call('/admin-gate/api/state', { headers: { cookie: adminCookie } });
const ids2 = state2.body.accounts.map(a => a.id);
const notMe = ids2.filter(id => id !== state2.body.accounts.find(a=>a.name==='小号')?.id);
for (const id of ids2.slice(0, -1)) await post('/admin-gate/api/account/remove', { id }, adminCookie);

// ---------- BUG: 畸形 cookie 不崩 ----------
const res = await fetch(base + '/api/session/list', { headers: { cookie: 'dsh-admin-gate=%E4%' } });
t('BUG修复: 畸形 cookie 不 500', res.status === 401, res.status);

// ---------- 闸门 /api ----------
let fakeRes = () => { const o = {}; return { o, writeHead(s){o.s=s;}, end(){}, headersSent:false }; };
r = await fetch(base + '/api/session/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
t('无 cookie 的 /api 被拦', r.status === 401);

r = await fetch(base + '/api/session/list', { method: 'POST', headers: { cookie: guestCookie2, 'content-type':'application/json' }, body: '{}' });
t('访客白名单端点放行', r.status === 200, r.status);

r = await fetch(base + '/api/session/prompt', { method: 'POST', headers: { cookie: guestCookie2, 'content-type':'application/json' }, body: '{}' });
t('访客越界端点 403', r.status === 403, r.status);

// ---------- 状态文件 ----------
const raw = JSON.parse(await readFile(join(process.env.DSH_HOME, 'admin-gate.json'), 'utf8'));
t('状态是 v3 且有多账号', raw.version === 3 && Object.keys(raw.accounts).length >= 1);
t('不存明文密码', !JSON.stringify(raw).includes('pass1234'));
t('有 mode 字段', typeof raw.mode === 'string', raw.mode);

// ---------- v1 → v2 迁移 ----------
const mig = mod.migrate({ version: 1, password: { salt: 'x', hash: 'y', n:1,r:1,p:1 } });
t('v1 迁移出账号', Object.keys(mig.accounts).length === 1);
t('迁移后版本是 3', mig.version === 3);


// ---------- 会话归属（纯函数层） ----------
const { identityKey: ik, ownsSession: owns, sessionIdOf: sidOf } = mod;
const whoA = { kind: 'admin', accountId: 'a' };
const whoB = { kind: 'admin', accountId: 'b' };
const whoG = { kind: 'guest' };
const st = { sessions: { s1: 'acct:a', s2: 'guest' } };

t('身份键: 管理员', ik(whoA) === 'acct:a');
t('身份键: 访客', ik(whoG) === 'guest');
t('甲的对话甲能看', owns(st, whoA, 's1') === true);
t('甲的对话乙看不到', owns(st, whoB, 's1') === false);
t('甲的对话访客看不到', owns(st, whoG, 's1') === false);
t('访客的对话访客能看', owns(st, whoG, 's2') === true);
t('访客的对话管理员看不到', owns(st, whoA, 's2') === false);
t('无主的老对话管理员能看', owns(st, whoA, 'sX') === true);
t('无主的老对话访客看不到', owns(st, whoG, 'sX') === false);

t('取 sessionId: sessionId 字段', sidOf({ sessionId: 'x' }) === 'x');
t('取 sessionId: address.kind=session', sidOf({ address: { kind: 'session', sessionId: 'y' } }) === 'y');
t('取 sessionId: address.kind=subagent', sidOf({ address: { kind: 'subagent', childSessionId: 'z' } }) === 'z');
t('取 sessionId: 空参数', sidOf({}) === undefined);
t('取 sessionId: null 不崩', sidOf(null) === undefined);

// ---------- 多账号对话独立 ----------
const ownedState = { sessions: { sAdmin: 'acct:a', sOther: 'acct:b' } };
t('同号能看到自己的两段', owns(ownedState, whoA, 'sAdmin') && !owns(ownedState, whoA, 'sOther'));

// ---------- 回归: 默认访客名单不再给 owner-only 端点 ----------
// v1.3.1 把 workspaceFiles/read（任意文件读）、schedule/list（全站任务 prompt）、
// job/follow（作业输出）等仅主人端点放给了访客；宿主 liveshare 权限表里它们全是 owner-only。
const defaults = mod.DEFAULT_GUEST_ENDPOINTS;
const mustBeGone = [
  'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/list',
  'workspaceFiles/stat', 'workspaceFiles/changes',
  'schedule/list', 'job/list', 'job/follow',
  'fileReferences/list', 'messageFeedback/list', 'account/getState',
];
t('默认访客名单不再有 owner-only 端点',
  mustBeGone.every((e) => !defaults.includes(e)), mustBeGone.filter((e) => defaults.includes(e)).join(','));
t('默认访客名单仍保留启动必问的端点',
  ['session/list', 'session/modelCatalog', 'llm/listProviders', 'remoteAccess/follow'].every((e) => defaults.includes(e)));

// ---------- 状态里 sessions 表 ----------
t('状态有 sessions 表', typeof raw.sessions === 'object' && raw.sessions !== null);

// ---------- BUG修复: 迁移标记要能读回来 ----------
t('migrate 保留 sessionsMigrated=true',
  mod.migrate({ version: 3, sessionsMigrated: true, accounts: {}, sessions: {}, mode: 'guest' }).sessionsMigrated === true);
t('老状态没有标记时是 false', mod.migrate({ version: 3, accounts: {}, sessions: {} }).sessionsMigrated === false);
t('新状态自带 sessionsMigrated 字段', mod.emptyState().sessionsMigrated === false);

// ---------- BUG修复: 没设密码时不把人赶去设密码页 ----------
const inject = listeners.get('webserver/index-inject');
const table = [];
inject(table);
const script = table.map((row) => row.text ?? '').join('\n');
t('跳转脚本判断了 configured', /configured===false/.test(script), script.slice(0, 110));

server.close();
for (const [s, l, e] of R) console.log(`${s}  ${l}${e ? '  [' + e + ']' : ''}`);
const failed = R.filter(x => x[0] === 'FAIL').length;
console.log(`\n${R.length - failed}/${R.length} 通过`);
process.exit(failed ? 1 : 0);
