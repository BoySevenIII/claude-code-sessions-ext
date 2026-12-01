import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pasteToPane, tmux } from './live-session.js'

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/

interface Agent { sessionId?: string; pid?: number; kind?: string; status?: string; waitingFor?: string; cwd?: string; name?: string }

function agentsJson(): Promise<Agent[]> {
  return new Promise((resolve, reject) => {
    const binary = process.env.CLAUDE_BIN || join(homedir(), '.local', 'bin', 'claude')
    const child = spawn(binary, ['agents', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let error = ''
    let done = false
    const finish = (cause?: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (cause) reject(cause)
      else {
        try {
          const parsed: unknown = JSON.parse(output)
          if (!Array.isArray(parsed)) throw new Error('claude agents --json did not return an array')
          resolve(parsed as Agent[])
        } catch (e) { reject(e) }
      }
    }
    const timer = setTimeout(() => { child.kill(); finish(new Error('claude agents --json timed out')) }, 20_000)
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      output += part
      if (output.length > 1_000_000) { child.kill(); finish(new Error('Claude agent list is too large')) }
    })
    child.stderr.setEncoding('utf8').on('data', (part: string) => { error += part.slice(0, 1000) })
    child.on('error', (cause) => finish(cause))
    child.on('close', (code) => finish(code === 0 ? undefined : new Error(`claude agents --json failed: ${error.slice(0, 200)}`)))
  })
}

async function ancestorPids(pid: number): Promise<Set<number>> {
  const chain = new Set<number>()
  for (let current = pid, depth = 0; current > 1 && depth < 64 && !chain.has(current); depth++) {
    chain.add(current)
    try {
      const stat = await readFile(`/proc/${current}/stat`, 'utf8')
      current = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1])
    } catch { break }
  }
  return chain
}

/**
 * The tmux server socket a process runs under, from `TMUX` in its environment
 * (`<socket path>,<server pid>,<session index>`). Walks up the process chain,
 * nearest first. undefined → no tmux in the environment: use the default server.
 */
async function tmuxSocketOf(chain: Set<number>): Promise<string | undefined> {
  for (const pid of chain) {
    try {
      const env = (await readFile(`/proc/${pid}/environ`)).toString('utf8').split('\0')
      const value = env.find((item) => item.startsWith('TMUX='))?.slice('TMUX='.length)
      const parts = value ? value.split(',') : []
      if (parts.length >= 3) {
        const socket = parts.slice(0, -2).join(',')
        if (socket.startsWith('/')) return socket
      }
    } catch { /* Process gone or unreadable: try its parent. */ }
  }
  return undefined
}

export async function listActiveClaudeSessions() {
  return (await agentsJson()).filter((a) => a.kind === 'interactive' && UUID.test(a.sessionId || '') && Number.isSafeInteger(a.pid) && a.pid! > 1)
    .map((a) => ({ session_id: a.sessionId!, pid: a.pid!, status: a.status, waiting_for: a.waitingFor, name: a.name, cwd: a.cwd }))
}

/** A live Claude session resolved to its tmux pane on its own tmux server. */
interface ResolvedPane { pid: number; paneId: string; socket?: string; historyLines: number; alternateScreen: boolean }

/**
 * Find the tmux pane of a live Claude session by UUID — no pane ID from the caller.
 * The session may run on its own tmux server (`tmux -L <name>`); every lookup goes
 * to that server only. `requireIdle` guards input; reading does not need it.
 */
async function resolveSessionPane(sessionId: string, requireIdle: boolean): Promise<ResolvedPane> {
  if (!UUID.test(sessionId)) throw new Error('Invalid Claude Session ID')
  const agents = await listActiveClaudeSessions()
  const agent = agents.find((item) => item.session_id === sessionId)
  if (!agent) throw new Error('Claude session is not active; refresh the session list after /clear')
  if (requireIdle && agent.status !== 'idle') throw new Error(`Claude is ${agent.status || 'in an unknown state'}; sending could answer a dialog or interrupt work`)
  const chain = await ancestorPids(agent.pid)
  if (!chain.has(agent.pid)) throw new Error('Claude process has exited')
  const socket = await tmuxSocketOf(chain)
  const rows = await tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{pane_id}\t#{session_name}\t#{pane_current_command}\t#{pane_dead}\t#{history_size}\t#{alternate_on}'], undefined, socket)
  const panes = rows.split('\n').filter(Boolean).map((line) => {
    const [panePid, paneId, name, command, dead, history, alternate] = line.split('\t')
    return { panePid: Number(panePid), paneId, name, command, dead, history: Number(history) || 0, alternate: alternate === '1' }
  })
  let pane = panes.find((item) => chain.has(item.panePid) && item.dead === '0')
  if (!pane) {
    // Claude's own registry is a fallback for tmux layouts with an unusual process tree.
    try {
      const registry = JSON.parse(await readFile(join(homedir(), '.claude', 'sessions', `${agent.pid}.json`), 'utf8'))
      const id = String(registry.tmux || '').match(/%[0-9]+$/)?.[0]
      pane = panes.find((item) => item.paneId === id && item.dead === '0')
    } catch { /* No native registry entry */ }
  }
  if (!pane) throw new Error('Active Claude process has no matching tmux pane')
  return { pid: agent.pid, paneId: pane.paneId, socket, historyLines: pane.history, alternateScreen: pane.alternate }
}

export async function sendToSessionId(sessionId: string, message: string) {
  const { pid, paneId, socket } = await resolveSessionPane(sessionId, true)
  // Re-check the agent and pane before paste; the caller never supplies a pane.
  const current = (await listActiveClaudeSessions()).find((item) => item.session_id === sessionId)
  if (!current || current.pid !== pid || current.status !== 'idle') {
    throw new Error('Claude session changed state while resolving its pane')
  }
  const liveRows = await tmux(['list-panes', '-a', '-F', '#{pane_id}\t#{pane_dead}'], undefined, socket)
  if (!liveRows.split('\n').includes(`${paneId}\t0`)) throw new Error('Claude pane disappeared before delivery')
  await pasteToPane(paneId, message, socket)
  return { sent: true as const, session_id: sessionId, pid }
}

export const MAX_SCROLLBACK = 2_000
/** Upper bound of text returned to the caller; the tail is kept. */
const MAX_SCREEN_CHARS = 200_000

/**
 * Read-only view of a live Claude session's terminal by UUID: the visible screen,
 * or the screen plus the last `scrollbackLines` lines of history. Only
 * `list-panes` and `capture-pane` reach tmux — no keys, no buffers, no resize.
 */
export async function readSessionScreen(sessionId: string, scrollbackLines = 0) {
  if (!Number.isSafeInteger(scrollbackLines) || scrollbackLines < 0 || scrollbackLines > MAX_SCROLLBACK) {
    throw new Error(`scrollback_lines must be an integer 0..${MAX_SCROLLBACK}`)
  }
  const { pid, paneId, socket, historyLines, alternateScreen } = await resolveSessionPane(sessionId, false)
  // -p: print to stdout; -J: join wrapped lines; no -e: plain text without escapes.
  const args = ['capture-pane', '-p', '-J', '-t', paneId]
  if (scrollbackLines > 0) args.push('-S', `-${scrollbackLines}`)
  const full = (await tmux(args, undefined, socket, 4_000_000)).replace(/\s+$/, '')
  const truncated = full.length > MAX_SCREEN_CHARS
  const text = truncated ? full.slice(full.indexOf('\n', full.length - MAX_SCREEN_CHARS) + 1) : full
  // A full-screen TUI (Claude Code itself) draws on the alternate screen, where tmux
  // keeps no history: scrollback is then empty by nature — read_live_conversation
  // is the history for such a session.
  return { session_id: sessionId, pid, scrollback_lines: scrollbackLines,
    history_lines: historyLines, alternate_screen: alternateScreen,
    lines: text ? text.split('\n').length : 0, truncated, text }
}
