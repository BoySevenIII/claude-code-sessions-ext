import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { spawn } from 'node:child_process'
import { readSessionScreen, sendToSessionId } from './session-target.ts'

const ID = '05930aa2-8088-4e85-bda6-60331be32be2'

test('UUID selects the live process pane; a waiting dialog blocks input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-target-'))
  const oldPath = process.env.PATH
  const oldBinary = process.env.CLAUDE_BIN
  const oldAllowed = process.env.TMUX_MCP_ALLOWED_SESSIONS
  const oldPid = process.env.BRIDGE_TEST_PID
  const oldStatus = process.env.BRIDGE_TEST_STATUS
  try {
    await writeFile(join(dir, 'claude'), `#!/bin/sh
printf '[{"sessionId":"${ID}","pid":%s,"kind":"interactive","status":"%s"}]\\n' "$BRIDGE_TEST_PID" "$BRIDGE_TEST_STATUS"
`, { mode: 0o755 })
    await writeFile(join(dir, 'tmux'), `#!/bin/sh
if [ "$1" = -S ]; then shift 2; fi
case "$1" in
  list-panes)
    case "$*" in
      *pane_pid*) printf '%s\\t%%205\\tinternal-claude\\tbash\\t0\\n' "$BRIDGE_TEST_PID" ;;
      *) printf '%%205\\t0\\n' ;;
    esac ;;
  load-buffer) cat > '${dir}/delivered' ;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${oldPath}`
    process.env.CLAUDE_BIN = join(dir, 'claude')
    process.env.TMUX_MCP_ALLOWED_SESSIONS = 'masterplan2-109'
    process.env.BRIDGE_TEST_PID = String(process.pid)
    process.env.BRIDGE_TEST_STATUS = 'waiting'
    await assert.rejects(sendToSessionId(ID, 'do not send'), /sending could answer a dialog/)
    process.env.BRIDGE_TEST_STATUS = 'idle'
    const sent = await sendToSessionId(ID, 'Hello Claude')
    assert.deepEqual(sent, { sent: true, session_id: ID, pid: process.pid })
    assert.equal(await readFile(join(dir, 'delivered'), 'utf8'), 'Hello Claude')
  } finally {
    process.env.PATH = oldPath
    for (const [key, old] of [['CLAUDE_BIN', oldBinary], ['TMUX_MCP_ALLOWED_SESSIONS', oldAllowed], ['BRIDGE_TEST_PID', oldPid], ['BRIDGE_TEST_STATUS', oldStatus]]) {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('a session on its own tmux server (tmux -L) is reached through that server only', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-target-sock-'))
  const socket = join(dir, 'own server')  // a space in the path must survive
  const oldPath = process.env.PATH
  const oldBinary = process.env.CLAUDE_BIN
  const oldPid = process.env.BRIDGE_TEST_PID
  const oldStatus = process.env.BRIDGE_TEST_STATUS
  // Stand-in for the Claude process: its environment carries TMUX of the own server.
  const child = spawn('sleep', ['30'], { env: { ...process.env, TMUX: `${socket},4242,0` }, stdio: 'ignore' })
  try {
    await writeFile(join(dir, 'claude'), `#!/bin/sh
printf '[{"sessionId":"${ID}","pid":%s,"kind":"interactive","status":"%s"}]\\n' "$BRIDGE_TEST_PID" "$BRIDGE_TEST_STATUS"
`, { mode: 0o755 })
    // The own server knows pane %0 of the child; the default server has another %0 (someone else's).
    await writeFile(join(dir, 'tmux'), `#!/bin/sh
server=default
if [ "$1" = -S ]; then
  [ "$2" = '${socket}' ] && server=own || server=wrong
  shift 2
fi
echo "$server $1" >> '${dir}/calls'
case "$server:$1" in
  own:list-panes)
    case "$*" in
      *pane_pid*) printf '%s\\t%%0\\tlongworm\\tclaude\\t0\\n' "$BRIDGE_TEST_PID" ;;
      *) printf '%%0\\t0\\n' ;;
    esac ;;
  own:load-buffer) cat > '${dir}/delivered' ;;
  default:list-panes)
    case "$*" in
      *pane_pid*) printf '1\\t%%0\\tother\\tclaude\\t0\\n' ;;
      *) printf '%%0\\t0\\n' ;;
    esac ;;
  default:load-buffer) cat > '${dir}/wrong-delivery' ;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${oldPath}`
    process.env.CLAUDE_BIN = join(dir, 'claude')
    process.env.BRIDGE_TEST_PID = String(child.pid)
    process.env.BRIDGE_TEST_STATUS = 'idle'
    const sent = await sendToSessionId(ID, 'Hello longworm')
    assert.deepEqual(sent, { sent: true, session_id: ID, pid: child.pid })
    assert.equal(await readFile(join(dir, 'delivered'), 'utf8'), 'Hello longworm')
    const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')
    assert.ok(calls.length >= 5)
    assert.deepEqual(calls.filter((line) => !line.startsWith('own ')), [], 'every tmux call goes to the own server')
    await assert.rejects(readFile(join(dir, 'wrong-delivery'), 'utf8'), /ENOENT/)
  } finally {
    child.kill()
    process.env.PATH = oldPath
    for (const [key, old] of [['CLAUDE_BIN', oldBinary], ['BRIDGE_TEST_PID', oldPid], ['BRIDGE_TEST_STATUS', oldStatus]]) {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('screen read: by UUID on its own tmux server, read-only, scrollback bounded', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-screen-'))
  const socket = join(dir, 'own')
  const oldPath = process.env.PATH
  const oldBinary = process.env.CLAUDE_BIN
  const oldPid = process.env.BRIDGE_TEST_PID
  const oldStatus = process.env.BRIDGE_TEST_STATUS
  const child = spawn('sleep', ['30'], { env: { ...process.env, TMUX: `${socket},4242,0` }, stdio: 'ignore' })
  try {
    await writeFile(join(dir, 'claude'), `#!/bin/sh
printf '[{"sessionId":"${ID}","pid":%s,"kind":"interactive","status":"%s"}]\\n' "$BRIDGE_TEST_PID" "$BRIDGE_TEST_STATUS"
`, { mode: 0o755 })
    await writeFile(join(dir, 'tmux'), `#!/bin/sh
server=default
if [ "$1" = -S ]; then
  [ "$2" = '${socket}' ] && server=own || server=wrong
  shift 2
fi
echo "$server $*" >> '${dir}/calls'
case "$server:$1" in
  own:list-panes) printf '%s\\t%%3\\tlongworm\\tclaude\\t0\\t2\\t0\\n' "$BRIDGE_TEST_PID" ;;
  own:capture-pane)
    case "$*" in
      *"-S -5"*) printf 'old 1\\nold 2\\n> screen line\\n\\n\\n' ;;
      *) printf '> screen line\\n\\n' ;;
    esac ;;
esac
`, { mode: 0o755 })
    process.env.PATH = `${dir}:${oldPath}`
    process.env.CLAUDE_BIN = join(dir, 'claude')
    process.env.BRIDGE_TEST_PID = String(child.pid)
    // Reading does not need an idle session (a busy one is exactly when you look).
    process.env.BRIDGE_TEST_STATUS = 'busy'

    const screen = await readSessionScreen(ID)
    assert.equal(screen.text, '> screen line')
    assert.equal(screen.lines, 1)
    assert.equal(screen.truncated, false)
    assert.equal(screen.history_lines, 2)
    assert.equal(screen.alternate_screen, false)

    const history = await readSessionScreen(ID, 5)
    assert.equal(history.text, 'old 1\nold 2\n> screen line')
    assert.equal(history.lines, 3)

    // Negative control: out-of-range or fractional N and a bad UUID are refused before tmux.
    await assert.rejects(readSessionScreen(ID, -1), /scrollback_lines/)
    await assert.rejects(readSessionScreen(ID, 2001), /scrollback_lines/)
    await assert.rejects(readSessionScreen(ID, 1.5), /scrollback_lines/)
    await assert.rejects(readSessionScreen('not-a-uuid'), /Invalid Claude Session ID/)

    const calls = (await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')
    assert.deepEqual(calls.filter((line) => !line.startsWith('own ')), [], 'every tmux call goes to the own server')
    const verbs = new Set(calls.map((line) => line.split(' ')[1]))
    assert.deepEqual([...verbs].sort(), ['capture-pane', 'list-panes'], 'read-only: no keys, buffers or other tmux verbs')
    assert.ok(calls.some((line) => line.includes('capture-pane -p -J -t %3 -S -5')))
  } finally {
    child.kill()
    process.env.PATH = oldPath
    for (const [key, old] of [['CLAUDE_BIN', oldBinary], ['BRIDGE_TEST_PID', oldPid], ['BRIDGE_TEST_STATUS', oldStatus]]) {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    }
    await rm(dir, { recursive: true, force: true })
  }
})
