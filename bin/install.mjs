#!/usr/bin/env node
/**
 * pocket-dsh 安装器
 * ------------------------------------------------------------------
 * 一条命令把插件装进某个 DSH profile，并把「手机该打开哪个网址」喂到眼前。
 *
 *   npx pocket-dsh             装
 *   npx pocket-dsh --check     体检
 *   npx pocket-dsh --list      这台机器上有哪些 profile
 *   npx pocket-dsh --profile desktop
 *
 * 两条装法，优先走官方那条：
 *   A. 有 `dsh` 命令时：把本包打成 tgz，交给 `dsh plugin --profile X add <tgz>`。
 *      它自己会写 dependencies，也会自动把包名加进 dsh.profile.bundles（实测过）。
 *      用 tgz 而不是目录，是因为传目录会变成 junction，源目录一移走插件就断。
 *   B. 没有 `dsh` 时：老办法——拷进 node_modules，手写 package.json 两处 + cordis.patch.yml 一条。
 *
 * 它不做什么：不装 DSH、不装/登录 Tailscale、不替你按重启。这三件只能人来。
 * 安全：动任何文件之前先留 .bak-<时间戳>；重复跑安全（幂等）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir, networkInterfaces, tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const 本包根 = dirname(dirname(fileURLToPath(import.meta.url)))
const 包名 = 'pocket-dsh'
const 默认端口 = 8099
const 时间戳 = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 15)

const 参 = process.argv.slice(2)
const 有 = (k) => 参.includes(k)
const 取 = (k) => { const i = 参.indexOf(k); return i >= 0 ? 参[i + 1] : undefined }

const 家 = process.env.DSH_HOME || join(homedir(), '.dsh')
const profiles目录 = join(家, 'profiles')

const 说 = (...a) => console.log(...a)
const 错 = (...a) => console.error(...a)
const 退 = (码, ...a) => { 错(...a); process.exit(码) }

const 读json = (p) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''))
const 读文 = (p) => readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
const 写json = (p, v) => writeFileSync(p, JSON.stringify(v, null, 2) + '\n', 'utf8')
const 备份 = (p) => { if (existsSync(p)) copyFileSync(p, p + '.bak-' + 时间戳) }
const 有目录 = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const 有文件 = (p) => { try { return statSync(p).isFile() } catch { return false } }

// ── 0. 环境 ─────────────────────────────────────────────────────────
if (!有目录(家)) 退(1, `找不到 ${家}。先装 DeepSeek Harness 并至少打开过一次。`)
if (!有目录(profiles目录)) 退(1, `找不到 ${profiles目录}。DSH 还没生成 profile。`)

const 全部 = readdirSync(profiles目录).filter((n) => 有目录(join(profiles目录, n)))
if (!全部.length) 退(1, `${profiles目录} 里一个 profile 都没有。先在 DSH 里建一个。`)

if (有('--list')) {
    说('这台机器上的 profile：')
    for (const n of 全部) {
        const 装过 = 有目录(join(profiles目录, n, 'node_modules', 包名)) ? '（已装过本插件）' : ''
        说(`  ${n}  ${装过}`)
    }
    process.exit(0)
}

function 选profile() {
    const 指定 = 取('--profile')
    if (指定) {
        const p = 有目录(指定) ? 指定 : join(profiles目录, 指定)
        if (!有目录(p)) 退(1, `没有这个 profile：${指定}`)
        return { 路径: p, 名: p.split(/[\\/]/).pop() }
    }
    if (全部.length === 1) return { 路径: join(profiles目录, 全部[0]), 名: 全部[0] }
    // 多个就看谁刚动过——那通常是你正在用的那间
    const 排 = 全部.map((n) => {
        const p = join(profiles目录, n)
        let m = 0
        try { m = statSync(p).mtimeMs } catch {}
        return { n, p, m }
    }).sort((a, b) => b.m - a.m)
    说(`发现 ${全部.length} 个 profile，选最近动过的那个：${排[0].n}`)
    说('  （想换一个：加 --profile <名字>，或者先 --list 看看）')
    return { 路径: 排[0].p, 名: 排[0].n }
}

const { 路径: profile, 名: profile名 } = 选profile()
const 目标 = join(profile, 'node_modules', 包名)
说(`\nprofile：${profile}`)

// ── 1. --check：只体检，不动东西 ────────────────────────────────────
if (有('--check')) {
    let pk = null
    try { pk = 读json(join(profile, 'package.json')) } catch {}
    let y = ''
    try { y = 读文(join(profile, 'cordis.patch.yml')) } catch {}
    const 项 = [
        ['插件本体在 node_modules 里', 有文件(join(目标, 'lib', 'index.js'))],
        ['package.json: dependencies 里有它', !!(pk && pk.dependencies && pk.dependencies[包名])],
        ['package.json: dsh.profile.bundles 里有它', !!(pk && pk.dsh && pk.dsh.profile && (pk.dsh.profile.bundles || []).includes(包名))],
        ['cordis.patch.yml: 有 insert 条目（或交给包自带的 patch）', new RegExp(`name:\\s*['"]?${包名}['"]?`).test(y) || !!(pk && pk.dsh && pk.dsh.profile && (pk.dsh.profile.bundles || []).includes(包名))],
        ['token.txt 已生成', 有文件(join(家, 'phone-bridge', 'token.txt'))],
    ]
    let 坏 = 0
    for (const [名, 好] of 项) { 说(`  ${好 ? '✓' : '✗'} ${名}`); if (!好) 坏++ }
    if (坏) { 说('\n有缺的。跑一次不带参数的 npx pocket-dsh 就会补齐。'); process.exit(1) }
    说('\n都齐了。如果手机还是连不上，先看 DSH 有没有重启过。')
    process.exit(0)
}

// ── 2. 装 ───────────────────────────────────────────────────────────
function 有命令(名, 参数) {
    try {
        const 命令 = process.platform === 'win32' ? [名, ...参数].join(' ') : null
        const r = 命令
            ? spawnSync(命令, { stdio: 'ignore', timeout: 20000, shell: true })
            : spawnSync(名, 参数, { stdio: 'ignore', timeout: 20000 })
        return r.status === 0
    } catch { return false }
}

function 短hash(p) {
    try {
        const b = readFileSync(p)
        let h = 0
        for (let i = 0; i < b.length; i++) h = (h * 31 + b[i]) >>> 0
        return h.toString(16).padStart(8, '0')
    } catch { return '00000000' }
}

// 对"源码内容"做哈希：tgz 里有文件时间戳，同一份源码打两次包也不一样，不能拿它当指纹
function 源hash() {
    const 份 = []
    const 加 = (p) => { try { 份.push(readFileSync(p)) } catch {} }
    加(join(本包根, 'package.json'))
    加(join(本包根, 'cordis.patch.yml'))
    try {
        for (const 名 of readdirSync(join(本包根, 'lib')).sort()) {
            if (名.endsWith('.js')) 加(join(本包根, 'lib', 名))
        }
    } catch {}
    let h = 0
    for (const b of 份) for (let i = 0; i < b.length; i++) h = (h * 31 + b[i]) >>> 0
    return h.toString(16).padStart(8, '0')
}

function 打tgz(放到) {
    const 台 = join(tmpdir(), 'dsh-pb-pack-' + Date.now())
    const 包 = join(台, 'package')
    mkdirSync(join(包, 'lib'), { recursive: true })
    const 要拷 = ['package.json', 'cordis.patch.yml', 'README.md']
    for (const 名 of 要拷) if (existsSync(join(本包根, 名))) copyFileSync(join(本包根, 名), join(包, 名))
    for (const 名 of readdirSync(join(本包根, 'lib'))) {
        if (名.endsWith('.js')) copyFileSync(join(本包根, 'lib', 名), join(包, 'lib', 名))
    }
    if (有目录(join(本包根, 'bin'))) {
        mkdirSync(join(包, 'bin'), { recursive: true })
        for (const 名 of readdirSync(join(本包根, 'bin'))) {
            if (名.endsWith('.mjs')) copyFileSync(join(本包根, 'bin', 名), join(包, 'bin', 名))
        }
    }
    const r = spawnSync('tar', ['-czf', 放到, '-C', 台, 'package'], { stdio: 'ignore', timeout: 120000 })
    try { rmSync(台, { recursive: true, force: true }) } catch {}
    return r.status === 0 && 有文件(放到)
}

function 装手动() {
    mkdirSync(目标, { recursive: true })
    for (const 名 of ['package.json', 'cordis.patch.yml', 'README.md']) {
        const 源 = join(本包根, 名)
        if (existsSync(源)) copyFileSync(源, join(目标, 名))
    }
    mkdirSync(join(目标, 'lib'), { recursive: true })
    for (const 名 of readdirSync(join(本包根, 'lib'))) {
        if (名.endsWith('.js')) copyFileSync(join(本包根, 'lib', 名), join(目标, 'lib', 名))
    }
    说(`✓ 插件已放进 node_modules/${包名}`)

    const 档 = join(profile, 'package.json')
    if (!existsSync(档)) {
        写json(档, { name: 'dsh-profile-' + profile名, private: true, dependencies: {}, dsh: { profile: { bundles: [] } } })
        说('✓ 新建了 profile 的 package.json（原本没有）')
    }
    const pkg = 读json(档)
    let 改了 = false
    pkg.dependencies = pkg.dependencies || {}
    if (!pkg.dependencies[包名]) { pkg.dependencies[包名] = `file:node_modules/${包名}`; 改了 = true }
    pkg.dsh = pkg.dsh || {}
    pkg.dsh.profile = pkg.dsh.profile || {}
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
    if (!pkg.dsh.profile.bundles.includes(包名)) { pkg.dsh.profile.bundles.push(包名); 改了 = true }
    if (改了) { 备份(档); 写json(档, pkg); 说('✓ package.json：dependencies 和 dsh.profile.bundles 都登记了') }
    else 说('· package.json 里已经登记过，没动')

    const 补丁 = join(profile, 'cordis.patch.yml')
    let yml = existsSync(补丁) ? 读文(补丁) : ''
    if (new RegExp(`name:\\s*['"]?${包名}['"]?`).test(yml)) {
        说('· cordis.patch.yml 里已经登记过，没动')
    } else {
        if (existsSync(补丁)) 备份(补丁)
        const 块 = ['', `# ${包名}：手机浏览器 → 当前这条会话`,
            '# 新条目必须写在 insert 下面。光写 - id/name 会被当成“按 id 覆盖”，id 不存在就静默跳过。',
            '- insert:', '    - id: phone-bridge', `      name: ${包名}`, ''].join('\n')
        writeFileSync(补丁, (yml || '# Your patch layer for this dsh profile.\n').replace(/\s*$/, '\n') + 块, 'utf8')
        说('✓ cordis.patch.yml：加了 - insert: 一条')
    }
}

function 装官方() {
    const 放 = join(profile, 'plugins')
    mkdirSync(放, { recursive: true })
    const 版 = (() => { try { return 读json(join(本包根, 'package.json')).version || '0.0.0' } catch { return '0.0.0' } })()
    const 临时 = join(放, `${包名}-${版}.tmp.tgz`)
    if (!打tgz(临时)) { 说('· 打不出 tgz（没有 tar？），改用手动装法'); return false }
    // 文件名带源码哈希：源码改了但版本号没改，pnpm 也会认成新的（否则它会说 Already up to date）
    const tgz = join(放, `${包名}-${版}-${源hash()}.tgz`)
    try { rmSync(tgz, { force: true }) } catch {}
    try { copyFileSync(临时, tgz); rmSync(临时, { force: true }) } catch { return false }
    // 清掉这台机器上以前留下的旧包，只留当前这份
    try {
        for (const n of readdirSync(放)) {
            if (n.startsWith(包名 + '-') && n.endsWith('.tgz') && join(放, n) !== tgz) rmSync(join(放, n), { force: true })
        }
    } catch {}
    const 命令 = `dsh plugin --profile ${profile名} add "${tgz}"`
    const r = process.platform === 'win32'
        ? spawnSync(命令, { stdio: 'inherit', timeout: 300000, shell: true })
        : spawnSync('dsh', ['plugin', '--profile', profile名, 'add', tgz], { stdio: 'inherit', timeout: 300000 })
    if (r.status !== 0) { 说('· dsh plugin add 没成功，改用手动装法'); return false }
    说('✓ 用 dsh plugin add 装好了（TGZ，不是 junction，源目录移走也不影响）')
    // 官方命令会自动登记 bundles；万一没有，补一次
    const 档 = join(profile, 'package.json')
    const pkg = 读json(档)
    pkg.dsh = pkg.dsh || {}
    pkg.dsh.profile = pkg.dsh.profile || {}
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
    if (!pkg.dsh.profile.bundles.includes(包名)) {
        备份(档); pkg.dsh.profile.bundles.push(包名); 写json(档, pkg)
        说('✓ 补登记了 dsh.profile.bundles')
    }
    return true
}

let 走官方 = false
if (有命令('dsh', ['--version'])) {
    说('· 找到 dsh 命令，走官方装法')
    走官方 = 装官方()
} else {
    说('· 没有 dsh 命令，走手动装法')
}
if (!走官方) 装手动()

// ── 3. 数据目录 + token ─────────────────────────────────────────────
const 数据 = join(家, 'phone-bridge')
mkdirSync(数据, { recursive: true })
const token档 = join(数据, 'token.txt')
let token = ''
if (existsSync(token档)) token = readFileSync(token档, 'utf8').trim()
if (!token || token.length < 16) {
    token = randomBytes(24).toString('hex')
    writeFileSync(token档, token, 'utf8')
    说('✓ 生成了 token')
} else 说('· token 已经有了，没动')
mkdirSync(join(数据, 'uploads'), { recursive: true })

// ── 4. 算网址 ───────────────────────────────────────────────────────
function tailscale地址() {
    try {
        const 出 = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] })
        return 出.split(/\r?\n/).map((s) => s.trim()).find((s) => /^100\.\d+\.\d+\.\d+$/.test(s)) || ''
    } catch { return '' }
}
const 局域网其他 = []
function 局域网地址() {
    const 网 = networkInterfaces()
    // 装了虚拟机、WSL、Docker 的机器上，那些虚拟网卡也占着 192.168/172.16-31 的段，
    // 随手挑第一个就会挑到它们，手机那边就打不开。
    const 虚拟 = /virtualbox|vmware|vethernet|hyper-v|docker|wsl|loopback|tap-|tun|zerotier|tailscale/i
    const 私 = []
    const 任意 = []
    for (const [名, 列] of Object.entries(网)) {
        for (const i of 列 || []) {
            if (i.family !== 'IPv4' || i.internal) continue
            任意.push({ 名, 地址: i.address })
            if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)) 私.push({ 名, 地址: i.address })
        }
    }
    const 排序 = (列) => {
        const 真 = 列.filter((c) => !虚拟.test(c.名))
        const 用 = 真.length ? 真 : 列
        // 家里路由器多半 192.168.x；其次 10.x；172.16-31 是虚拟机/WSL 的常见段，放最后。
        const 段 = (a) => (a.startsWith('192.168.') ? 0 : a.startsWith('10.') ? 1 : 2)
        return 用.slice().sort((a, b) => 段(a.地址) - 段(b.地址))
    }
    const 列 = 排序(私.length ? 私 : 任意)
    if (!列.length) return ''
    for (const c of 列.slice(1)) 局域网其他.push(c.地址)
    return 列[0].地址
}

const ts = tailscale地址()
const lan = ts ? '' : 局域网地址()
const ip = ts || lan || '127.0.0.1'
const 网址 = `http://${ip}:${默认端口}/?t=${token}`

// ── 5. 交代结果 ─────────────────────────────────────────────────────
说('\n──────────── 装好了 ────────────')
if (ts) 说('走 Tailscale（手机在同一个 tailnet 就能连）')
else if (lan) 说('没找到 Tailscale，用局域网地址（手机要和这台电脑连同一个 WiFi）')
else 说('既没有 Tailscale 也没有局域网地址，先在本机浏览器试试')

说(`\n手机打开：\n  ${网址}\n`)
if (局域网其他.length) 说(`（这台机器上还有别的地址：${局域网其他.join('、')}；第一个打不开就换一个）`)
说(`这台电脑上：\n  http://127.0.0.1:${默认端口}/\n`)

try {
    const qr = await import('qrcode-terminal')
    qr.default.generate(网址, { small: true })
    说('（上面这个码，手机相机扫一下就到）')
} catch {
    说('（没装 qrcode-terminal，就把上面那行网址发到手机上）')
}

说('\n最后一步只能你来：**重启 DSH**。')
说('重启完手机页面就通了；头像可以先不设，页面会用默认的。')
说(`\n要卸载：dsh plugin --profile ${profile名} remove ${包名} ，再重启（手动装的见 README）。`)
