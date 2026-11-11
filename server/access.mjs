// 本地接口的访问控制。
//
// 工作台只监听 127.0.0.1，但「只监听本机」不等于「只有本应用能用」：
// 同一个浏览器里的任意网页、或同一台机器上的任意进程，都能向这个端口发请求。
// 接口里有 /api/agent/run（让 Agent 在个人课程目录里跑命令、消耗 API 额度）
// 和课程文件读取，所以必须有门槛。
//
// 三道门槛，改动只在本进程内，不依赖系统防火墙或浏览器设置：
//   1. 每次启动生成一次性访问令牌，写在启动地址的 ?k= 里；页面打开后换成
//      HttpOnly + SameSite=Strict 的 Cookie，之后所有同源请求自动携带。
//      别的页面读不到这个 Cookie，别的进程也猜不到令牌。
//   2. Host 必须是本机地址，防止 DNS rebinding 把外部域名指到 127.0.0.1。
//   3. Origin / Sec-Fetch-Site 与 Host 不一致的请求一律拒绝，挡住跨站表单与脚本。
import { randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN = randomBytes(18).toString('base64url');
const COOKIE = 'verymath-access';
const HEADER = 'x-verymath-token';
const QUERY = 'k';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function getAccessToken() {
  return TOKEN;
}

function sameSecret(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b);
}

function hostname(hostHeader) {
  if (!hostHeader) return '';
  try { return new URL(`http://${hostHeader}`).hostname.toLowerCase(); } catch { return ''; }
}

function cookieToken(header) {
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === COOKIE) return part.slice(index + 1).trim();
  }
  return '';
}

// 依次尝试查询串、请求头、Cookie；页面首次打开走查询串，之后走 Cookie。
export function requestToken(req) {
  try {
    const key = new URL(req.url || '/', 'http://localhost').searchParams.get(QUERY);
    if (key) return key;
  } catch { /* 地址无法解析时继续看其他来源 */ }
  const header = req.headers[HEADER];
  if (typeof header === 'string' && header) return header;
  return cookieToken(req.headers.cookie);
}

// 请求来源校验：只看请求本身能证明的东西，不信任任何客户端声明。
function sourceError(req) {
  const host = req.headers.host;
  if (!hostname(host)) return '请求地址不正确。';
  if (!LOCAL_HOSTS.has(hostname(host))) return '这个接口只接受本机地址访问。';
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try { originHost = new URL(origin).host; } catch { originHost = ''; }
    if (!sameSecret(originHost, host) || !originHost) return '拒绝来自其他站点的请求。';
  }
  const site = req.headers['sec-fetch-site'];
  if (site && !['same-origin', 'none', 'same-site'].includes(site)) return '拒绝来自其他站点的请求。';
  return '';
}

function wantsHtml(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  return String(req.headers.accept || '').includes('text/html');
}

function deny(res, status, message) {
  const body = `${JSON.stringify({ error: message })}\n`;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// 没有令牌时打开页面：直接说清楚怎么进去，而不是给一个看起来坏掉的空白界面。
function deniedPage(res) {
  const body = `<!doctype html><meta charset="utf-8"><title>VeryMath 需要访问令牌</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf8f7;color:#2b2a28;
font:15px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}main{max-width:34em;padding:2.5em}
h1{margin:0 0 .6em;font-size:1.1em}code{background:#efeae6;padding:.15em .4em;border-radius:4px}</style>
<main><h1>需要带上访问令牌</h1>
<p>这个工作台每次启动都会生成一个新的访问令牌，只有拿到令牌的页面才能调用本机接口。</p>
<p>请改用启动终端里打印的地址打开，它形如<br><code>http://127.0.0.1:4173/?k=…</code></p>
<p>桌面版会自己带上令牌，直接从应用窗口使用即可。重新启动服务后旧地址会失效。</p></main>`;
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

// 带 ?k=<令牌> 打开时换成 Cookie 并跳回干净地址，令牌不再留在地址栏与历史记录里。
function redeem(req, res) {
  let url;
  try { url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`); } catch { return false; }
  const key = url.searchParams.get(QUERY);
  if (!key) return false;
  if (!sameSecret(key, TOKEN)) return false;
  url.searchParams.delete(QUERY);
  res.writeHead(302, {
    'Set-Cookie': `${COOKIE}=${TOKEN}; Path=/; HttpOnly; SameSite=Strict`,
    'Cache-Control': 'no-store',
    Location: `${url.pathname}${url.search}`,
  });
  res.end();
  return true;
}

export function createAccessMiddleware() {
  return (req, res, next) => {
    try {
      if (redeem(req, res)) return;
      const source = sourceError(req);
      if (source) return deny(res, 403, source);
      if (sameSecret(requestToken(req), TOKEN)) return next();
      const pathname = new URL(req.url || '/', 'http://localhost').pathname;
      if (pathname.startsWith('/api/')) return deny(res, 401, '缺少访问令牌：请用启动终端里打印的带 ?k= 的地址打开工作台。');
      if (wantsHtml(req)) return deniedPage(res);
      return next();
    } catch (error) {
      return deny(res, 500, `访问校验失败：${error.message}`);
    }
  };
}
