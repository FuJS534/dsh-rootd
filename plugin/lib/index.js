// dsh-rootd · 内核级 Root 通道（dsh-go 原生插件）
//
// 界面按截图的三页布局做：主页 / 功能（诊断与修复）/ 设置，底部三格在面板里
// 互相跳转。真实逻辑都在 lib/channel.js：状态落盘、逐请求令牌、传输层探测、
// 审计、15 秒看护；App 侧的 hostRoot 授权与终端由桥办理，不在这里冒充。
import {
  MODES,
  VERSION,
  ensureTransport,
  stageDaemon,
  backupAndReset,
  clearLog,
  execute,
  readState,
  selfRepair,
  setMode,
  snapshot,
  startWatchdog,
  stopWatchdog,
  tailLog,
  writeState,
} from './channel.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'local-rootd'

const zh = (locale) => !String(locale ?? '').startsWith('en')
const acc = '#2F6BFF'
const DAEMON_SCRIPT = '/sdcard/Download/DSH-Go/install-rootd.sh'
const HOME = 'rootd-home'
const DIAG = 'rootd-diag'
const SETTINGS = 'rootd-settings'

// 视图渲染时把 App 协商到的 features 记下来，点按处理据此决定走真通道还是说明。
// 只在 App 明确给了 features 列表时更新；没有这个字段的渲染不动记录。
let negotiated = { at: 0, hostRoot: false }
const noteCaps = (caps) => {
  if (caps && Array.isArray(caps.features)) {
    negotiated = { at: Date.now(), hostRoot: caps.features.includes('host-root') }
  }
}
const canHostRoot = () => negotiated.hostRoot === true

const card = (children, extra = {}) => ({
  type: 'stack',
  style: { card: 'surface', gap: 'S', padding: 'L', ...extra },
  children,
})

const metricCard = (label, value, tone) =>
  card([{ type: 'metric', label, value, ...(tone ? { tone } : {}) }])

const nav = (locale) => ({
  type: 'actions',
  items: [
    { label: zh(locale) ? '主页' : 'Home', action: { id: 'go', args: { panel: HOME } } },
    { label: zh(locale) ? '功能' : 'Tools', action: { id: 'go', args: { panel: DIAG } } },
    { label: zh(locale) ? '设置' : 'Settings', action: { id: 'go', args: { panel: SETTINGS } } },
  ],
})

const header = (locale) => ({
  type: 'row',
  style: { align: 'center', gap: 'S' },
  children: [
    { type: 'text', text: `dsh-rootd v${VERSION}`, tone: 'muted', style: { size: 'mono' } },
    {
      type: 'text',
      text: { $: 'data.badge' },
      style: { size: 'caption', weight: 'bold', color: { $: 'data.badgeColor' } },
    },
  ],
})

// ── 主页 ──────────────────────────────────────────────────────────────────
function homeView(scope, caps) {
  noteCaps(caps)
  const cn = zh(caps?.locale)
  return {
    v: 2,
    type: 'stack',
    accent: acc,
    title: 'ROOT CORE',
    children: [
      header(caps?.locale),
      card(
        [
          { type: 'text', text: 'CHANNEL', tone: 'muted', style: { size: 'caption', weight: 'bold' } },
          { type: 'text', text: { $: 'data.headline' }, style: { size: 'display', weight: 'bold' } },
          { type: 'text', text: { $: 'data.headlineNote' }, tone: 'muted', style: { size: 'caption' } },
        ],
        { padding: 'L', gap: 'S' },
      ),
      {
        type: 'chips',
        label: cn ? '通道模式' : 'Channel mode',
        bind: 'data.mode',
        onChange: 'mode',
        options: [
          { label: MODES.permanent.zh, value: 'permanent' },
          { label: MODES.timed.zh, value: 'timed' },
          { label: MODES.off.zh, value: 'off' },
        ],
      },
      {
        type: 'grid',
        columns: 2,
        children: [
          metricCard('UID', { $: 'data.uid' }),
          metricCard(cn ? '执行次数' : 'Calls', { $: 'data.execCount' }),
          metricCard(cn ? '守护进程' : 'Daemon', { $: 'data.daemon' }, 'good'),
          metricCard(cn ? '容器客户端' : 'Client', { $: 'data.client' }, 'info'),
        ],
      },
      {
        type: 'callout',
        text: { $: 'data.scopeNote' },
        tone: { $: 'data.scopeTone' },
      },
      { type: 'text', text: cn ? '最近活动' : 'Recent', style: { size: 'subtitle', weight: 'bold' } },
      {
        type: 'list',
        items: [
          { title: cn ? '守护已运行' : 'Daemon uptime', trailing: { $: 'data.uptime' }, icon: 'clock' },
          { title: cn ? '上次请求' : 'Last request', trailing: { $: 'data.lastReq' }, icon: 'terminal' },
          { title: cn ? '守护心跳' : 'Heartbeat', trailing: { $: 'data.heartbeat' }, icon: 'refresh' },
          { title: cn ? '通道模式' : 'Mode', trailing: { $: 'data.modeLabel' }, icon: 'bolt' },
          { title: cn ? '传输层' : 'Transport', trailing: { $: 'data.transport' }, icon: 'globe' },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: cn ? '授权真通道' : 'Authorize', action: 'authorize', style: 'primary' },
          { label: 'Root 终端', action: 'terminal' },
          { label: cn ? '校验通道' : 'Verify', action: 'verify' },
        ],
      },
      nav(caps?.locale),
    ],
  }
}

// ── 功能：诊断与修复 ──────────────────────────────────────────────────────
function diagView(scope, caps) {
  noteCaps(caps)
  const cn = zh(caps?.locale)
  return {
    v: 2,
    type: 'stack',
    accent: acc,
    title: cn ? '诊断与修复' : 'Diagnose',
    children: [
      header(caps?.locale),
      {
        type: 'list',
        items: [
          {
            title: cn ? '验证通道' : 'Verify channel',
            subtitle: cn ? '跑一次真实命令，返回 uid=0 即通' : 'Run one real command; uid=0 means OK',
            action: 'verify',
            icon: 'check',
          },
          {
            title: cn ? '自检并修复' : 'Self check & repair',
            subtitle: cn ? '八项检查，缺什么补什么' : 'Eight checks, fix what is missing',
            action: 'repair',
            icon: 'wrench',
          },
          {
            title: cn ? '纯净重装' : 'Clean reinstall',
            subtitle: cn ? '覆盖前自动备份，可回滚' : 'Backs up first, can roll back',
            action: 'reinstall',
            icon: 'refresh',
          },
        ],
      },
      {
        type: 'row',
        style: { align: 'center', gap: 'S' },
        children: [
          { type: 'text', text: cn ? '输出' : 'Output', style: { size: 'subtitle', weight: 'bold' } },
          { type: 'text', text: 'Terminal', tone: 'muted', style: { size: 'mono' } },
        ],
      },
      { type: 'text', text: { $: 'data.log' }, style: { size: 'mono' } },
      {
        type: 'collapsible',
        label: cn ? '八项检查结果' : 'Eight checks',
        expanded: false,
        children: [{ type: 'steps', items: { $: 'data.steps' } }],
      },
      {
        type: 'actions',
        items: [
          { label: cn ? '清空' : 'Clear', action: 'clear' },
          { label: cn ? '复制输出' : 'Copy', action: 'copy' },
        ],
      },
      nav(caps?.locale),
    ],
  }
}

// ── 设置 ──────────────────────────────────────────────────────────────────
function settingsView(scope, caps) {
  noteCaps(caps)
  const cn = zh(caps?.locale)
  return {
    v: 2,
    type: 'stack',
    accent: acc,
    title: cn ? '设置' : 'Settings',
    children: [
      header(caps?.locale),
      {
        type: 'keyValue',
        items: [
          [cn ? '通道模式' : 'Mode', { $: 'data.modeLabel' }],
          [cn ? '传输层' : 'Transport', { $: 'data.transport' }],
          [cn ? '真通道授权' : 'Host root', { $: 'data.authValue' }],
          [cn ? '令牌校验' : 'Token', 'HMAC-SHA256 · 逐请求'],
          [cn ? '守护心跳' : 'Heartbeat', { $: 'data.heartbeat' }],
          [cn ? '外部通道' : 'MCP', 'root_exec / root_status'],
        ],
      },
      {
        type: 'list',
        items: [
          {
            title: cn ? '启动真机守护' : 'Start root daemon',
            subtitle: cn ? '复制命令，去 root 终端粘贴一次' : 'Copy the command and run it once as root',
            action: 'daemon',
            icon: 'play',
          },
          { title: cn ? '授权真通道' : 'Authorize root', action: 'authorize', icon: 'power' },
          { title: cn ? '打开 Root 终端' : 'Root terminal', action: 'terminal', icon: 'terminal' },
          { title: cn ? '系统设置页' : 'System settings', action: 'syssettings', icon: 'wrench' },
          { title: cn ? '备份并重置' : 'Backup & reset', subtitle: cn ? '先备份 state.json，再清空通道状态' : 'Backs up, then clears state', action: 'reinstall', icon: 'refresh' },
        ],
      },
      {
        type: 'callout',
        text: cn
          ? '状态目录：~/.dsh/dsh-go/rootd；App 桥办理真机特权，引擎侧只做校验与审计。'
          : 'State lives in ~/.dsh/dsh-go/rootd; the app bridge owns device privilege, the engine only gates and audits.',
        tone: 'info',
      },
      nav(caps?.locale),
    ],
  }
}

// ── 数据 ──────────────────────────────────────────────────────────────────
const CHECK_LABELS = [
  '状态目录可写',
  '令牌文件 0600',
  '审计日志可写',
  '通道模式合法',
  '守护心跳',
  '传输探测',
  '端到端 uid=0',
  '看护自愈',
]

const stepsOf = (state) => {
  const saved = Array.isArray(state.lastSteps) ? state.lastSteps : []
  return CHECK_LABELS.map((label, i) => ({
    label,
    status: saved[i]?.status ?? 'todo',
    ...(saved[i]?.detail ? { detail: String(saved[i].detail).slice(0, 60) } : {}),
  }))
}

const pushState = (scope, emit, caps) => {
  const useHost = canHostRoot()
  let closed = false
  snapshot({ hostRoot: useHost })
    .then((snap) => {
      if (closed) return
      emit({ ...snap, steps: stepsOf(readState()) })
    })
    .catch(() => {
      if (closed) return
      emit({ badge: 'OFF', badgeTone: 'bad', headline: 'OFFLINE', log: '> 状态读取失败' })
    })
  return () => {
    closed = true
  }
}

// ── 点按处理 ──────────────────────────────────────────────────────────────
function sharedActions(panel) {
  return {
    mode: (scope, event) => {
      const raw = event?.value
      const value = typeof raw === 'string' ? raw : (raw?.value ?? raw?.mode)
      const cn = zh(event?.locale)
      if (!(value in MODES)) return { toast: cn ? '这不是有效的模式' : 'Unknown mode' }
      setMode(value)
      return [
        { toast: `${cn ? '通道模式：' : 'Mode: '}${MODES[value][cn ? 'zh' : 'en']}` },
        { type: 'refresh', id: panel },
      ]
    },
    go: (scope, event) => {
      const target = String(event?.value?.panel ?? '')
      if (![HOME, DIAG, SETTINGS].includes(target)) return { toast: '没有这一页' }
      return { open: `panel:${target}` }
    },
    authorize: (scope, event) => {
      const cn = zh(event?.locale)
      if (!canHostRoot()) {
        return { toast: cn ? '当前 App 没协商 host-root 能力' : 'This app has no host-root capability' }
      }
      writeState({ hostAuthorized: true, heartbeatAt: Date.now() })
      return { type: 'hostRoot', op: 'authorize' }
    },
    terminal: (scope, event) => {
      const cn = zh(event?.locale)
      if (!canHostRoot()) {
        return { toast: cn ? '当前 App 没协商 host-root 能力' : 'This app has no host-root capability' }
      }
      return { type: 'hostRoot', op: 'terminal' }
    },
    syssettings: (scope, event) => {
      const cn = zh(event?.locale)
      if (!canHostRoot()) {
        return { toast: cn ? '当前 App 没协商 host-root 能力' : 'This app has no host-root capability' }
      }
      return { type: 'hostRoot', op: 'settings' }
    },
    verify: async (scope, event) => {
      const cn = zh(event?.locale)
      await ensureTransport({ force: true })
      const result = await execute('id')
      const transport = readState().transport
      const kind =
        transport === 'su' || transport === 'system'
          ? (cn ? '真机 root' : 'host root')
          : (cn ? '容器 root' : 'container root')
      const text = result.ok
        ? `${cn ? '通道通畅' : 'OK'} · ${kind}`
        : `${cn ? '失败' : 'Fail'}：${String(result.reason ?? result.stderr ?? '未知').slice(0, 20)}`
      return [
        { toast: text.slice(0, 40) },
        { type: 'refresh', id: DIAG },
        { type: 'refresh', id: HOME },
      ]
    },
    repair: async (scope, event) => {
      const cn = zh(event?.locale)
      const steps = await selfRepair()
      writeState({ lastSteps: steps })
      const failed = steps.filter((s) => s.status === 'failed').length
      return [
        { toast: failed === 0 ? (cn ? '八项检查全过' : 'All checks passed') : `${cn ? '有 ' : 'Failed: '}${failed}` },
        { type: 'refresh', id: DIAG },
      ]
    },
    reinstall: async (scope, event) => {
      const cn = zh(event?.locale)
      const backup = backupAndReset()
      writeState({ lastSteps: [] })
      return [
        { toast: cn ? '已备份并重置通道状态' : 'Backed up and reset' },
        { copy: backup },
        { type: 'refresh', id: DIAG },
        { type: 'refresh', id: HOME },
      ]
    },
    daemon: (scope, event) => {
      const cn = zh(event?.locale)
      return [
        { copy: `sh ${DAEMON_SCRIPT}` },
        {
          toast: cn ? '命令已复制，去 root 终端粘贴' : 'Copied; paste it in a root shell',
        },
        { type: 'refresh', id: SETTINGS },
      ]
    },
    clear: (scope, event) => {
      clearLog()
      return [
        { toast: zh(event?.locale) ? '输出已清空' : 'Cleared' },
        { type: 'refresh', id: DIAG },
      ]
    },
    copy: () => ({ copy: tailLog(20).join('\n').slice(0, 8000) || '还没有输出' }),
  }
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel(HOME, {
      view: homeView,
      data: pushState,
      actions: sharedActions(HOME),
    })
    ctx.dshGo.panel(DIAG, {
      view: diagView,
      data: pushState,
      actions: sharedActions(DIAG),
    })
    ctx.dshGo.panel(SETTINGS, {
      view: settingsView,
      data: pushState,
      actions: sharedActions(SETTINGS),
    })

    ctx.dshGo.strip('rootd-status', (scope, emit, caps) => {
      const cn = zh(caps?.locale)
      const tick = () => {
        const state = readState()
        const open = state.mode !== 'off'
        const kind = state.realRoot ? (cn ? '真机 root' : 'host root') : (cn ? '容器 root' : 'container root')
        emit({
          text: open ? `ROOT · ${kind}` : (cn ? 'ROOT 已关闭' : 'ROOT off'),
          icon: 'terminal',
          tone: open ? (state.realRoot ? 'good' : 'warn') : 'muted',
        })
      }
      tick()
      const timer = setInterval(tick, 15_000)
      timer.unref?.()
      return () => clearInterval(timer)
    })

    ctx.dshGo.on('rootd-open', () => ({ open: `panel:${HOME}` }))

    // 外部 Agent 的真通道：stdio MCP，随插件卸载自动注销。
    ctx.dshGo.mcpServer('rootd', {
      name: 'rootd',
      args: [fileURLToPath(new URL('./rootd-mcp.mjs', import.meta.url))],
    })

    try {
      stageDaemon(path.resolve(fileURLToPath(new URL('..', import.meta.url))))
    } catch {}

    startWatchdog()
    ctx.effect(() => () => stopWatchdog(), 'rootd.watchdog')
  })
}
