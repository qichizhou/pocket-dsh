/**
 * pocket-dsh —— 手机浏览器 → 当前这条会话
 * ------------------------------------------------------------------
 * 入：POST 文字/图片 → agent.followup({ role:'user', ... })
 * 出：监听 session/event 的 assistant/message → 网页轮询 + ntfy 锁屏推送
 *
 * 2026-11-25 加：发图（/api/upload）、往上翻记录（/api/history）、标题和头像
 *
 * 安全：一个 32 字节 token，在 ~/.dsh/phone-bridge/token.txt
 */

import { createServer } from 'node:http'
import { randomUUID, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, appendFileSync, existsSync, readdirSync, statSync, openSync, readSync, closeSync, createReadStream, createWriteStream, unlinkSync } from 'node:fs'
import { join, extname } from 'node:path'
import * as zlib from 'node:zlib'
import { homedir } from 'node:os'

export const name = 'phone-bridge'
export const inject = ['agents', 'sessions']

const 家 = join(homedir(), '.dsh', 'phone-bridge')
const 图目录 = join(家, 'uploads')
const 发目录 = join(家, '发')   // 电脑 → 手机：放在这里的文件，手机上点一下就下载
const 日志路径 = join(家, 'phone-bridge.log')
const 会话目录 = join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')
const 会话根 = join(homedir(), '.dsh', 'sessions')

const NTYF_基础 = 'http://127.0.0.1:2586'
const NTYF_主题 = (() => {
    try { return readFileSync(join(家, 'ntfy-topic.txt'), 'utf8').trim() } catch { return '' }
})()

function 记(说) {
    const 行 = new Date().toISOString() + '  ' + 说 + '\n'
    try { appendFileSync(日志路径, 行) } catch {}
    try { console.log('[phone-bridge] ' + 说) } catch {}
}

function 拿token() {
    try { mkdirSync(家, { recursive: true }) } catch {}
    const p = join(家, 'token.txt')
    try {
        const t = readFileSync(p, 'utf8').trim()
        if (t.length >= 16) return t
    } catch {}
    const t = randomBytes(24).toString('hex')
    try { writeFileSync(p, t, 'utf8') } catch {}
    记('生成了新 token（' + p + '）')
    return t
}

function 抽正文(message) {
    if (!message || !Array.isArray(message.content)) return ''
    const 段 = []
    for (const b of message.content) {
        if (b && b.type === 'text' && typeof b.text === 'string') 段.push(b.text)
    }
    return 段.join('\n').trim()
}

// ── 旧话：直接读 DSH 自己的会话存档，所以重启前的记录也在 ────────────────────
// 真话在事件日志里：~/.dsh/sessions/<工作区段>/session-<id>/session.v4.jsonl.zstd
//   每一帧一个 zstd frame，一行一个事件：
//     user/message      data = { content:[{type:'text',text}], source:{kind}, role, id }
//                       kind 只有 user / qq / phone 是人说的，其余（runtime-context、time-context…）是注入
//     assistant/message data = { turn, step, message:{ content:[{type:'text'|'reasoning',text}] }, … }
// 投影缓存（session_projcache）里的 text 只有 80 字预览，不能用来当记录 —— 只留作兜底。
const 话缓存 = new Map()   // 投影文件 → { key, 话 }
const 日志缓存 = new Map() // 日志文件 → { key, 话 }

function 洗文(原) {
    return String(原 || '').replace(/\[\/?QQ\]/g, '').trim()
}

function 取字(段) {
    if (!Array.isArray(段)) return ''
    const 出 = []
    for (const b of 段) if (b && b.type === 'text' && typeof b.text === 'string') 出.push(b.text)
    return 出.join('\n')
}

function 读一份(p) {          // 兜底：投影缓存里的预览
    let st
    try { st = statSync(p) } catch { return [] }
    const key = st.size + ':' + Math.round(st.mtimeMs)
    const 旧 = 话缓存.get(p)
    if (旧 && 旧.key === key) return 旧.话
    let 话 = []
    try {
        const j = JSON.parse(readFileSync(p, 'utf8'))
        const 面 = (j && j.record && j.record.rows
            && j.record.rows.contextTimeline && j.record.rows.contextTimeline.val
            && j.record.rows.contextTimeline.val.surface) || []
        for (const e of 面) {
            if (!e || (e.cat !== 'user' && e.cat !== 'assistant')) continue
            if (e.name) continue
            const 文 = 洗文(e.text)
            if (!文) continue
            话.push({ t: Number(e.time) || st.mtimeMs, who: e.cat === 'user' ? 'me' : 'her', text: 文 })
        }
    } catch { 话 = [] }
    话缓存.set(p, { key, 话 })
    return 话
}

function 全史预览() {
    let 名 = []
    try { 名 = readdirSync(会话目录).filter((n) => n.startsWith('session-') && n.endsWith('.json')) } catch { return [] }
    let 话 = []
    for (const n of 名) 话 = 话.concat(读一份(join(会话目录, n)))
    return 理一遍(话)
}

function 理一遍(话) {
    话.sort((a, b) => a.t - b.t)
    const 出 = []
    let 上条 = ''
    for (const m of 话) {
        const 键 = m.t + '|' + m.who + '|' + m.text.slice(0, 60)   // 同一条只留一条
        if (键 === 上条) continue
        上条 = 键
        出.push(m)
    }
    return 出
}

function 收一行(行, 话) {
    if (!行) return
    let j
    try { j = JSON.parse(行) } catch { return }          // 半行（这一帧还没写完）
    const d = (j && j.data) || {}
    if (j.type === 'user/message') {
        const 源 = (d.source && d.source.kind) || ''
        if (源 !== 'user' && 源 !== 'qq' && 源 !== 'phone') return
        const 文 = 洗文(取字(d.content))
        if (文) 话.push({ t: Number(j.time) || 0, who: 'me', text: 文 })
    } else if (j.type === 'assistant/message') {
        if (d.interrupted) return
        const 文 = 洗文(取字(d.message && d.message.content))
        if (文) 话.push({ t: Number(j.time) || 0, who: 'her', text: 文 })
    }
}

function 读日志(p) {
    let st
    try { st = statSync(p) } catch { return [] }
    const key = st.size + ':' + Math.round(st.mtimeMs)
    const 旧 = 日志缓存.get(p)
    if (旧 && 旧.key === key) return 旧.话
    const 话 = []
    const 解 = zlib.zstdDecompressSync
    if (typeof 解 === 'function') {
        try {
            const 全 = readFileSync(p)
            let 起 = 0
            let 余 = ''
            while (起 < 全.length) {
                let 块
                try { 块 = 解(全.subarray(起), { info: true }) } catch { break }   // 尾巴上多半是没写完的帧
                const 用 = (块.engine && 块.engine.bytesWritten) || 0
                if (!用 || 用 <= 0) break
                起 += 用
                const 行组 = (余 + 块.buffer.toString('utf8')).split('\n')
                余 = 行组.pop() || ''
                for (const l of 行组) 收一行(l, 话)
            }
            收一行(余, 话)
        } catch { /* 读不出来就走兜底 */ }
    }
    日志缓存.set(p, { key, 话 })
    return 话
}

// 不猜工作区目录名（DSH 进程的 cwd 不一定就是工作区），直接在所有工作区段里找
// 会话目录；给了会话 id 就按 id 认，没给就取最新那份。
function 找日志(会话id) {
    const 原 = String(会话id || '').trim()
    const 目标 = 原 ? [原, 原.startsWith('session-') ? 原.slice(8) : 'session-' + 原] : []
    let 段 = []
    try { 段 = readdirSync(会话根, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return '' }
    const 全部 = []
    for (const d of 段) {
        let 名 = []
        try { 名 = readdirSync(join(会话根, d.name)) } catch { continue }
        for (const n of 名) {
            const p = join(会话根, d.name, n, 'session.v4.jsonl.zstd')
            try { const st = statSync(p); 全部.push({ n, p, m: st.mtimeMs }) } catch {}
        }
    }
    if (!全部.length) return ''
    if (目标.length) {
        const 中 = 全部.find((x) => 目标.includes(x.n))
        if (中) return 中.p
    }
    全部.sort((a, b) => b.m - a.m)
    return 全部[0].p
}

function 全史(会话id) {
    const p = 找日志(会话id)
    const 话 = p ? 读日志(p) : []
    if (话.length) return 理一遍(话)
    return 全史预览()
}

// ── 会话清单（「多对话切换」的第一步：只读）────────────────────────────
// 只解每份日志的开头一段来找标题——整份解一遍太慢，四十个会话要几十秒。
const 题缓存 = new Map()
const 工作区档 = join(homedir(), '.dsh', 'storages', 'workspace.json')

// DSH 记的默认工区：盘上同一个 slug 目录里既有工区自己的会话，也有子代理跑的那些，
// 所以只认 workspace.json 里那份 sessionIds，光看目录名会多出一堆。
function 默认工区() {
    try {
        const j = JSON.parse(readFileSync(工作区档, 'utf8').replace(/^\uFEFF/, ''))
        const 表 = (j && j.tables && j.tables.workspaces) || {}
        const id = String((j && j.global && j.global.defaultWorkspaceId) || '')
        const w = 表[id]
        if (w) {
            const 名 = w.path ? '--' + String(w.path).replace(/[:\\/]+/g, '-') + '--' : ''
            const 集 = new Set((w.sessionIds || []).map((s) => String(s).replace(/^session-/, '')))
            return { 名, 集: 集.size ? 集 : null }
        }
    } catch { /* 读不出来就不筛 */ }
    return { 名: '', 集: null }
}

function 工作区里的会话(当前会话id) {
    const 纯 = String(当前会话id || '').replace(/^session-/, '')
    if (!纯) return null
    let 工 = ''
    try {
        for (const d of readdirSync(会话根, { withFileTypes: true })) {
            if (!d.isDirectory()) continue
            for (const 名 of [纯, 'session-' + 纯]) {
                try { if (statSync(join(会话根, d.name, 名)).isDirectory()) { 工 = d.name; break } } catch {}
            }
            if (工) break
        }
    } catch { return null }
    try {
        const j = JSON.parse(readFileSync(工作区档, 'utf8').replace(/^\uFEFF/, ''))
        const 表 = (j && j.tables && j.tables.workspaces) || {}
        let 选 = ''
        for (const k of Object.keys(表)) {
            const w = 表[k] || {}
            const 名 = '--' + String(w.path || '').replace(/[:\\/]+/g, '-') + '--'
            if (工 && 名 === 工) { 选 = k; break }
        }
        // 认不出当前会话在哪（刚重启、还没人说话）时，退到 DSH 记的默认工区，
        // 这样列表里不会混进别的工区的会话。
        if (!选 && j && j.global && j.global.defaultWorkspaceId) 选 = String(j.global.defaultWorkspaceId)
        const w = 表[选]
        if (w) {
            const 集 = new Set((w.sessionIds || []).map((s) => String(s).replace(/^session-/, '')))
            if (集.size) return 集
        }
    } catch { /* 读不出来就不筛 */ }
    return null
}


function 归档集() {
    try {
        const j = JSON.parse(readFileSync(工作区档, 'utf8').replace(/^\uFEFF/, ''))
        const 列 = (j && j.global && j.global.archivedSessionIds) || []
        return new Set(列.map((s) => String(s).replace(/^session-/, '')))
    } catch { return new Set() }
}

function 首句(行) {
    if (!行 || 行.indexOf('user/message') < 0) return ''
    let j
    try { j = JSON.parse(行) } catch { return '' }
    if (j.type !== 'user/message') return ''
    const d = j.data || {}
    const 源 = (d.source && d.source.kind) || ''
    if (源 !== 'user' && 源 !== 'qq' && 源 !== 'phone') return ''
    const 文 = 洗文(取字(d.content)).replace(/\s+/g, ' ').trim()
    return 文 ? 文.slice(0, 40) : ''
}

function 会话标题(档) {
    const 键 = 档.大小 + ':' + Math.round(档.时间)
    const 旧 = 题缓存.get(档.p)
    if (旧 && 旧.键 === 键) return 旧.题
    let 题 = ''
    try {
        const 长 = Math.min(档.大小, 64 * 1024)
        const 块 = Buffer.alloc(长)
        const fd = openSync(档.p, 'r')
        try { readSync(fd, 块, 0, 长, 0) } finally { closeSync(fd) }
        let 起 = 0
        let 余 = ''
        while (起 < 块.length && !题) {
            let r
            try { r = zlib.zstdDecompressSync(块.subarray(起), { info: true }) } catch { break }
            const 用 = (r.engine && r.engine.bytesWritten) || 0
            if (!用) break
            起 += 用
            const 行组 = (余 + r.buffer.toString('utf8')).split('\n')
            余 = 行组.pop() || ''
            for (const l of 行组) { 题 = 首句(l); if (题) break }
        }
    } catch { /* 读不出来就当没标题 */ }
    if (!题) 题 = '（没有文字记录）'
    题缓存.set(档.p, { 键, 题 })
    return 题
}

let 上次推送 = 0
function 推送(说) {
    if (!NTYF_主题) return
    const 现在 = Date.now()
    if (现在 - 上次推送 < 15000) return
    const 文 = String(说 || '').slice(0, 400)
    if (!文) return
    上次推送 = 现在
    try {
        // 用 JSON 发，不用 Title 头：HTTP 头只能放 ASCII，中文标题到服务端会变成乱码。
        void fetch(NTYF_基础 + '/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: Buffer.from(JSON.stringify({
                topic: NTYF_主题, title: 读标题(), message: 文, priority: 3, tags: ['wave'],
            }), 'utf8'),
        }).catch(() => {})
    } catch {}
}

// 页面和推送显示的名字：读 ~/.dsh/phone-bridge/title.txt，没有就用普通默认名。
// 这样仓库里不带任何私人称呼——自己那份写自己的，别人装上是默认的。
function 读标题() {
    try {
        const t = readFileSync(join(家, 'title.txt'), 'utf8').trim()
        if (t) return t.slice(0, 20)
    } catch {}
    return '手机会话'
}

const 页面 = (端口) => { const 名 = 读标题(); return `<!doctype html>
<html lang="zh"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0f1216">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${名}">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>${名}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; font:16px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif;
         background:#0f1216; color:#e6e9ee; height:100dvh; display:flex; flex-direction:column; }
  header { padding:8px 14px; font-size:13px; color:#9aa3b0; border-bottom:1px solid #1d232b;
           display:flex; gap:10px; align-items:center; }
  #ava { width:30px; height:30px; border-radius:50%; background:#16324a; display:grid;
         place-items:center; font-size:18px; flex:none; overflow:hidden; }
  #ava img { width:100%; height:100%; object-fit:cover; display:block; border-radius:50%; }
  #who { font-size:15px; color:#e6e9ee; }
  #state { margin-left:auto; font-size:12px; color:#7f8794; }
  main { flex:1; overflow-y:auto; padding:14px; display:flex; flex-direction:column; gap:10px; }
  #more { text-align:center; padding:2px 0 4px; }
  .m { max-width:86%; padding:9px 12px; border-radius:14px; white-space:pre-wrap; word-break:break-word; }
  .me { align-self:flex-end; background:#1f6feb; color:#fff; }
  .her { align-self:flex-start; background:#1a1f27; border:1px solid #232a34; }
  .hit { align-self:center; font-size:13px; color:#9aa3b0; padding:4px 0; }
  mark { background:#3b4a2f; color:#e6e9ee; border-radius:3px; }
  form { display:flex; gap:8px; padding:10px 12px calc(10px + env(safe-area-inset-bottom));
         border-top:1px solid #1d232b; background:#0f1216; align-items:flex-end; }
  textarea { flex:1; resize:none; font:16px/1.4 inherit; color:inherit; background:#151a21;
             border:1px solid #232a34; border-radius:12px; padding:10px; max-height:40dvh; }
  button { padding:10px 16px; font:16px inherit; color:#fff; background:#1f6feb; border:0; border-radius:12px; }
  button.ghost { background:#1a1f27; border:1px solid #232a34; padding:10px 12px; }
  button:disabled { opacity:.45; }
</style></head><body>
<header><span id="ava"><img id="ava-img" alt="" style="display:none"></span><span id="who">${名}</span><span id="state">未连</span><button type="button" class="ghost" id="box" title="电脑发来的文件">件</button><button type="button" class="ghost" id="sess" title="换会话">切</button></header>
<div id="pick" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:50">
  <div style="position:absolute;left:0;right:0;bottom:0;max-height:72%;overflow:auto;background:#15181d;border-radius:14px 14px 0 0;padding:12px 14px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <b style="color:#dbe3ee">换一条会话</b>
      <button type="button" class="ghost" id="pick-x">关</button>
    </div>
    <div id="pick-list"></div>
  </div>
</div>
<div id="boxpanel" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:50">
  <div style="position:absolute;left:0;right:0;bottom:0;max-height:72%;overflow:auto;background:#15181d;border-radius:14px 14px 0 0;padding:12px 14px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <b style="color:#dbe3ee">电脑发来的文件</b>
      <button type="button" class="ghost" id="box-x">关</button>
    </div>
    <div id="box-list"></div>
  </div>
</div>
<main id="log"><div id="more" style="display:none"><button type="button" class="ghost" id="morebtn">更早</button></div></main>
<form id="f">
  <button type="button" class="ghost" id="find" title="翻旧话">找</button>
  <button type="button" class="ghost" id="pic" title="发图">图</button>
  <button type="button" class="ghost" id="file2" title="发文件">传</button>
  <textarea id="t" rows="1" placeholder="说点什么…"></textarea>
  <button id="b">发</button>
</form>
<input type="file" id="file" accept="image/*" style="display:none">
<input type="file" id="anyfile" style="display:none">
<script>
let token = localStorage.getItem('pb_token') || '';
try {
  const 网址token = new URLSearchParams(location.search).get('t');
  if (网址token) {
    token = 网址token.trim();
    localStorage.setItem('pb_token', token);
    history.replaceState(null, '', location.pathname);
  }
} catch (e) {}
function 更新头像() {
  const img = document.getElementById('ava-img');
  if (!img) return;
  if (!token) { img.style.display = 'none'; return; }
  img.onerror = () => { img.style.display = 'none'; };
  img.onload = () => { img.style.display = ''; };
  img.src = '/avatar.jpg?t=' + encodeURIComponent(token);
}
更新头像();
let after = 0;
let 当前会话 = localStorage.getItem('pb_sid') || '';
const 会话参数 = () => (当前会话 ? '&sid=' + encodeURIComponent(当前会话) : '');
const log = document.getElementById('log');
const state = document.getElementById('state');

function 画(谁, 文) {
  const d = document.createElement('div');
  d.className = 'm ' + 谁; d.textContent = 文; log.appendChild(d);
  log.scrollTop = log.scrollHeight;
}
function 要token() {
  const t = prompt('粘贴 ~/.dsh/phone-bridge/token.txt 里那串');
  if (t) { token = t.trim(); localStorage.setItem('pb_token', token); 更新头像(); }
}
let 更早 = 0;                                   // 0 表示没有更早的了
const moreRow = document.getElementById('more');
const moreBtn = document.getElementById('morebtn');
function 摆更早(有) { moreRow.style.display = 有 ? '' : 'none'; }
function 造一条(谁, 文) {
  const d = document.createElement('div');
  d.className = 'm ' + 谁; d.textContent = 文;
  return d;
}
async function 载历史() {
  try {
    const r = await fetch('/api/history?limit=80' + 会话参数(), { headers: { 'x-token': token } });
    if (r.status === 401) { state.textContent = '需要 token'; 要token(); return; }
    if (!r.ok) return;
    const j = await r.json();
    for (const m of (j.messages || [])) 画(m.who === 'me' ? 'me' : 'her', m.text);
    更早 = j.before || 0; 摆更早(!!j.more);
    after = j.after || 0;
    log.scrollTop = log.scrollHeight;
  } catch (e) {}
}
async function 载更早() {
  if (!更早) return;
  moreBtn.disabled = true;
  const 旧顶 = log.scrollTop, 旧高 = log.scrollHeight;
  try {
    const r = await fetch('/api/history?limit=60&before=' + 更早 + 会话参数(), { headers: { 'x-token': token } });
    if (!r.ok) return;
    const j = await r.json();
    const 条 = j.messages || [];
    更早 = j.before || 0;
    if (条.length) {
      const 片 = document.createDocumentFragment();
      for (const m of 条) 片.appendChild(造一条(m.who === 'me' ? 'me' : 'her', m.text));
      moreRow.after(片);
      log.scrollTop = 旧顶 + (log.scrollHeight - 旧高);    // 视线停在原来那句话上
    }
    摆更早(!!j.more);
  } catch (e) {} finally { moreBtn.disabled = false; }
}
moreBtn.addEventListener('click', 载更早);
const findBtn = document.getElementById('find');
findBtn.addEventListener('click', async () => {
  const q = prompt('想找哪句话？');
  if (!q || !q.trim()) return;
  findBtn.disabled = true;
  try {
    const r = await fetch('/api/find?limit=40&q=' + encodeURIComponent(q.trim()) + 会话参数(), { headers: { 'x-token': token } });
    if (r.status === 401) { state.textContent = '需要 token'; 要token(); return; }
    if (!r.ok) return;
    const j = await r.json();
    while (log.children.length > 1) log.removeChild(log.lastChild);   // 只留「更早」那一行
    摆更早(false);
    const 头 = document.createElement('div');
    头.className = 'hit';
    头.textContent = '「' + q.trim() + '」共 ' + j.total + ' 条，显示最近 ' + (j.messages || []).length + ' 条';
    log.appendChild(头);
    for (const m of (j.messages || [])) log.appendChild(造一条(m.who === 'me' ? 'me' : 'her', m.text));
    const 回 = document.createElement('button');
    回.type = 'button'; 回.className = 'ghost'; 回.textContent = '回到聊天';
    回.addEventListener('click', async () => {
      while (log.children.length > 1) log.removeChild(log.lastChild);
      await 载历史();
    });
    const 盒 = document.createElement('div');
    盒.className = 'hit'; 盒.appendChild(回);
    log.appendChild(盒);
    log.scrollTop = 0;
  } catch (e) {} finally { findBtn.disabled = false; }
});
async function 轮询() {
  try {
    const r = await fetch('/api/poll?after=' + after, { headers: { 'x-token': token } });
    if (r.status === 401) { state.textContent = '需要 token'; 要token(); return; }
    const j = await r.json();
    state.textContent = '连着';
    for (const m of (j.messages || [])) { 画('her', m.text); }
    if (typeof j.after === 'number') after = j.after;
  } catch (e) { state.textContent = '断了'; }
}
document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const t = document.getElementById('t'); const 文 = t.value.trim();
  if (!文) return;
  t.value = ''; t.style.height = 'auto'; 画('me', 文);
  try {
    const r = await fetch('/api/send', { method:'POST',
      headers: { 'content-type':'application/json', 'x-token': token },
      body: JSON.stringify({ text: 文, sid: 当前会话 }) });
    if (!r.ok) { const j = await r.json().catch(()=>({})); 画('her', '（没发出去：' + (j.error || r.status) + '）'); }
  } catch (e) { 画('her', '（网络断了）'); }
});
const file = document.getElementById('file');
const anyfile = document.getElementById('anyfile');
document.getElementById('pic').addEventListener('click', () => file.click());
document.getElementById('file2').addEventListener('click', () => anyfile.click());
async function 传文件(f, 标) {
  if (!f) return;
  画('me', '［' + 标 + '］' + (f.name || ''));
  try {
    const r = await fetch('/api/upload' + (当前会话 ? '?sid=' + encodeURIComponent(当前会话) : ''), { method:'POST',
      headers: { 'x-token': token, 'x-filename': encodeURIComponent(f.name || 'file'),
                 'content-type': f.type || 'application/octet-stream' },
      body: f });
    if (!r.ok) { const j = await r.json().catch(()=>({})); 画('her', '（没传上去：' + (j.error || r.status) + '）'); }
  } catch (e) { 画('her', '（网络断了）'); }
}
file.addEventListener('change', async () => {
  const f = file.files && file.files[0];
  file.value = '';
  await 传文件(f, '发图');
});
anyfile.addEventListener('change', async () => {
  const f = anyfile.files && anyfile.files[0];
  anyfile.value = '';
  await 传文件(f, '发文件');
});
const ta = document.getElementById('t');
ta.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 'px'; });
if (!token) 要token();
const pick = document.getElementById('pick');
const pickList = document.getElementById('pick-list');
document.getElementById('pick-x').onclick = () => { pick.style.display = 'none'; };
document.getElementById('sess').onclick = async () => {
  pick.style.display = '';
  pickList.textContent = '加载中…';
  try {
    const r = await fetch('/api/sessions', { headers: { 'x-token': token } });
    const j = await r.json();
    pickList.textContent = '';
    for (const s of (j.sessions || [])) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ghost';
      b.style.cssText = 'display:block;width:100%;text-align:left;margin:6px 0;padding:10px;font-size:15px;line-height:1.4';
      const 日 = (() => { try { const d = new Date(s.时间); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0'); } catch (e) { return ''; } })();
      b.textContent = ((s.当前 || s.id === 当前会话) ? '✓ ' : '') + 日 + ' · ' + (s.标题 || '（无标题）') + (s.活着 ? '' : ' · 没开着');
      b.onclick = async () => {
        当前会话 = s.id;
        try { localStorage.setItem('pb_sid', 当前会话); } catch (e) {}
        pick.style.display = 'none';
        log.textContent = '';
        更早 = 0; after = 0;
        await 载历史();
        state.textContent = s.活着 ? '换好了' : '这条没开着：先去电脑上点开它';
      };
      pickList.appendChild(b);
    }
    if (!pickList.children.length) pickList.textContent = '没有可以换的会话';
  } catch (e) { pickList.textContent = '读不到会话列表'; }
};
const boxpanel = document.getElementById('boxpanel');
const boxList = document.getElementById('box-list');
document.getElementById('box-x').onclick = () => { boxpanel.style.display = 'none'; };
document.getElementById('box').onclick = async () => {
  boxpanel.style.display = '';
  boxList.textContent = '读取中…';
  try {
    const r = await fetch('/api/files', { headers: { 'x-token': token } });
    const j = await r.json();
    boxList.textContent = '';
    if (!j.files || !j.files.length) {
      boxList.textContent = '还没有。把文件放进 ' + (j.目录 || '~/.dsh/phone-bridge/发') + ' 就会出现在这里。';
      return;
    }
    for (const f of j.files) {
      const a = document.createElement('a');
      a.href = '/api/file?t=' + encodeURIComponent(token) + '&name=' + encodeURIComponent(f.n);
      a.setAttribute('download', '');
      a.style.cssText = 'display:block;padding:12px 4px;border-bottom:1px solid #232a34;color:#dbe3ee;text-decoration:none;font-size:15px';
      a.textContent = f.n + '　' + (f.大小 >= 1048576 ? (f.大小 / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(f.大小 / 1024)) + 'KB');
      boxList.appendChild(a);
    }
  } catch (e) { boxList.textContent = '读取失败'; }
};
载历史(); setInterval(轮询, 2000);
</script></body></html>` }

export function apply(ctx) {
    try {
        安装(ctx)
    } catch (e) {
        记('装不上（不影响 DSH 本身）：' + String((e && e.stack) || e))
    }
}

function 安装(ctx) {
    const 端口 = Number(process.env.DSH_PHONE_PORT || 8099)
    const 绑定 = String(process.env.DSH_PHONE_HOST || '0.0.0.0')
    // 手机 → 电脑的上限。因为现在是边收边写盘，不占内存，所以可以给大；想改就设 DSH_PHONE_UPLOAD_MAX（字节）。
    const 上传上限 = Number(process.env.DSH_PHONE_UPLOAD_MAX || 512 * 1024 * 1024)
    const token = 拿token()
    try { mkdirSync(图目录, { recursive: true }) } catch {}

    // 演示模式：~/.dsh/phone-bridge/demo.txt 存在时，页面干净、发的话不进会话。给外人试的时候用。
    const 演示中 = () => existsSync(join(家, 'demo.txt'))

    let 序号 = 0
    const 缓冲 = []          // { seq, who:'me'|'her', text, at }
    let 最近会话 = ''

    function 找agent(id) {
        const 原 = String(id == null ? '' : id).trim()
        if (!原) return undefined
        const 候选 = [原]
        if (原.startsWith('session-')) 候选.push(原.slice(8))
        else 候选.push('session-' + 原)
        for (const 一个 of 候选) {
            try {
                const a = ctx.agents.get(一个)
                if (a !== undefined && a !== null) return a
            } catch {}
        }
        return undefined
    }

    function 记一条(谁, 文, sessionId) {
        if (!文) return
        序号 = 序号 + 1
        缓冲.push({ seq: 序号, who: 谁, text: 文, at: Date.now() })
        if (缓冲.length > 400) 缓冲.splice(0, 缓冲.length - 400)
        if (sessionId) 最近会话 = sessionId
    }

    // 盘上有哪些会话、哪些是「活着的」（活着的才投得进消息）、哪个是现在这条。
    function 列会话(都要) {
        let 段 = []
        try { 段 = readdirSync(会话根, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return [] }
        const 表 = []
        for (const d of 段) {
            let 名 = []
            try { 名 = readdirSync(join(会话根, d.name)) } catch { continue }
            for (const n of 名) {
                const p = join(会话根, d.name, n, 'session.v4.jsonl.zstd')
                let st
                try { st = statSync(p) } catch { continue }
                表.push({ id: n, 工作区: d.name, p, 大小: st.size, 时间: st.mtimeMs })
            }
        }
        表.sort((a, b) => b.时间 - a.时间)
        const 归 = 归档集()
        const 工 = 默认工区()
        const 允许 = 工.集
        const 出 = 表.map((x) => {
            let 活 = false
            try { 活 = !!找agent(x.id) } catch {}
            const 纯 = String(x.id).replace(/^session-/, '')
            return {
                id: x.id,
                标题: 会话标题(x),
                时间: new Date(x.时间).toISOString(),
                大小KB: Math.round(x.大小 / 1024),
                归档: 归.has(纯),
                本工作区: 允许 ? 允许.has(纯) : true,
                活着: 活,
                当前: x.id === 最近会话,
            }
        })
        // 默认只给「这个工作区里的、没归档的、说过话的」——就是界面上能看见的那几间。
        return 都要 ? 出 : 出.filter((s) => s.本工作区 && !s.归档 && s.标题 !== '（没有文字记录）')
    }

    function 记一轮(session, event) {
        try {
            const id = String((session && session.id) || '')
            if (!id) return
            const d = (event && event.data) || {}
            if (event && event.type === 'assistant/message') {
                if (d.interrupted) return
                const 文 = 抽正文(d.message)
                if (!文) return
                记一条('her', 文, id)
                推送(文)
            } else if (event && event.type === 'user/message') {
                // user/message 跟 assistant/message 形状不一样：它把字放在 data.content，
                // 没有 data.message。以前照 assistant 那样取，永远取到空——手机上看不到自己说的话。
                // 另外必须看 source.kind：runtime-context / time-context 这些注入也是 user/message。
                const 源 = (d.source && d.source.kind) || ''
                if (源 !== 'user' && 源 !== 'qq' && 源 !== 'phone') return
                const 文 = 洗文(取字(d.content))
                记一条('me', 文, id)
            }
        } catch (e) { 记('记一轮出错：' + (e && e.message)) }
    }

    const 收线 = ctx.on('session/event', 记一轮)

    // 重启之后还没人说过话时，最近会话是空的，手机就投不进去（以前只能先在电脑上打一句）。
    // 开工时先认一条：现在活着的、最近的那条。认不出来也没关系，发的时候还会再试一次。
    try {
        const 活 = 列会话(false).filter((s) => s.活着)
        if (活.length) 最近会话 = String(活[0].id).replace(/^session-/, '')
    } catch { /* 认不出来就等第一条消息 */ }

    function 回(res, 码, 体, 类型) {
        res.writeHead(码, { 'content-type': 类型 || 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(体)
    }
    const 拒绝 = (res) => 回(res, 401, JSON.stringify({ error: 'token 不对' }))

    function 读体(req) {
        return new Promise((resolve) => {
            let 数据 = ''
            req.on('data', (c) => { 数据 += c; if (数据.length > 1e6) req.destroy() })
            req.on('end', () => { try { resolve(JSON.parse(数据 || '{}')) } catch { resolve({}) } })
            req.on('error', () => resolve({}))
        })
    }
    // 下载时给个像样的 content-type；认不出来就按二进制发，手机上照样能存下来。
    function 类型(p) {
        const e = extname(p || '').toLowerCase()
        const 表 = {
            '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
            '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
            '.webp': 'image/webp', '.svg': 'image/svg+xml',
            '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
            '.wav': 'audio/wav', '.pdf': 'application/pdf', '.zip': 'application/zip',
            '.apk': 'application/vnd.android.package-archive',
        }
        return 表[e] || 'application/octet-stream'
    }

    // 边收边写盘。以前是先攒进内存再写，所以只能给 25MB；现在不占内存，几百 MB 也吃得下。
    // 中途失败（太大/断开）会把半截文件删掉，不留垃圾。
    function 存到盘(req, 路径, 上限) {
        return new Promise((resolve, reject) => {
            const 出 = createWriteStream(路径)
            let 长 = 0
            let 完 = false
            // 别急着掐断连接：超限时也要把「文件太大」这句话回给手机，否则对方只看到连接被重置。
            const 失败 = (e, 留连接) => {
                if (完) return
                完 = true
                try { req.unpipe(出) } catch {}
                try { 出.destroy() } catch {}
                try { unlinkSync(路径) } catch {}
                if (!留连接) { try { req.destroy() } catch {} } else { try { req.resume() } catch {} }
                reject(e)
            }
            req.on('data', (c) => {
                if (完) return
                长 += c.length
                if (长 > 上限) { 失败(new Error('太大了'), true); return }
                if (!出.write(c)) { req.pause(); 出.once('drain', () => { if (!完) req.resume() }) }
            })
            req.on('end', () => { if (完) return; 完 = true; 出.end(() => resolve(长)) })
            req.on('error', 失败)
            出.on('error', 失败)
        })
    }

    async function 转入文字(文, 指定) {
        let 目标 = String(指定 || 最近会话 || '').trim()
        let agent = 找agent(目标)
        if (!agent && !String(指定 || '').trim()) {
            // 只在「你没指定」时才退一步找活着的会话。
            // 指定了却找不到，就直说找不到——绝不把话投到别的会话里去。
            let 候选 = []
            try { 候选 = 列会话(false).filter((s) => s.活着).map((s) => s.id) } catch {}
            for (const id of 候选) {
                const a = 找agent(id)
                if (a) { 目标 = id; agent = a; break }
            }
        }
        if (!agent) return { ok: false, 说: '找不到活着的会话：' + (目标 || '（还没见到任何会话）') }
        if (目标) 最近会话 = String(目标).replace(/^session-/, '')
        await agent.followup({
            id: randomUUID(), role: 'user',
            content: [{ type: 'text', text: 文 }],
            source: { kind: 'phone' },
        })
        return { ok: true }
    }

    const 服务 = createServer(async (req, res) => {
        try {
            const u = new URL(req.url || '/', 'http://x')
            if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
                return 回(res, 200, 页面(端口), 'text/html; charset=utf-8')
            }
            if (req.method === 'GET' && u.pathname === '/avatar.jpg') {
                const 凭 = req.headers['x-token'] || u.searchParams.get('t') || ''
                if (凭 !== token) return 拒绝(res)
                try {
                    const 图 = readFileSync(join(家, 'avatar.jpg'))
                    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' })
                    return res.end(图)
                } catch { return 回(res, 404, 'no avatar') }
            }
            if (req.method === 'GET' && u.pathname === '/api/file') {
                // 下载是点链接，带不了请求头，所以 token 允许走查询串（跟头像同一条路）。
                const 凭 = req.headers['x-token'] || u.searchParams.get('t') || ''
                if (凭 !== token) return 拒绝(res)
                const 名 = String(u.searchParams.get('name') || '')
                if (!名 || 名.indexOf('/') >= 0 || 名.indexOf('\\') >= 0 || 名.indexOf('..') >= 0) {
                    return 回(res, 400, JSON.stringify({ error: '文件名不对' }))
                }
                const p = join(发目录, 名)
                let st
                try { st = statSync(p) } catch { return 回(res, 404, JSON.stringify({ error: '没有这个文件' })) }
                if (!st.isFile()) return 回(res, 404, JSON.stringify({ error: '不是文件' }))
                res.writeHead(200, {
                    'content-type': 类型(名),
                    'content-length': st.size,
                    // 中文名要按 RFC 5987 编，否则安卓会存成一串乱码
                    'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(名),
                    'cache-control': 'no-store',
                })
                // 流式发，不整块读进内存——传几百 MB 的视频也不会把进程撑住
                return createReadStream(p).pipe(res)
            }
            if (req.headers['x-token'] !== token) return 拒绝(res)

            if (req.method === 'GET' && u.pathname === '/api/files') {
                // 电脑 → 手机：只列「发」目录里的文件，别的目录一律不碰。
                let 表 = []
                try {
                    mkdirSync(发目录, { recursive: true })
                    表 = readdirSync(发目录).map((n) => {
                        try {
                            const st = statSync(join(发目录, n))
                            return st.isFile() ? { n: n, 大小: st.size, 时间: st.mtimeMs } : null
                        } catch { return null }
                    }).filter(Boolean).sort((a, b) => b.时间 - a.时间)
                } catch { }
                return 回(res, 200, JSON.stringify({ total: 表.length, 目录: 发目录, files: 表 }))
            }
            if (req.method === 'GET' && u.pathname === '/api/history') {
                if (演示中()) return 回(res, 200, JSON.stringify({ messages: [], before: 0, more: false, total: 0, after: 序号, demo: true }))
                const 限 = Math.min(200, Math.max(10, Number(u.searchParams.get('limit') || 80)))
                const 末 = Number(u.searchParams.get('before') || 0)   // 0 = 从最新往前取
                const 全 = 全史(String(u.searchParams.get('sid') || '').trim() || 最近会话)
                const 止 = 末 > 0 ? Math.min(末, 全.length) : 全.length
                const 起 = Math.max(0, 止 - 限)
                const 段 = 全.slice(起, 止)
                return 回(res, 200, JSON.stringify({
                    messages: 段.map((m) => ({ who: m.who, text: m.text, t: m.t })),
                    before: 起,
                    more: 起 > 0,
                    total: 全.length,
                    after: 序号,
                }))
            }
            if (req.method === 'GET' && u.pathname === '/api/find') {
                if (演示中()) return 回(res, 200, JSON.stringify({ q: '', total: 0, messages: [], demo: true }))
                const q = String(u.searchParams.get('q') || '').trim()
                if (!q) return 回(res, 400, JSON.stringify({ error: '要搜什么' }))
                const 限 = Math.min(200, Math.max(5, Number(u.searchParams.get('limit') || 40)))
                const 低 = q.toLowerCase()
                const 中 = []
                for (const m of 全史(String(u.searchParams.get('sid') || '').trim() || 最近会话)) {
                    if (m.text.toLowerCase().indexOf(低) >= 0) 中.push({ who: m.who, text: m.text, t: m.t })
                }
                return 回(res, 200, JSON.stringify({ q, total: 中.length, messages: 中.slice(-限) }))
            }
            if (req.method === 'GET' && u.pathname === '/api/poll') {
                if (演示中()) return 回(res, 200, JSON.stringify({ messages: [], after: 序号, demo: true }))
                const after = Number(u.searchParams.get('after') || 0)
                return 回(res, 200, JSON.stringify({
                    messages: 缓冲.filter((m) => m.seq > after && m.who === 'her'),
                    after: 序号,
                }))
            }
            if (req.method === 'POST' && u.pathname === '/api/send') {
                const 体 = await 读体(req)
                const 文 = String(体.text || '').trim()
                if (!文) return 回(res, 400, JSON.stringify({ error: '空的' }))
                if (演示中()) { 记('演示模式收到一句，没有转给会话：「' + 文.slice(0, 40) + '」'); return 回(res, 200, JSON.stringify({ ok: true, demo: true })) }
                const r = await 转入文字(文, String(体.sid || '').trim())
                if (!r.ok) return 回(res, 409, JSON.stringify({ error: r.说 }))
                记('手机 → 会话：「' + 文.slice(0, 40) + '」')
                return 回(res, 200, JSON.stringify({ ok: true }))
            }
            if (req.method === 'POST' && u.pathname === '/api/upload') {
                let 名 = 'photo.jpg'
                try { 名 = decodeURIComponent(String(req.headers['x-filename'] || 'photo.jpg')) } catch {}
                名 = 名.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(-60)
                // 保住原来的文件名，否则传过来的每个文档都只剩一串时间戳
                const 存 = join(图目录, new Date().toISOString().replace(/[:.]/g, '-') + '-' + 名)
                try { mkdirSync(图目录, { recursive: true }) } catch {}
                let 字节
                try { 字节 = await 存到盘(req, 存, 上传上限) } catch (e) {
                    return 回(res, 413, JSON.stringify({ error: '文件太大（上限 ' + Math.round(上传上限 / 1048576) + 'MB）' }))
                }
                if (!字节) return 回(res, 400, JSON.stringify({ error: '没有内容' }))
                记('收到文件：' + 存 + '（' + Math.round(字节 / 1024) + 'KB）')
                // 文件也要跟文字一样，投到手机当前选的那一间。
                // 不传 sid 的话会落到「最近说话的那间」——切回旧会话以后再发，就发到别处去了。
                const r = await 转入文字('[发来一个文件，在 ' + 存 + ']', String(u.searchParams.get('sid') || '').trim())
                if (!r.ok) return 回(res, 409, JSON.stringify({ error: r.说, path: 存 }))
                return 回(res, 200, JSON.stringify({ ok: true, path: 存 }))
            }
            if (req.method === 'GET' && u.pathname === '/api/sessions') {
                const 全 = u.searchParams.get('all') === '1'
                const 表 = 列会话(全)
                return 回(res, 200, JSON.stringify({ total: 表.length, 含归档: 全, 当前: 最近会话, sessions: 表 }))
            }
            if (req.method === 'GET' && u.pathname === '/api/health') {
                return 回(res, 200, JSON.stringify({ ok: true, session: 最近会话, buffered: 缓冲.length }))
            }
            return 回(res, 404, JSON.stringify({ error: '没有这个路由' }))
        } catch (e) {
            记('路由出错：' + (e && e.message))
            try { 回(res, 500, JSON.stringify({ error: String((e && e.message) || e) })) } catch {}
        }
    })

    服务.on('error', (e) => 记('服务出错：' + (e && e.message)))
    服务.listen(端口, 绑定, () => {
        记('在 http://' + 绑定 + ':' + 端口 + ' 上听着（token 在 ~/.dsh/phone-bridge/token.txt）')
    })

    ctx.effect(() => () => {
        try { if (typeof 收线 === 'function') 收线() } catch {}
        try { 服务.close() } catch {}
        记('关掉了')
    })
}
