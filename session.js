/**
 * vivado-session: persistent Vivado process sessions for the agent.
 *
 * Round 1 of @local/dsh-vivado-automation. This plugin owns the session
 * layer: it spawns Vivado processes, pipes Tcl over stdin/stdout, tracks
 * their lifecycle through process events, and cleans every process up on
 * unload or HMR reload.
 *
 * It exposes the `vivado.sessions` service as the integration point for the
 * round-2 `vivado-flow` plugin (stage workflow: project, simulation,
 * synthesis, implementation).
 *
 * @module vivado-session
 */

import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

export const name = 'vivado-session'
export const inject = ['tools']

/** Hard upper bound for any single vivado_run_tcl wait, in seconds. */
const MAX_TIMEOUT_SECONDS = 600
/** How long to wait for a SIGTERM'd process to exit before SIGKILL. */
const TERM_GRACE_MS = 10_000
/** How long to wait after SIGKILL before reporting the process state. */
const KILL_GRACE_MS = 5_000
/** Startup readiness cap: an alive process counts as started after this. */
const START_READY_CAP_MS = 15_000

/** Runtime configuration schema; invalid values fail at plugin load. */
export const Config = z.object({
  /** Vivado executable: absolute path or PATH name; '' resolves from PATH. */
  vivadoPath: z.string().default(''),
  /** Session mode used when a tool call omits `mode`. */
  defaultMode: z.union(['headless', 'gui']).default('headless'),
  /** Default per-call timeout for vivado_run_tcl, in seconds (hard cap 600). */
  defaultTimeoutSeconds: z.number().min(1).default(120),
})

function abortedError() {
  return new HarnessError('vivado tool call aborted', TOOL_ABORTED)
}

function sessionMissingError(sessionId) {
  return new HarnessError(
    `vivado session not found or no longer valid: ${sessionId}`,
    'VIVADO_SESSION_MISSING',
  )
}

/** Resolve timeout_seconds to milliseconds, enforcing the 600 s hard cap. */
function resolveTimeoutMs(seconds, fallbackSeconds) {
  const value = seconds === undefined ? (fallbackSeconds ?? 120) : seconds
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ToolArgsError([`invalid timeout_seconds: expected a positive number, got ${JSON.stringify(seconds)}`])
  }
  return Math.min(value, MAX_TIMEOUT_SECONDS) * 1000
}

/** Send SIGTERM to a live process; no-op for an exited one. */
function killProcess(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  try {
    proc.kill('SIGTERM')
  } catch {
    // The process may have raced to exit; the caller observes its state.
  }
}

/**
 * Wait for the process `exit` event up to `ms`. Resolves with the exit
 * payload; `{ code: null, signal: null }` means the wait timed out and the
 * process is still alive (a real exit always carries code or signal).
 */
function waitForExit(proc, ms) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      resolve({ code: proc.exitCode, signal: proc.signalCode })
      return
    }
    let settled = false
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, signal })
    }
    const timer = setTimeout(() => finish(proc.exitCode, proc.signalCode), ms)
    proc.once('exit', finish)
  })
}

export function apply(ctx, config = {}) {
  const sessions = new Map() // sessionId -> VivadoSession entry
  const exitListeners = new Set() // onExit subscribers (round-2 flow integration)

  const vivadoPath = (config.vivadoPath ?? '').trim() || 'vivado'

  /**
   * Build a session entry with event-driven state. `exit` and `error` events
   * update the entry and remove it from the Map; no execute path re-probes
   * the process. `onExit` subscribers are told about sessions that were
   * actually live.
   */
  function makeEntry(proc, mode) {
    const id = randomUUID()
    const entry = {
      id,
      proc,
      mode,
      createdAt: Date.now(),
      exited: false,
      exitCode: null,
      exitSignal: null,
      live: false,
    }
    proc.on('error', () => {
      entry.exited = true
      if (entry.live) sessions.delete(id)
    })
    proc.on('exit', (code, signal) => {
      entry.exited = true
      entry.exitCode = code
      entry.exitSignal = signal
      if (entry.live) {
        sessions.delete(id)
        for (const listener of [...exitListeners]) {
          try {
            listener(id, code, signal)
          } catch (error) {
            ctx.logger?.warn?.(`vivado-session: onExit listener failed: ${error}`)
          }
        }
      }
    })
    return entry
  }

  /**
   * Spawn Vivado and wait until it is ready. The session becomes live only
   * after readiness, so a spawn failure leaves no entry behind.
   *
   * Hard requirement: when this call's exec.signal aborts, the spawned
   * process is killed and its id removed from the Map.
   */
  async function startSession(mode, signal) {
    if (signal?.aborted) throw abortedError()
    const headless = mode === 'headless'
    const args = headless
      ? ['-mode', 'tcl', '-nojournal', '-notrace', '-nolog']
      : ['-mode', 'gui']
    const proc = spawn(vivadoPath, args, { stdio: headless ? ['pipe', 'pipe', 'pipe'] : 'ignore' })
    const entry = makeEntry(proc, mode)

    let resolveReady
    let rejectReady
    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    let settled = false
    const succeed = () => {
      if (settled) return
      settled = true
      clearTimeout(cap)
      resolveReady()
    }
    const failStart = (error) => {
      if (settled) return
      settled = true
      clearTimeout(cap)
      killProcess(proc)
      rejectReady(error)
    }
    const onAbort = () => {
      killProcess(proc)
      sessions.delete(entry.id)
      failStart(abortedError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    proc.once('error', (error) => {
      failStart(new HarnessError(
        `failed to start vivado${vivadoPath === 'vivado' ? ' (from PATH)' : ` (${vivadoPath})`}: ${error.code ?? error.message}`,
        'VIVADO_START_FAILED',
        { cause: error },
      ))
    })
    proc.once('exit', (code, exitSignal) => {
      failStart(new HarnessError(
        `vivado exited during startup (exit code ${code}, signal ${exitSignal ?? 'none'})`,
        'VIVADO_START_EXITED',
      ))
    })
    if (headless) {
      proc.stdout.once('data', succeed)
      proc.stderr.once('data', succeed)
    } else {
      proc.once('spawn', succeed)
    }
    const cap = setTimeout(succeed, START_READY_CAP_MS)

    try {
      await ready
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
    if (entry.exited) {
      throw sessionMissingError(entry.id)
    }
    entry.live = true
    sessions.set(entry.id, entry)
    return entry
  }

  /**
   * Write one Tcl script to a live session and collect stdout/stderr until
   * the script completes (an appended unique marker is echoed), the process
   * exits, the per-call timeout expires, or the caller aborts. A timeout or
   * abort ends this call only; the session process is never killed here.
   */
  async function runTclSession(sessionId, tcl, timeoutMs, signal) {
    if (signal?.aborted) throw abortedError()
    const entry = sessions.get(sessionId)
    const proc = entry?.proc
    if (proc === undefined || entry.exited || proc.exitCode !== null || proc.signalCode !== null) {
      throw sessionMissingError(sessionId)
    }
    if (proc.stdin === null || proc.stdin.destroyed || !proc.stdin.writable) {
      throw sessionMissingError(sessionId)
    }
    const marker = `__DSH_EOM_${randomUUID()}__`
    const payload = `${tcl.replace(/\s+$/, '')}\nputs {${marker}}\n`

    return await new Promise((resolve, reject) => {
      let output = ''
      let settled = false

      const cleanup = () => {
        clearTimeout(timer)
        proc.stdout.off('data', onData)
        proc.stderr.off('data', onData)
        proc.off('exit', finishOnExit)
        signal?.removeEventListener('abort', onAbort)
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new HarnessError(
          `vivado_run_tcl timed out after ${Math.round(timeoutMs / 1000)}s; session ${sessionId} is still running`,
          'VIVADO_TCL_TIMEOUT',
        ))
      }, timeoutMs)
      const onData = (chunk) => {
        output += chunk.toString('utf8')
        if (!output.includes(marker)) return
        if (settled) return
        settled = true
        cleanup()
        resolve({ ok: true, session_id: sessionId, output, processExited: false, exitCode: null, exitSignal: null })
      }
      const finishOnExit = (code, exitSignal) => {
        if (settled) return
        settled = true
        cleanup()
        resolve({
          ok: true,
          session_id: sessionId,
          output,
          processExited: true,
          exitCode: code,
          exitSignal,
        })
      }
      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(abortedError()) // the session process stays alive by design
      }

      proc.stdout.on('data', onData)
      proc.stderr.on('data', onData)
      proc.once('exit', finishOnExit)
      signal?.addEventListener('abort', onAbort, { once: true })

      proc.stdin.write(payload, 'utf8', (error) => {
        if (error && !settled) {
          settled = true
          cleanup()
          reject(sessionMissingError(sessionId))
        }
      })
    })
  }

  /**
   * Terminate the session process (SIGTERM, escalating to SIGKILL), wait for
   * it to exit, and remove it from the Map. Unknown or already-exited ids
   * succeed.
   */
  async function closeSession(sessionId, signal) {
    const entry = sessions.get(sessionId)
    if (entry === undefined || entry.exited) {
      sessions.delete(sessionId)
      return { ok: true, session_id: sessionId, status: entry === undefined ? 'already_closed' : 'already_exited', exitCode: null, exitSignal: null }
    }
    const { proc } = entry
    killProcess(proc)
    let waited = await waitForExit(proc, TERM_GRACE_MS)
    if (waited.code === null && waited.signal === null) {
      try {
        proc.kill('SIGKILL')
      } catch {
        // Observed below through the final wait.
      }
      waited = await waitForExit(proc, KILL_GRACE_MS)
    }
    sessions.delete(sessionId)
    const exited = waited.code !== null || waited.signal !== null
    return {
      ok: exited,
      session_id: sessionId,
      status: exited ? 'closed' : 'kill_failed',
      exitCode: waited.code,
      exitSignal: waited.signal,
    }
  }

  /** Kill every live session; runs on plugin unload and HMR reload. */
  function killAll() {
    const alive = [...sessions.values()]
    sessions.clear()
    for (const entry of alive) {
      killProcess(entry.proc)
      const timer = setTimeout(() => {
        try {
          entry.proc.kill('SIGKILL')
        } catch {
          // Nothing left to kill.
        }
      }, TERM_GRACE_MS)
      entry.proc.once('exit', () => clearTimeout(timer))
      timer.unref?.()
    }
  }

  const startTool = defineTool({
    name: 'vivado_start_session',
    description: 'Start a persistent Vivado process and return its session id. '
      + 'Headless mode (default) launches `vivado -mode tcl` with piped stdin/stdout for Tcl scripting; '
      + 'gui mode launches `vivado -mode gui` without a script channel. '
      + 'The session stays alive across calls until vivado_close_session.',
    parameters: {
      mode: {
        type: 'string',
        enum: ['headless', 'gui'],
        description: 'Session mode; omitted uses the configured default mode ("headless").',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: `vivado session started: ${value}` }],
    },
    timeoutMs: 120_000,
    async execute(args, exec) {
      const mode = args.mode ?? config.defaultMode ?? 'headless'
      const entry = await startSession(mode, exec.signal)
      return entry.id
    },
  })

  const runTclTool = defineTool({
    name: 'vivado_run_tcl',
    description: 'Send one Tcl script to a running Vivado session over stdin and return the combined '
      + 'stdout/stderr output once the script completes, or when the Vivado process exits. '
      + 'A missing or dead session fails with VIVADO_SESSION_MISSING; exceeding timeout_seconds fails '
      + 'with VIVADO_TCL_TIMEOUT while the session keeps running.',
    parameters: {
      session_id: {
        type: 'string',
        required: true,
        description: 'Session id returned by vivado_start_session.',
      },
      tcl: {
        type: 'string',
        required: true,
        description: 'Tcl source to execute; a trailing newline is added.',
      },
      timeout_seconds: {
        type: 'number',
        description: `Wait limit in seconds; omitted uses the configured default (${config.defaultTimeoutSeconds ?? 120}). `
          + 'Hard cap: 600. On timeout this call fails but the session stays alive.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true, const: true },
          session_id: { type: 'string', required: true },
          output: { type: 'string', required: true },
          processExited: { type: 'boolean', required: true },
          exitCode: { required: true, oneOf: [{ type: 'integer' }, { type: 'null' }] },
          exitSignal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.processExited
          ? `vivado process exited (code ${value.exitCode}, signal ${value.exitSignal ?? 'none'})\n${value.output}`
          : value.output,
      }],
    },
    // The per-call timeout (<= 600 s) governs first; this only bounds the call.
    timeoutMs: 660_000,
    async execute(args, exec) {
      const tcl = typeof args.tcl === 'string' ? args.tcl : ''
      if (tcl.trim().length === 0) {
        throw new ToolArgsError(['invalid tcl: expected a non-empty string'])
      }
      const timeoutMs = resolveTimeoutMs(args.timeout_seconds, config.defaultTimeoutSeconds ?? 120)
      return await runTclSession(args.session_id, tcl, timeoutMs, exec.signal)
    },
  })

  const closeTool = defineTool({
    name: 'vivado_close_session',
    description: 'Terminate the Vivado process of a session (SIGTERM, escalating to SIGKILL) and remove its '
      + 'state. Closing a session id that is unknown or whose process already exited succeeds.',
    parameters: {
      session_id: {
        type: 'string',
        required: true,
        description: 'Session id returned by vivado_start_session.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
          status: { type: 'string', required: true, enum: ['closed', 'already_closed', 'already_exited', 'kill_failed'] },
          exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          exitSignal: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `vivado session ${value.session_id}: ${value.status}`,
      }],
    },
    timeoutMs: 60_000,
    async execute(args, exec) {
      return await closeSession(args.session_id, exec.signal)
    },
  })

  ctx.tools.register(startTool)
  ctx.tools.register(runTclTool)
  ctx.tools.register(closeTool)

  // Round-2 integration point for the vivado-flow plugin: the session layer
  // as a Cordis service, so stage tools reuse the same pipe logic and state.
  ctx.provide('vivado.sessions', {
    start: (mode, signal) => startSession(mode, signal),
    runTcl: (sessionId, tcl, timeoutMs, signal) => runTclSession(sessionId, tcl, timeoutMs, signal),
    close: (sessionId, signal) => closeSession(sessionId, signal),
    get: (sessionId) => sessions.get(sessionId) ?? undefined,
    list: () => [...sessions.keys()],
    onExit: (listener) => {
      exitListeners.add(listener)
      return () => exitListeners.delete(listener)
    },
  })

  // Unload and HMR reload: terminate every remaining Vivado process.
  ctx.effect(() => killAll)
}
