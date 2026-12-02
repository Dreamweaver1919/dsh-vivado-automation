/**
 * Local smoke test for the vivado-session plugin (round 1).
 *
 * Runs the real session.js against a fake harness context and the real
 * Vivado executable, exercising every acceptance path before the bundle is
 * installed:
 *   1. Config schema defaults + invalid-config rejection
 *   2. start headless -> run puts "hello from vivado"
 *   3. close -> run again -> VIVADO_SESSION_MISSING
 *   4. start -> run "after 5000" with timeout_seconds 1 -> timeout,
 *      session still alive -> close
 *
 * Usage: node dev-test/smoke.mjs
 */

import { apply, Config } from '../session.js'

let failures = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

// --- 1. Config schema: defaults filled, invalid values rejected ----------
const resolved = Config({})
check('config defaults', resolved.vivadoPath === '' && resolved.defaultMode === 'headless' && resolved.defaultTimeoutSeconds === 120, JSON.stringify(resolved))
let rejected = false
try {
  Config({ defaultMode: 'batch' })
} catch (error) {
  rejected = true
  check('invalid config rejected at validation', true, String(error.message).slice(0, 80))
}
if (!rejected) check('invalid config rejected at validation', false)

// --- fake harness context ------------------------------------------------
const registered = []
let disposer
const ctx = {
  tools: { register: (def) => { registered.push(def); return () => {} } },
  provide: () => {},
  effect: (body) => { disposer = body(); return () => disposer?.() },
  get: () => undefined,
  logger: console,
}
apply(ctx, {})

const byName = (name) => registered.find((tool) => tool.name === name)
const startTool = byName('vivado_start_session')
const runTool = byName('vivado_run_tcl')
const closeTool = byName('vivado_close_session')
check('all three tools registered', Boolean(startTool && runTool && closeTool))

const execFor = () => ({ signal: new AbortController().signal })

// --- 2. start headless, run puts ----------------------------------------
const id = await startTool.execute({}, execFor())
check('start_session returns a session id string', typeof id === 'string' && id.length > 0, id)

const hello = await runTool.execute(
  { session_id: id, tcl: 'puts "hello from vivado"', timeout_seconds: 120 },
  execFor(),
)
check('run_tcl returns ok', hello.ok === true, JSON.stringify(hello).slice(0, 200))
check('output contains "hello from vivado"', hello.output.includes('hello from vivado'))

// --- 3. close, then reuse the id ----------------------------------------
const closed = await closeTool.execute({ session_id: id }, execFor())
check('close_session succeeds', closed.ok === true && closed.status === 'closed', JSON.stringify(closed))

let missingCode = null
let missingMessage = ''
const t0 = Date.now()
try {
  await runTool.execute({ session_id: id, tcl: 'puts {nope}', timeout_seconds: 10 }, execFor())
} catch (error) {
  missingCode = error.code
  missingMessage = error.message
}
check('run_tcl after close fails with VIVADO_SESSION_MISSING', missingCode === 'VIVADO_SESSION_MISSING', `${missingCode}: ${missingMessage}`)
check('missing-session error is immediate (not a timeout)', Date.now() - t0 < 3000, `${Date.now() - t0}ms`)

// --- 4. timeout keeps the session alive ----------------------------------
const id2 = await startTool.execute({}, execFor())
check('second session started', typeof id2 === 'string' && id2 !== id, id2)

let timeoutCode = null
const t1 = Date.now()
try {
  await runTool.execute({ session_id: id2, tcl: 'after 5000', timeout_seconds: 1 }, execFor())
} catch (error) {
  timeoutCode = error.code
}
const elapsed = Date.now() - t1
check('timeout_seconds 1 returns VIVADO_TCL_TIMEOUT', timeoutCode === 'VIVADO_TCL_TIMEOUT', `${timeoutCode}`)
check('timeout fires around 1s', elapsed >= 700 && elapsed < 3500, `${elapsed}ms`)

const alive = await runTool.execute(
  { session_id: id2, tcl: 'puts {still alive}', timeout_seconds: 120 },
  execFor(),
)
check('session survived the timeout and still executes tcl', alive.ok === true && alive.output.includes('still alive'))

const closed2 = await closeTool.execute({ session_id: id2 }, execFor())
check('close after timeout succeeds', closed2.ok === true, JSON.stringify(closed2))

// --- 5. dispose cleanup ---------------------------------------------------
disposer?.()
check('effect disposer returned by apply', typeof disposer === 'function')

console.log(failures === 0 ? '\nSMOKE OK' : `\nSMOKE FAILED (${failures})`)
process.exit(failures === 0 ? 0 : 1)
