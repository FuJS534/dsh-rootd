// dsh-rootd 的外部 Agent 通道：一个 stdio MCP 服务器。
//
// 由 ctx.dshGo.mcpServer() 注册，App 把它作为共享 MCP 交给外部 Agent 后端
// （Claude Code / Codex 之类）。协议手写，不引第三方依赖；每条请求在进程内
// 签发一次性令牌再交给 channel.execute 校验，跨进程的写入都落在同一个状态目录。
import { createInterface } from 'node:readline'
import { execute, issueToken, snapshot, VERSION } from './channel.js'

const PROTOCOL = '2024-11-05'
const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

const TOOLS = [
  {
    name: 'root_exec',
    description:
      '在 root 通道里执行一条 shell 命令。通道关闭时会被拒绝；返回 stdout/stderr 与退出码。注意：通道可能是容器内 root（无内核特权），root_status 会说明当前是哪一种。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令（单行，避免交互式程序）' },
        timeout_ms: { type: 'integer', minimum: 1000, maximum: 60000, description: '超时毫秒，默认 8000' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'root_status',
    description: '读取 root 通道当前状态：开关、传输层、uid、执行次数、最近活动与最近输出。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
]

async function callTool(name, args) {
  if (name === 'root_exec') {
    const command = String(args?.command ?? '')
    const timeout = Number.isInteger(args?.timeout_ms) ? args.timeout_ms : 8000
    const token = issueToken()
    const result = await execute(command, { token, timeout, needToken: true })
    if (!result.ok && result.reason) return { content: [{ type: 'text', text: `拒绝：${result.reason}` }], isError: true }
    const body = [
      `$ ${command}`,
      `transport=${result.transport} exit=${result.code} ${result.ms}ms`,
      result.stdout.trim() ? result.stdout.trimEnd() : '',
      result.stderr.trim() ? `stderr:\n${result.stderr.trimEnd()}` : '',
    ]
      .filter(Boolean)
      .join('\n')
    return { content: [{ type: 'text', text: body }], isError: !result.ok }
  }
  if (name === 'root_status') {
    const snap = await snapshot()
    const text = [
      `dsh-rootd ${VERSION}`,
      `通道：${snap.on ? '开启' : '关闭'}（${snap.modeLabel}）`,
      `UID：${snap.uid}　执行次数：${snap.execCount}`,
      `传输：${snap.transport}　心跳：${snap.heartbeat}`,
      `最近：${snap.lastReq}　${snap.lastCmd}`,
    ].join('\n')
    return { content: [{ type: 'text', text }] }
  }
  return { content: [{ type: 'text', text: `没有这个工具：${name}` }], isError: true }
}

const handle = async (message) => {
  const { id, method, params } = message ?? {}
  if (typeof method !== 'string') return
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: { name: 'dsh-rootd', version: VERSION },
    })
  }
  if (method.startsWith('notifications/')) return
  if (method === 'ping') return reply(id, {})
  if (method === 'tools/list') return reply(id, { tools: TOOLS })
  if (method === 'tools/call') {
    try {
      const result = await callTool(params?.name, params?.arguments)
      return reply(id, result)
    } catch (error) {
      return fail(id, -32603, `执行失败：${String(error?.message ?? error)}`)
    }
  }
  return fail(id, -32601, `不支持的方法：${method}`)
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const text = line.trim()
  if (text === '') return
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON 解析失败' } })
  }
  void handle(message)
})
