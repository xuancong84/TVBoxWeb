// 给 drpy2 引擎用的宿主 req()：引擎要求同步返回，所以用 curl 子进程同步实现。
import { spawnSync } from 'child_process';
import fs from 'fs'; import os from 'os'; import path from 'path'; import net from 'net';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsreq-'));
const jar = path.join(tmp, 'jar'); let n = 0;

// 尽力而为的 SSRF 防护：第三方站源脚本不许访问内网/本机。
function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(ip)) { const l = ip.toLowerCase(); return l === '::1' || l === '::' || l.startsWith('fe80') || l.startsWith('fc') || l.startsWith('fd'); }
  return false;
}
const dnsCache = new Map();
function hostAllowed(host) {
  if (net.isIP(host)) return !isPrivate(host);
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (dnsCache.has(host)) return dnsCache.get(host);
  let ok = true;
  const r = spawnSync('getent', ['ahosts', host], { encoding: 'utf8', timeout: 8000 });
  if (r.status === 0 && r.stdout) {
    for (const line of r.stdout.split('\n')) { const ip = line.split(/\s+/)[0]; if (ip && isPrivate(ip)) { ok = false; break; } }
  }
  dnsCache.set(host, ok); return ok;
}

function sniff(buf, ct) {
  let m = /charset=["']?([\w-]+)/i.exec(ct || ''); if (m) return m[1];
  const head = buf.subarray(0, 3000).toString('latin1');
  m = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || /<meta[^>]+content=["'][^"']*charset=([\w-]+)/i.exec(head);
  return m ? m[1] : 'utf-8';
}

const RELAY = process.env.SPIDER_RELAY || '';
const relayHosts = new Map();   // 直连失败过的主机 -> 改走跳板的截止时间（10 分钟）
function viaRelay(url, method, H, body) {
  try {
    const pf = path.join(tmp, 'rp' + (++n));
    fs.writeFileSync(pf, JSON.stringify({ url, method, headers: H, body: body === undefined ? '' : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64') }));
    const r = spawnSync('curl', ['-s', '--max-time', '45', '-X', 'POST', '-H', 'Content-Type: application/json', '--data-binary', '@' + pf, RELAY], { maxBuffer: 50e6 });
    try { fs.unlinkSync(pf); } catch {}
    const d = JSON.parse(r.stdout.toString('utf8'));
    if (d.err || !d.status) return null;
    const headers = {}; for (const [k, v] of Object.entries(d.headers || {})) headers[k.toLowerCase()] = v;
    return { status: d.status, headers, body: Buffer.from(d.body || '', 'base64') };
  } catch { return null; }
}

// 「软」地区封锁：HTTP 200，但响应体是个很小的地区限制提示（如 B 站 {"code":-10403,"message":"抱歉您所在地区不可观看！"}）。
// 只看 <4KB 的响应，视频数据不会被它命中。
const softGeo = (b) => b.length > 0 && b.length < 4096 && /-10403|所在地区不可|地区.{0,8}(不可|无法|限制|不支持)|not available in your (region|country)/i.test(b.toString('utf8'));

// B 站 playurl 接口主地址常是 PCDN 节点（*.mountaintoys.cn:4483 / mcdn / szbdyd），境外服务器往往连不上，
// 而 backup_url 里的 bilivideo.com 官方 CDN 能直连。站源只取主地址，所以这里把 PCDN 地址换到备用列表末尾，
// 让可用的地址排第一。只改 JSON 里的地址顺序，不碰视频数据。
const isPcdn = (u) => /mountaintoys\.cn|\.mcdn\.|szbdyd\.com|:\d{4,5}\//i.test(String(u || ''));
function fixBiliPlayurl(url, buf) {
  if (!/api\.bilibili\.com\/(pgc|x)\/player\/.*playurl/i.test(url) || buf.length > 2e6) return buf;
  try {
    const j = JSON.parse(buf.toString('utf8'));
    const r = j.result || j.data; if (!r) return buf;
    let changed = false;
    const fix = (o, uk, bk) => {
      const main = o[uk], bak = o[bk];
      if (!main || !Array.isArray(bak) || !isPcdn(main)) return;
      const i = bak.findIndex((x) => x && !isPcdn(x)); if (i < 0) return;
      o[uk] = bak[i]; bak.splice(i, 1); bak.push(main); changed = true;
    };
    (r.durl || []).forEach((d) => fix(d, 'url', 'backup_url'));
    const dash = r.dash || {};
    [...(dash.video || []), ...(dash.audio || [])].forEach((d) => {
      fix(d, 'baseUrl', 'backupUrl'); fix(d, 'base_url', 'backup_url');
    });
    return changed ? Buffer.from(JSON.stringify(j)) : buf;
  } catch { return buf; }
}

globalThis.req = (url, o = {}) => {
  let host = '';
  try { host = new URL(url).hostname.replace(/^\[|\]$/g, ''); } catch { return { content: '', headers: {} }; }
  if (!hostAllowed(host)) return { content: '', headers: {} };
  const id = ++n, hf = path.join(tmp, 'h' + id), bf = path.join(tmp, 'b' + id);
  const a = ['-s', '-k', '--compressed', '-D', hf, '-o', bf, '-b', jar, '-c', jar, '--max-time', String(Math.max(5, Math.min(30, (o.timeout || 15000) / 1000)))];
  if (o.redirect !== 0 && o.redirect !== false) a.push('-L', '--max-redirs', '8', '--proto-redir', '=http,https');
  a.push('--proto', '=http,https');
  const H = o.headers || {};
  for (const [k, v] of Object.entries(H)) a.push('-H', `${k}: ${v}`);
  const ct = Object.entries(H).find(([k]) => k.toLowerCase() === 'content-type')?.[1] || '';
  const method = (o.method || 'GET').toUpperCase();
  let body = o.body;
  if (body === undefined && o.data !== undefined) body = /json/i.test(ct) ? JSON.stringify(o.data) : (typeof o.data === 'string' ? o.data : new URLSearchParams(o.data).toString());
  if (method === 'POST' || body) {
    a.push('-X', method === 'GET' ? 'POST' : method);
    if (body !== undefined) { a.push('--data-binary', typeof body === 'string' ? body : JSON.stringify(body)); if (!ct) a.push('-H', 'Content-Type: application/x-www-form-urlencoded'); }
  }
  a.push(url);
  if (RELAY && (relayHosts.get(host) || 0) > Date.now()) {
    const rr0 = viaRelay(url, method, H, body);
    if (rr0) {
      rr0.body = fixBiliPlayurl(url, rr0.body);
      let c0;
      if (o.buffer === 2) c0 = rr0.body.toString('base64');
      else { let cs = sniff(rr0.body, rr0.headers['content-type']).toLowerCase(); if (cs === 'gb2312') cs = 'gbk'; try { c0 = new TextDecoder(cs).decode(rr0.body); } catch { c0 = rr0.body.toString('utf8'); } }
      return { content: c0, headers: rr0.headers };
    }
  }
  const cr = spawnSync('curl', a, { maxBuffer: 50e6 });
  let buf = Buffer.alloc(0); let headers = {}; let code = 0;
  try { buf = fs.readFileSync(bf); } catch {}
  try {
    const blocks = fs.readFileSync(hf, 'latin1').split(/\r?\n\r?\n/).filter(x => x.trim());
    const last = blocks[blocks.length - 1] || '';
    code = parseInt((last.split(/\r?\n/)[0] || '').split(' ')[1]) || 0;
    last.split(/\r?\n/).slice(1).forEach(l => { const j = l.indexOf(':'); if (j > 0) { const k = l.slice(0, j).toLowerCase(), v = l.slice(j + 1).trim(); headers[k] = headers[k] ? headers[k] + ';' + v : v; } });
  } catch {}
  try { fs.unlinkSync(hf); fs.unlinkSync(bf); } catch {}
  // 地区封锁兜底：超时/被重置/TLS 失败（curl 退出码非 0，且不是 DNS 失败 6、拒绝连接 7）或 403/451 时，
  // 让 Go 端通过 SSH_CMDS_GEO_BLOCK 跳板重试一次。
  const relayWorthy = (cr.status !== 0 && cr.status !== 6 && cr.status !== 7) || code === 403 || code === 451;
  if (RELAY && relayWorthy) {
    const rr = viaRelay(url, method, H, body);
    const origOk = cr.status === 0 && code > 0 && code < 400;
    if (rr && (rr.status < 400 || !origOk)) { buf = rr.body; headers = rr.headers; if (!origOk) relayHosts.set(host, Date.now() + 600000); }
  }
  if (RELAY && !relayWorthy && code > 0 && code < 400 && softGeo(buf)) {
    const rr = viaRelay(url, method, H, body);
    if (rr && rr.status < 400 && !softGeo(rr.body)) { buf = rr.body; headers = rr.headers; }
  }
  buf = fixBiliPlayurl(url, buf);
  let content;
  if (o.buffer === 2) content = buf.toString('base64');
  else {
    let cs = sniff(buf, headers['content-type']).toLowerCase(); if (cs === 'gb2312') cs = 'gbk';
    try { content = new TextDecoder(cs).decode(buf); } catch { content = buf.toString('utf8'); }
  }
  return { content, headers };
};
const store = {};
globalThis.local = { get: (r, k) => store[r + '$' + k], set: (r, k, v) => { store[r + '$' + k] = v; }, delete: (r, k) => { delete store[r + '$' + k]; } };
globalThis.getProxy = () => 'http://127.0.0.1:9978/proxy?do=js';
globalThis.window = globalThis;
