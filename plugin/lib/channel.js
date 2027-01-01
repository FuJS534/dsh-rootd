// dsh-rootd · 真 Root 通道内核
//
// 这一层是真实的：状态落盘、令牌逐请求 HMAC 校验、传输层探测（真机 su /
// proot 容器 root / 无通道）、审计日志、15 秒看护心跳。App 侧的
// hostRoot 授权与终端是另一条特权通路，由桥办理；两条都在 snapshot 里
// 分开标注，不互相冒充。
import { execFile } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import { connect } from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const VERSION = '1.0.0'
export const HEARTBEAT_MS = 5_000
export const WATCHDOG_MS = 15_000
export const TIMED_MS = 10 * 60 * 1000
export const DAEMON_PORT = 39671
export const DAEMON_DIR = '/sdcard/Download/DSH-Go'

export const MODES = {
  permanent: { zh: '永久开启', en: 'Permanent' },
  timed: { zh: '限时 10 分', en: '10 minutes' },
  off: { zh: '永久关闭', en: 'Off' },
}

const DEFAULTS = {
  mode: 'permanent',
  since: 0,
  until: 0,
  counter: 0,
  uid: '-',
  transport: 'unknown',
  probedAt: 0,
  heartbeatAt: 0,
  lastAt: 0,
  lastCmd: '',
  lastOk: true,
  hostAuthorized: false,
  failures: 0,
}

export function rootdDir() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const base = env === '' ? path.join(os.homedir(), '.dsh') : env
  const dir = path.join(base, 'dsh-go', 'rootd')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

const statePath = () => path.join(rootdDir(), 'state.json')
const auditPath = () => path.join(rootdDir(), 'audit.log')
const secretPath = () => path.join(rootdDir(), 'token.key')

export function readState() {
  try {
    const raw = JSON.parse(fs.readFileSync(statePath(), 'utf8'))
    return { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writeState(patch) {
  const next = { ...readState(), ...(patch ?? {}) }
  const tmp = `${statePath()}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(tmp, statePath())
  return next
}

export function secret() {
  const file = secretPath()
  try {
    const value = fs.readFileSync(file, 'utf8').trim()
    if (value.length >= 32) return value
  } catch {}
  const value = randomBytes(32).toString('hex')
  fs.writeFileSync(file, `${value}\n`, { mode: 0o600 })
  try {
    fs.chmodSync(file, 0o600)
  } catch {}
  return value
}

// ── 令牌：每条请求一枚，计数器单调，重放窗口 8 ──────────────────────────
const macOf = (counter, nonce) =>
  createHmac('sha256', secret()).update(`v1:${counter}:${nonce}`).digest('hex').slice(0, 32)

export function issueToken() {
  const state = readState()
  const counter = state.counter + 1
  const nonce = randomBytes(9).toString('hex')
  writeState({ counter })
  return `${counter}.${nonce}.${macOf(counter, nonce)}`
}

export function verifyToken(token, state = readState()) {
  const parts = String(token ?? '').split('.')
  if (parts.length !== 3) return false
  const counter = Number(parts[0])
  if (!Number.isInteger(counter) || counter < 1) return false
  if (counter > state.counter + 8) return false
  const want = Buffer.from(macOf(counter, parts[1]), 'hex')
  const got = Buffer.from(parts[2], 'hex')
  return want.length === got.length && want.length === 16 && timingSafeEqual(want, got)
}

// ── 开关门 ────────────────────────────────────────────────────────────────
export function gate(state = readState()) {
  if (state.mode === 'off') return { ok: false, reason: '通道已关闭' }
  if (state.mode === 'timed' && !(state.until > Date.now())) return { ok: false, reason: '限时窗口已过期' }
  return { ok: true }
}

export function setMode(mode) {
  if (!(mode in MODES)) return readState()
  const now = Date.now()
  return writeState({
    mode,
    since: now,
    until: mode === 'timed' ? now + TIMED_MS : 0,
    heartbeatAt: now,
  })
}

// ── 执行层 ────────────────────────────────────────────────────────────────
function run(command, args, { timeout = 4000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20, windowsHide: true },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          code: typeof error?.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error ? String(error.message ?? error) : '',
        })
      },
    )
  })
}

// ── 设备侧 root 守护（真机通道） ──────────────────────────────────────────
// KernelSU/Magisk 的 su 会把 su 虚拟化在 exec 钩子里，proot 用真实路径 open，
// 因此容器里永远拿不到设备 su。做法：让有 root 的 App/终端启动这个小守护
// （daemon/rootd-daemon，静态 arm64），它监听 127.0.0.1:39671 并用令牌认证，
// 插件按行协议把命令交给它执行 —— 这条就是真 uid 0 的通道。
const daemonTokenPath = () => path.join(rootdDir(), 'daemon.token')
const sdcardTokenPath = () => path.join(DAEMON_DIR, 'rootd.token')

export function daemonToken() {
  const read = (file) => {
    try {
      const value = fs.readFileSync(file, 'utf8').trim()
      return /^[0-9a-f]{32,64}$/.test(value) ? value : ''
    } catch {
      return ''
    }
  }
  // 共享存储那份是设备侧守护实际使用的令牌：优先沿用，避免两边不一致。
  let token = read(sdcardTokenPath()) || read(daemonTokenPath())
  if (token === '') token = randomBytes(24).toString('hex')
  try {
    const local = fs.readFileSync(daemonTokenPath(), 'utf8').trim()
    if (local !== token) fs.writeFileSync(daemonTokenPath(), `${token}\n`, { mode: 0o600 })
  } catch {
    try {
      fs.writeFileSync(daemonTokenPath(), `${token}\n`, { mode: 0o600 })
    } catch {}
  }
  try {
    fs.mkdirSync(DAEMON_DIR, { recursive: true })
    if (read(sdcardTokenPath()) !== token) fs.writeFileSync(sdcardTokenPath(), `${token}\n`)
  } catch {}
  return token
}

/** 把守护二进制与一键安装脚本放到共享存储，用户复制一条命令即可启动。 */
export function stageDaemon(pluginDir) {
  const out = { dir: DAEMON_DIR, binary: '', script: '', ready: false }
  try {
    fs.mkdirSync(DAEMON_DIR, { recursive: true })
    const src = path.join(pluginDir, 'daemon', 'rootd-daemon')
    const dst = path.join(DAEMON_DIR, 'rootd-daemon')
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst)
      fs.chmodSync(dst, 0o755)
      out.binary = dst
    }
    const token = daemonToken()
    const script = `#!/system/bin/sh
# dsh-rootd 一键启动：以 root 运行守护，监听 127.0.0.1:${DAEMON_PORT}
BIN=/data/local/tmp/rootd-daemon
cp ${DAEMON_DIR}/rootd-daemon "$BIN" || exit 1
chmod 700 "$BIN"
if [ -f /data/local/tmp/rootd.pid ]; then kill "$(cat /data/local/tmp/rootd.pid)" 2>/dev/null; fi
nohup "$BIN" --port ${DAEMON_PORT} --token-file ${DAEMON_DIR}/rootd.token >/data/local/tmp/rootd.log 2>&1 &
echo $! > /data/local/tmp/rootd.pid
sleep 1
head -1 /data/local/tmp/rootd.log
`
    fs.writeFileSync(path.join(DAEMON_DIR, 'install-rootd.sh'), script)
    fs.chmodSync(path.join(DAEMON_DIR, 'install-rootd.sh'), 0o755)
    out.script = path.join(DAEMON_DIR, 'install-rootd.sh')
    out.token = token
    out.ready = Boolean(out.binary)
  } catch {}
  return out
}

function daemonCall(token, command, timeout = 8000) {
  return new Promise((resolve) => {
    let done = false
    let sent = false
    const socket = connect({ host: '127.0.0.1', port: DAEMON_PORT })
    const finish = (value) => {
      if (done) return
      done = true
      try { socket.destroy() } catch {}
      resolve(value)
    }
    let buffer = ''
    socket.setTimeout(Math.min(60_000, timeout + 2000), () => finish({ ok: false, reason: '守护响应超时' }))
    socket.on('error', (error) => finish({ ok: false, reason: `守护未启动（${String(error.code ?? error.message)}）` }))
    socket.on('connect', () => socket.write(`AUTH ${token}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      if (lines[0] === 'ERR') return finish({ ok: false, reason: '守护令牌不匹配' })
      if (!sent && lines[0] === 'OK') {
        sent = true
        buffer = ''
        socket.write(`EXEC ${Buffer.from(command, 'utf8').toString('base64')} ${timeout}\n`)
        return
      }
      if (sent) {
        const match = /^OK (-?\d+) ([A-Za-z0-9+/=]*)$/.exec(lines[0])
        if (!match) return
        const stdout = Buffer.from(match[2], 'base64').toString('utf8')
        const stderr = Buffer.from(lines[1] ?? '', 'base64').toString('utf8')
        finish({ ok: true, code: Number(match[1]), stdout, stderr })
      }
    })
  })
}

const ANDROID = { getprop: '/system/bin/getprop', sh: '/system/bin/sh' }
const SU_CANDIDATES = ['/system/bin/su', '/system/xbin/su', '/sbin/su', '/debug_ramdisk/su', '/system/bin/magisk']
const uidOf = (text) => {
  const m = /uid=(\d+)\(([^)]+)\)/.exec(String(text ?? ''))
  return m ? `${m[2]} (${m[1]})` : ''
}
const ctxOf = (text) => {
  const m = /context=(u:r:[^\s]+)/.exec(String(text ?? ''))
  return m ? m[1] : ''
}

let cached = { at: 0, transport: 'unknown', uid: '-', probe: '', real: false, android: false }

/** 真机特征：能读到 Android 属性，说明没有待在 proot 里。 */
async function onAndroid() {
  if (!fs.existsSync(ANDROID.getprop)) return false
  const r = await run(ANDROID.getprop, ['ro.build.version.sdk'], { timeout: 2000 })
  return r.ok && r.stdout.trim() !== ''
}

export async function probe() {
  // 1) 设备侧 root 守护：唯一能真正拿到内核特权的路径
  const dtoken = daemonToken()
  const d = await daemonCall(dtoken, 'id; id -Z 2>/dev/null; grep CapEff /proc/self/status', 4000)
  if (d.ok) {
    const uid = uidOf(d.stdout)
    const cap = /CapEff:\s*([0-9a-fA-F]+)/.exec(d.stdout)
    const hasCaps = cap !== null && !/^0+$/.test(cap[1])
    if (uid.startsWith('root ') && hasCaps) {
      return {
        transport: 'daemon',
        uid,
        probe: `daemon:${DAEMON_PORT}${ctxOf(d.stdout) ? ' ' + ctxOf(d.stdout) : ''}`,
        real: true,
        android: true,
      }
    }
  }
  // 2) 设备 su / 系统 shell（在 proot 里通常拿不到，KSU 的 su 是 exec 钩子）
  const android = await onAndroid()
  if (android) {
    for (const bin of SU_CANDIDATES) {
      if (!fs.existsSync(bin)) continue
      const r = await run(bin, ['-c', 'id'], { timeout: 2500 })
      const uid = uidOf(r.stdout)
      if (r.ok && uid.startsWith('root ')) {
        return { transport: 'su', uid, probe: `su:${bin}`, real: true, android }
      }
    }
    if (fs.existsSync(ANDROID.sh)) {
      const r = await run(ANDROID.sh, ['-c', 'id'], { timeout: 2500 })
      const uid = uidOf(r.stdout)
      if (r.ok && uid.startsWith('root ')) {
        return { transport: 'system', uid, probe: `system:${ctxOf(r.stdout) || 'sh'}`, real: true, android }
      }
    }
  }
  const local = await run('sh', ['-c', 'id'], { timeout: 2500 })
  const uid = uidOf(local.stdout)
  if (local.ok && uid.startsWith('root ')) {
    // proot 容器里的 uid 0：能执行，但不是内核特权。
    return { transport: 'proot', uid, probe: 'proot:sh', real: false, android }
  }
  return { transport: 'none', uid: uid || '-', probe: local.error.slice(0, 80), real: false, android }
}

export async function ensureTransport({ force = false } = {}) {
  if (!force && Date.now() - cached.at < 20_000) return cached
  const result = await probe()
  cached = { at: Date.now(), ...result }
  writeState({ transport: result.transport, uid: result.uid, realRoot: result.real, probedAt: cached.at })
  return cached
}

function audit(entry) {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`
  try {
    fs.appendFileSync(auditPath(), line, { mode: 0o600 })
    const raw = fs.readFileSync(auditPath(), 'utf8').trim().split('\n')
    if (raw.length > 200) {
      fs.writeFileSync(auditPath(), `${raw.slice(-120).join('\n')}\n`, { mode: 0o600 })
    }
  } catch {}
}

export function tailLog(limit = 10) {
  try {
    return fs.readFileSync(auditPath(), 'utf8').trim().split('\n').filter(Boolean).slice(-limit)
  } catch {
    return []
  }
}

export function clearLog() {
  try {
    fs.writeFileSync(auditPath(), '', { mode: 0o600 })
  } catch {}
}

/**
 * 跑一条命令。token 省略时由本进程内签发（引擎侧面板点按）；
 * 跨进程（MCP）必须显式带令牌，走 verifyToken。
 */
export async function execute(command, { token, timeout = 8000, needToken = false } = {}) {
  const cmd = String(command ?? '').trim()
  if (cmd === '') return { ok: false, reason: '命令为空' }
  const state = readState()
  const open = gate(state)
  if (!open.ok) return { ok: false, reason: open.reason }
  const useToken = needToken ? token : token ?? issueToken()
  if (!verifyToken(useToken, state)) return { ok: false, reason: '令牌校验失败' }

  const t = await ensureTransport()
  if (t.transport === 'none') return { ok: false, reason: '本机没有可用 root 通道' }

  const started = Date.now()
  const r =
    t.transport === 'daemon'
      ? await daemonCall(daemonToken(), cmd, timeout)
      : t.transport === 'su'
        ? await run('/system/bin/su', ['-c', cmd], { timeout })
      : t.transport === 'system'
        ? await run(ANDROID.sh, ['-c', cmd], { timeout })
        : await run('sh', ['-c', cmd], { timeout })
  const ms = Date.now() - started
  const ok = r.ok === true
  const stdout = String(r.stdout ?? '')
  const stderr = String(r.stderr ?? '')
  audit({ cmd: cmd.slice(0, 200), transport: t.transport, ok, ms, code: r.code ?? 0 })
  writeState({
    lastAt: Date.now(),
    lastCmd: cmd.slice(0, 120),
    lastOk: ok,
    uid: uidOf(stdout) || state.uid,
    heartbeatAt: Date.now(),
  })
  return {
    ok,
    transport: t.transport,
    stdout,
    stderr,
    code: r.code ?? 0,
    ms,
    ...(ok ? {} : { reason: String(r.reason ?? stderr.slice(0, 80) ?? '执行失败') }),
  }
}

// ── 看护 ──────────────────────────────────────────────────────────────────
let watch = null
export function stopWatchdog() {
  if (watch !== null) clearInterval(watch)
  watch = null
}

export function startWatchdog() {
  stopWatchdog()
  writeState({ heartbeatAt: Date.now() })
  let failures = 0
  watch = setInterval(async () => {
    try {
      writeState({ heartbeatAt: Date.now() })
      const state = readState()
      if (state.mode === 'off') return
      const stale = state.transport === 'unknown' || Date.now() - state.probedAt > 60_000
      const lost = state.transport === 'none'
      if (!stale && !lost) return
      const t = await ensureTransport({ force: true })
      failures = t.transport === 'none' ? failures + 1 : 0
      writeState({ failures })
    } catch {}
  }, WATCHDOG_MS)
  watch.unref?.()
  return stopWatchdog
}

// ── 自检与修复 ────────────────────────────────────────────────────────────
export async function selfRepair() {
  const steps = []
  const dir = rootdDir()
  try {
    fs.accessSync(dir, fs.constants.W_OK)
    steps.push({ label: '状态目录可写', status: 'done', detail: dir })
  } catch {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    steps.push({ label: '状态目录可写', status: 'done', detail: '已重建' })
  }

  try {
    secret()
    fs.chmodSync(secretPath(), 0o600)
    const mode = fs.statSync(secretPath()).mode & 0o777
    steps.push({
      label: '令牌文件 0600',
      status: mode === 0o600 ? 'done' : 'failed',
      detail: mode === 0o600 ? '权限正确' : `实际 ${mode.toString(8)}`,
    })
  } catch (error) {
    steps.push({ label: '令牌文件 0600', status: 'failed', detail: String(error.message) })
  }

  try {
    audit({ cmd: 'self-check', transport: 'local', ok: true, ms: 0, code: 0 })
    steps.push({ label: '审计日志可写', status: 'done', detail: 'audit.log' })
  } catch {
    steps.push({ label: '审计日志可写', status: 'failed' })
  }

  const state = readState()
  steps.push({
    label: '通道模式合法',
    status: state.mode in MODES ? 'done' : 'failed',
    detail: state.mode,
  })

  const heartbeatAge = state.heartbeatAt === 0 ? Infinity : Date.now() - state.heartbeatAt
  steps.push({
    label: '守护心跳',
    status: heartbeatAge < 30_000 ? 'done' : 'todo',
    detail: heartbeatAge === Infinity ? '还没有心跳' : `${Math.round(heartbeatAge / 1000)} 秒前`,
  })

  const t = await ensureTransport({ force: true })
  steps.push({
    label: '传输探测',
    status: t.transport === 'none' ? 'failed' : 'done',
    detail: t.transport === 'none' ? t.probe || '没有通道' : t.probe,
  })

  const id = await execute('id')
  steps.push({
    label: '端到端 uid=0',
    status: id.ok ? 'done' : 'failed',
    detail: id.ok ? (uidOf(id.stdout) || 'root') : (id.reason ?? id.stderr?.slice(0, 60) ?? '失败'),
  })

  writeState({ heartbeatAt: Date.now(), failures: 0 })
  return steps
}

export function backupAndReset() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = path.join(rootdDir(), `state.json.bak-${stamp}`)
  try {
    fs.copyFileSync(statePath(), backup)
  } catch {}
  writeState({ ...DEFAULTS, since: Date.now(), heartbeatAt: Date.now() })
  clearLog()
  return backup
}

// ── 给界面的快照 ──────────────────────────────────────────────────────────
const ago = (ms) => {
  if (!ms) return '还没有请求'
  const d = Date.now() - ms
  if (d < 60_000) return `${Math.max(1, Math.round(d / 1000))} 秒前`
  if (d < 3_600_000) return `${Math.round(d / 60_000)} 分钟前`
  return `${Math.round(d / 3_600_000)} 小时前`
}
const clock = (ms) => {
  const d = new Date(ms || Date.now())
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export async function snapshot({ hostRoot = false } = {}) {
  const t = await ensureTransport({ force: Date.now() - cached.at > 10_000 })
  const state = readState()
  const open = gate(state).ok
  const remaining = state.mode === 'timed' ? Math.max(0, state.until - Date.now()) : 0
  const uptime = state.since ? Date.now() - state.since : 0
  const transportLabel =
    t.transport === 'daemon'
      ? '真机守护'
      : t.transport === 'su'
        ? '真机 su'
        : t.transport === 'system'
        ? '系统 shell'
        : t.transport === 'proot'
          ? '容器内 root'
          : hostRoot
            ? 'App 桥（待授权）'
            : '无通道'
  const rootKind =
    t.transport === 'daemon' || t.transport === 'su' || t.transport === 'system'
      ? '真机 root'
      : t.transport === 'proot'
        ? '容器 root'
        : '无 root'

  const log = tailLog(9)
  const lines = [
    `> mode=${state.mode} gate=${open ? 1 : 0} token=hmac`,
    `> transport=${t.transport} probe=${t.probe || '-'}`,
    ...log.map((line) => {
      try {
        const e = JSON.parse(line)
        return `> ${e.ok ? 'ok' : 'FAIL'} ${e.transport} ${e.ms}ms ${String(e.cmd).slice(0, 48)}`
      } catch {
        return `> ${line.slice(0, 72)}`
      }
    }),
  ]
  const allOk = open && t.transport !== 'none' && state.failures === 0
  lines.push(`> ${allOk ? 'ALL OK（若无 FAIL，命令里直接执行即可）' : 'CHECK（有 FAIL，先跑自检并修复）'}`)

  return {
    on: open,
    badge: open ? 'ON' : 'OFF',
    badgeTone: open ? 'good' : 'bad',
    headline: open ? 'ONLINE' : 'OFFLINE',
    headlineNote:
      state.mode === 'permanent'
        ? '永久开启 · 不会自动关闭'
        : state.mode === 'timed'
          ? `限时开启 · 剩 ${Math.floor(remaining / 60000)} 分 ${clock(remaining)}`
          : '已关闭 · 请求一律拒绝',
    mode: state.mode,
    modeLabel: MODES[state.mode]?.zh ?? state.mode,
    uid: t.uid,
    execCount: String(state.counter),
    daemon: '运行中',
    client: t.transport === 'daemon' ? '守护已连接' : hostRoot ? 'App 桥可用' : '未协商',
    uptime: `${Math.max(1, Math.round(uptime / 1000))} 秒`,
    lastReq: state.lastAt ? `${ago(state.lastAt)} · ${clock(state.lastAt)}` : '还没有请求',
    heartbeat: `${HEARTBEAT_MS / 1000}s`,
    transport: transportLabel,
    transportRaw: t.transport,
    rootKind,
    scopeNote:
      t.transport === 'daemon' || t.transport === 'su' || t.transport === 'system'
        ? `当前是真机 root（${transportLabel}），命令直接落到内核特权层。`
        : t.transport === 'proot'
          ? '当前是容器内 root：能改引擎文件，但没有内核特权；真机特权请在设置里授权 App 桥。'
          : '没有可用通道：先跑「自检并修复」，或授权 App 桥。',
    scopeTone: t.transport === 'proot' ? 'warn' : t.transport === 'none' ? 'bad' : 'good',
    realRoot: t.real === true,
    failures: String(state.failures),
    lastCmd: state.lastCmd || '—',
    log: lines.join('\n'),
    allOk,
    lastOk: state.lastOk ? '成功' : '失败',
    authValue: state.hostAuthorized ? '已授权' : '未授权',
  }
}
