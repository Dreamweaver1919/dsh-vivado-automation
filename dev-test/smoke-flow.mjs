/**
 * Local smoke test for the vivado-flow plugin (round 2).
 *
 * Runs session.js + flow.js against a fake harness context and the real
 * Vivado executable, exercising the complete flow on the self-contained
 * counter fixture (dev-test/fixtures):
 *   project -> simulate -> synthesize -> implement -> get_report -> flow_status,
 *   plus the stage gate and the vivado_run_flow path.
 *
 * No external source files are needed; `vivado` must be on PATH.
 *
 * Usage: node dev-test/smoke-flow.mjs
 */

import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { rmSync } from 'node:fs'
import { apply as applySession } from '../session.js'
import { apply as applyFlow } from '../flow.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SRC = join(ROOT, 'dev-test', 'fixtures', 'counter.v')
const TB = join(ROOT, 'dev-test', 'fixtures', 'counter_tb.v')
const PRJ1 = join(ROOT, 'dev-test', 'smoke-prj1')
const PRJ2 = join(ROOT, 'dev-test', 'smoke-prj2')
rmSync(PRJ1, { recursive: true, force: true })
rmSync(PRJ2, { recursive: true, force: true })

let failures = 0
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures += 1
}

// --- fake harness context ------------------------------------------------
const services = new Map()
const registered = []
const registeredSkills = []
const disposers = []
const skills = { register: (skill) => { registeredSkills.push(skill); return () => {} } }
const ctx = {
  tools: { register: (def) => { registered.push(def); return () => {} } },
  provide: (key, value) => { services.set(key, value); return () => {} },
  get: (key) => services.get(key),
  effect: (body) => { disposers.push(body()); return () => {} },
  inject: (keys, callback) => { if (keys.includes('skills')) callback({ skills, effect: ctx.effect }) },
  logger: console,
}

applySession(ctx, {})
applyFlow(ctx, {})

const byName = (name) => registered.find((tool) => tool.name === name)
const startTool = byName('vivado_start_session')
const closeTool = byName('vivado_close_session')
const stageProject = byName('vivado_stage_project')
const stageSimulate = byName('vivado_stage_simulate')
const stageSynthesize = byName('vivado_stage_synthesize')
const stageImplement = byName('vivado_stage_implement')
const runFlow = byName('vivado_run_flow')
const flowStatus = byName('vivado_flow_status')
const getReport = byName('vivado_get_report')

check('7 flow tools registered', [stageProject, stageSimulate, stageSynthesize, stageImplement, runFlow, flowStatus, getReport].every(Boolean))
check('vivado-flow skill registered', registeredSkills.length === 1 && registeredSkills[0].name === 'vivado-flow' && registeredSkills[0].content.length > 100)

const execFor = () => ({ signal: new AbortController().signal })
const id1 = await startTool.execute({}, execFor())

// --- full chain on the fixture ------------------------------------------
const t0 = Date.now()
const proj = await stageProject.execute({
  session_id: id1,
  name: 'counter-smoke',
  dir: PRJ1,
  sources: [SRC],
  top: 'counter',
  relax_drc: true,
}, execFor())
check('stage project done', proj.ok === true && proj.status === 'done', proj.summary)

const sim = await stageSimulate.execute({
  session_id: id1,
  top: 'counter_tb',
  files: [TB],
  run: 'all',
}, execFor())
check('stage simulate done', sim.ok === true && sim.status === 'done', sim.summary)
check('simulation verdict PASS', /verdict PASS/.test(sim.summary), sim.summary)
check('simulation parsed all vectors', /total 21, passed 21, failed 0/.test(sim.summary), sim.summary)

const syn = await stageSynthesize.execute({ session_id: id1 }, execFor())
check('stage synthesize done', syn.ok === true && syn.status === 'done', syn.summary)

const impl = await stageImplement.execute({ session_id: id1, relax_drc: true }, execFor())
check('stage implement done (bitstream written)', impl.ok === true && impl.status === 'done' && /bitstream/.test(impl.summary), impl.summary)

const report = await getReport.execute({ session_id: id1, report: 'utilization' }, execFor())
check('get_report utilization returns content', report.ok === true && report.content.length > 200, `${report.bytes} bytes`)

const status = await flowStatus.execute({ session_id: id1 }, execFor())
check('flow_status: all four stages done', Object.values(status.flow.stages).every((s) => s.status === 'done'))

// --- stage gate ----------------------------------------------------------
const id2 = await startTool.execute({}, execFor())
let gateCode = null
try {
  await stageSynthesize.execute({ session_id: id2 }, execFor())
} catch (error) {
  gateCode = error.code
}
check('stage gate rejects synthesize before project', gateCode === 'VIVADO_FLOW_GATE', gateCode)

// --- vivado_run_flow path ------------------------------------------------
await stageProject.execute({ session_id: id2, name: 'counter-flow2', dir: PRJ2, sources: [SRC], top: 'counter', relax_drc: true }, execFor())
await stageSimulate.execute({ session_id: id2, top: 'counter_tb', files: [TB], run: 'all' }, execFor())
const flowResult = await runFlow.execute({ session_id: id2, stages: ['synthesize', 'implement'] }, execFor())
check('run_flow completes synthesize+implement', flowResult.ok === true && flowResult.stages.every((s) => s.status === 'done'), JSON.stringify(flowResult.stages.map((s) => `${s.stage}:${s.status}`)))

// --- close and cleanup ----------------------------------------------------
await closeTool.execute({ session_id: id1 }, execFor())
await closeTool.execute({ session_id: id2 }, execFor())
for (const dispose of disposers) dispose?.()
rmSync(PRJ1, { recursive: true, force: true })
rmSync(PRJ2, { recursive: true, force: true })

check('total elapsed under 15 min', Date.now() - t0 < 900_000, `${Math.round((Date.now() - t0) / 1000)}s`)
console.log(failures === 0 ? '\nFLOW SMOKE OK' : `\nFLOW SMOKE FAILED (${failures})`)
process.exit(failures === 0 ? 0 : 1)
