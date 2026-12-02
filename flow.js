/**
 * vivado-flow: stage workflow over the vivado session layer.
 *
 * Round 2 of @local/dsh-vivado-automation. This plugin row owns the
 * declarative Vivado flow (project -> simulation -> synthesis ->
 * implementation + bitstream), the per-session flow state, the seven
 * model-facing stage tools, and the `vivado-flow` skill.
 *
 * It consumes the `vivado.sessions` service provided by the round-1
 * `vivado-session` plugin and never touches process pipes directly.
 *
 * @module vivado-flow
 */

import z from '@deepseek-ai/schemastery'
import { defineTool, TOOL_ABORTED, ToolArgsError } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { mkdirSync, copyFileSync, existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const name = 'vivado-flow'
export const inject = ['tools', 'vivado.sessions']

/** Runtime configuration schema; invalid values fail at plugin load. */
export const Config = z.object({
  /** Directory for created Vivado projects; '' uses the session workspace. */
  projectsDir: z.string().default(''),
  /** Default per-stage wait, in seconds (hard cap 600 at the session layer). */
  stageTimeoutSeconds: z.number().min(1).default(600),
  /** Upper bound in bytes for report contents returned to the model. */
  reportMaxBytes: z.number().min(1024).default(65536),
})

const DEFAULT_PART = 'xck26-sfvc784-2LV-c' // Kria KV260 (verified installed in this Vivado 2026.1)

/**
 * The declarative flow owned by this plugin: ordered stages, each gated on
 * its predecessors (bypassable with `force`). Stage ids are stable.
 */
const FLOW = {
  id: 'vivado-standard',
  description: '编写（工程）→ 仿真 → 综合 → 实现 + 比特流',
  stages: [
    { id: 'project', order: 0, label: '工程（编写）', dependsOn: [] },
    { id: 'simulate', order: 1, label: '仿真', dependsOn: ['project'] },
    { id: 'synthesize', order: 2, label: '综合', dependsOn: ['simulate'] },
    { id: 'implement', order: 3, label: '实现 + 比特流', dependsOn: ['synthesize'] },
  ],
}
const STAGE_IDS = new Set(FLOW.stages.map((stage) => stage.id))

function flowError(message, code) {
  return new HarnessError(message, code)
}

function abortedError() {
  return new HarnessError('vivado flow tool call aborted', TOOL_ABORTED)
}

/** Quote one path for Tcl list syntax (safe for spaces). */
function q(path) {
  return `{${path}}`
}

function requiredString(args, key, label) {
  const value = args[key]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ToolArgsError([`invalid ${label}: expected a non-empty string`])
  }
  return value
}

function stringList(args, key, label) {
  const value = args[key]
  if (value === undefined) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim().length === 0)) {
    throw new ToolArgsError([`invalid ${label}: expected an array of non-empty strings`])
  }
  return value
}

export function apply(ctx, config = {}) {
  const sessions = ctx.get('vivado.sessions')
  if (sessions === undefined) {
    throw new Error('vivado-flow: the vivado.sessions service is missing; enable the vivado-session plugin first')
  }

  const stageTimeoutMs = Math.min(config.stageTimeoutSeconds ?? 600, 600) * 1000
  const reportMaxBytes = config.reportMaxBytes ?? 65536
  const flows = new Map() // sessionId -> FlowState

  const pendingStage = (stageId) => ({ status: 'pending', stage: stageId })

  function stateOf(sessionId) {
    let state = flows.get(sessionId)
    if (state === undefined) {
      state = {
        sessionId,
        updatedAt: Date.now(),
        stages: Object.fromEntries(FLOW.stages.map((stage) => [stage.id, pendingStage(stage.id)])),
        context: {},
      }
      flows.set(sessionId, state)
    }
    return state
  }

  function liveSession(sessionId) {
    if (sessions.get(sessionId) === undefined) {
      throw flowError(
        `vivado flow: session not found or no longer valid: ${sessionId}`,
        'VIVADO_FLOW_NO_SESSION',
      )
    }
  }

  function stageDef(stageId) {
    if (!STAGE_IDS.has(stageId)) {
      throw new ToolArgsError([`invalid stage: expected one of ${[...STAGE_IDS].join(', ')} or "all", got ${JSON.stringify(stageId)}`])
    }
    return FLOW.stages.find((stage) => stage.id === stageId)
  }

  /** Gate: every predecessor must be done, unless forced. */
  function checkGate(state, stageId, force) {
    const def = stageDef(stageId)
    const unmet = def.dependsOn.filter((dep) => state.stages[dep].status !== 'done')
    if (unmet.length > 0 && force !== true) {
      throw flowError(
        `vivado flow gate: stage "${stageId}" requires ${unmet.join(', ')} to be done first (use force: true to bypass)`,
        'VIVADO_FLOW_GATE',
      )
    }
  }

  /** Resolve an absolute path: keep absolute input, join relative to base. */
  function absPath(path, base) {
    return isAbsolute(path) ? path : resolve(base, path)
  }

  /** Session workspace directory, or the process cwd as fallback. */
  async function baseDir(exec) {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined && exec?.agent !== undefined) {
      return await workingDirectory.ensure(exec.agent, exec.signal)
    }
    return process.cwd()
  }

  /**
   * Run one Tcl stage body inside catch, so a Vivado error is reported as
   * DSH_STAGE_ERROR and the completion marker still arrives. Returns
   * { ok, output, elapsedMs, error? }.
   */
  async function runStageTcl(sessionId, tcl, exec) {
    const body = `if {[catch {\n${tcl}\n} err]} { puts "DSH_STAGE_ERROR: $err" }\n`
    const started = Date.now()
    let result
    try {
      result = await sessions.runTcl(sessionId, body, stageTimeoutMs, exec.signal)
    } catch (error) {
      if (error?.code === 'VIVADO_SESSION_MISSING') {
        throw flowError(`vivado flow: session not found or no longer valid: ${sessionId}`, 'VIVADO_FLOW_NO_SESSION')
      }
      if (error?.code === 'VIVADO_TCL_TIMEOUT') {
        throw flowError(`vivado flow stage timed out after ${Math.round(stageTimeoutMs / 1000)}s; the session is still running`, 'VIVADO_STAGE_TIMEOUT')
      }
      throw error
    }
    const elapsedMs = Date.now() - started
    const match = result.output.match(/DSH_STAGE_ERROR:\s*([\s\S]*?)(?:__DSH_EOM_|\nVivado)/)
    const error = match === null ? undefined : match[1].trim()
    return { ok: result.ok === true, output: result.output, elapsedMs, error, processExited: result.processExited === true }
  }

  /** Report directory for a project context. */
  function reportDir(state) {
    const dir = state.context.projectDir
    if (typeof dir !== 'string' || dir.length === 0) {
      throw flowError('vivado flow: no project in this session; run vivado_stage_project first', 'VIVADO_FLOW_MISSING_CONTEXT')
    }
    const target = join(dir, 'reports')
    mkdirSync(target, { recursive: true })
    return target
  }

  function requireContext(state, fields) {
    const missing = fields.filter((field) => state.context[field] === undefined || state.context[field] === null || state.context[field] === '')
    if (missing.length > 0) {
      throw flowError(
        `vivado flow: missing context ${missing.join(', ')}; run the earlier stage tools first`,
        'VIVADO_FLOW_MISSING_CONTEXT',
      )
    }
  }

  // ---- stage executors --------------------------------------------------

  async function runProjectStage(sessionId, args, exec, state) {
    const name = requiredString(args, 'name', 'name')
    const part = typeof args.part === 'string' && args.part.trim() !== '' ? args.part.trim() : DEFAULT_PART
    const top = requiredString(args, 'top', 'top')
    const relaxDrc = args.relax_drc === true
    const base = await baseDir(exec)
    const sources = stringList(args, 'sources', 'sources').map((path) => absPath(path, base))
    const xdc = stringList(args, 'xdc', 'xdc').map((path) => absPath(path, base))
    if (sources.length === 0) throw new ToolArgsError(['invalid sources: expected at least one source file'])
    const dir = args.dir === undefined
      ? join(config.projectsDir?.trim() ? absPath(config.projectsDir, base) : base, 'vivado-projects', name)
      : absPath(args.dir, base)

    const tcl = [
      `create_project -force ${q(name)} ${q(dir)}`,
      `set_property part ${part} [current_project]`,
      `add_files [list ${sources.map(q).join(' ')}]`,
      `set_property top ${top} [current_fileset]`,
      xdc.length > 0 ? `add_files -fileset constrs_1 [list ${xdc.map(q).join(' ')}]` : '',
      'update_compile_order -fileset sources_1',
      'puts "DSH_PROJECT_READY [get_projects]"',
    ].filter((line) => line.length > 0).join('\n')

    const result = await runStageTcl(sessionId, tcl, exec)
    if (result.error !== undefined || !result.ok) {
      state.stages.project = { status: 'failed', stage: 'project', summary: result.error ?? 'project stage failed' }
      throw flowError(`vivado project stage failed: ${result.error ?? 'unknown error'}`, 'VIVADO_STAGE_FAILED')
    }
    state.context = {
      ...state.context,
      projectName: name,
      projectDir: dir,
      part,
      top,
      sources,
      xdc,
      relaxDrc,
    }
    state.stages.project = {
      status: 'done',
      stage: 'project',
      startedAt: state.stages.project.startedAt ?? Date.now() - result.elapsedMs,
      finishedAt: Date.now(),
      elapsedMs: result.elapsedMs,
      summary: `${name} @ ${dir} (part ${part}, top ${top}, ${sources.length} source(s))`,
      artifacts: [join(dir, `${name}.xpr`)],
    }
    return state.stages.project
  }

  async function runSimulateStage(sessionId, args, exec, state) {
    requireContext(state, ['projectDir', 'projectName', 'sources'])
    const tbTop = requiredString(args, 'top', 'top')
    const runTime = typeof args.run === 'string' && args.run.trim() !== '' ? args.run.trim() : 'all'
    const base = await baseDir(exec)
    const files = stringList(args, 'files', 'files').map((path) => absPath(path, base))
    const dataFiles = stringList(args, 'data_files', 'data_files').map((path) => absPath(path, base))
    const simSources = [...state.context.sources, ...files]
    if (simSources.length === 0) throw new ToolArgsError(['invalid files: expected at least one simulation source'])

    // xsim resolves relative $fopen/$readmemh names against its run dir.
    const xsimDir = join(state.context.projectDir, `${state.context.projectName}.sim`, 'sim_1', 'behav', 'xsim')
    mkdirSync(xsimDir, { recursive: true })
    for (const file of dataFiles) copyFileSync(file, join(xsimDir, file.split('/').pop()))

    const tcl = [
      `add_files -fileset sim_1 [list ${simSources.map(q).join(' ')}]`,
      `set_property top ${tbTop} [get_filesets sim_1]`,
      'update_compile_order -fileset sim_1',
      'launch_simulation',
      `run ${runTime}`,
      'close_sim',
      'puts "DSH_SIM_DONE"',
    ].join('\n')

    const result = await runStageTcl(sessionId, tcl, exec)
    const counters = result.output.match(/总计\s+(\d+)\s+组\s*\|\s*通过\s+(\d+)\s*\|\s*失败\s+(\d+)/)
    const dataMissing = /无法打开/.test(result.output)
    const inconsistent = /存在\s+\d+\s+处不一致/.test(result.output)
    let verdict = 'UNKNOWN'
    if (dataMissing) verdict = 'DATA_MISSING'
    else if (inconsistent) verdict = 'FAIL'
    else if (counters !== null) verdict = Number(counters[3]) > 0 ? 'FAIL' : Number(counters[1]) > 0 ? 'PASS' : 'NO_VECTORS'
    const hardFailure = result.error !== undefined || !result.ok || verdict === 'FAIL' || verdict === 'NO_VECTORS' || verdict === 'DATA_MISSING'
    if (hardFailure) {
      const tail = result.output.replace(/\s+$/, '').slice(-1500)
      state.stages.simulate = { status: 'failed', stage: 'simulate', summary: `simulation verdict ${verdict}: ${result.error ?? 'check the output tail'}` }
      throw flowError(
        `vivado simulation stage failed (verdict ${verdict}${result.error !== undefined ? `: ${result.error}` : ''}); output tail:\n${tail}`,
        'VIVADO_STAGE_FAILED',
      )
    }
    state.context = { ...state.context, tbTop, simFiles: files, dataFiles, runTime }
    const summary = counters === null
      ? `simulation finished (verdict ${verdict})`
      : `simulation: total ${counters[1]}, passed ${counters[2]}, failed ${counters[3]} (verdict ${verdict})`
    state.stages.simulate = {
      status: 'done',
      stage: 'simulate',
      startedAt: state.stages.simulate.startedAt ?? Date.now() - result.elapsedMs,
      finishedAt: Date.now(),
      elapsedMs: result.elapsedMs,
      summary,
      artifacts: [xsimDir],
    }
    return state.stages.simulate
  }

  async function runSynthesizeStage(sessionId, args, exec, state) {
    requireContext(state, ['projectDir', 'part', 'top'])
    const part = typeof args.part === 'string' && args.part.trim() !== '' ? args.part.trim() : state.context.part
    const top = typeof args.top === 'string' && args.top.trim() !== '' ? args.top.trim() : state.context.top
    const reports = reportDir(state)
    const utilization = join(reports, 'utilization.rpt')
    const timing = join(reports, 'timing_synth.rpt')

    const tcl = [
      `synth_design -top ${top} -part ${part}`,
      `report_utilization -file ${q(utilization)}`,
      `report_timing_summary -file ${q(timing)}`,
      'puts "DSH_SYNTH_DONE"',
    ].join('\n')

    const result = await runStageTcl(sessionId, tcl, exec)
    if (result.error !== undefined || !result.ok) {
      state.stages.synthesize = { status: 'failed', stage: 'synthesize', summary: result.error ?? 'synthesis stage failed' }
      throw flowError(`vivado synthesis stage failed: ${result.error ?? 'unknown error'}`, 'VIVADO_STAGE_FAILED')
    }
    state.stages.synthesize = {
      status: 'done',
      stage: 'synthesize',
      startedAt: state.stages.synthesize.startedAt ?? Date.now() - result.elapsedMs,
      finishedAt: Date.now(),
      elapsedMs: result.elapsedMs,
      summary: `synth_design done for ${top} @ ${part}; reports in ${reports}`,
      artifacts: [utilization, timing],
    }
    return state.stages.synthesize
  }

  async function runImplementStage(sessionId, args, exec, state) {
    requireContext(state, ['projectDir', 'top'])
    const top = typeof args.top === 'string' && args.top.trim() !== '' ? args.top.trim() : state.context.top
    const bitstream = args.bitstream !== false
    const relaxDrc = args.relax_drc === true || state.context.relaxDrc === true
    const reports = reportDir(state)
    const timing = join(reports, 'timing_route.rpt')
    const bit = join(state.context.projectDir, `${state.context.projectName}.bit`)

    const tcl = [
      'opt_design',
      'place_design',
      'route_design',
      `report_timing_summary -file ${q(timing)}`,
      relaxDrc ? [
        'set_property SEVERITY {Warning} [get_drc_checks KLOC-1]',
        'set_property SEVERITY {Warning} [get_drc_checks NSTD-1]',
        'set_property SEVERITY {Warning} [get_drc_checks UCIO-1]',
      ].join('\n') : '',
      bitstream ? `write_bitstream -force ${q(bit)}` : '',
      'puts "DSH_IMPL_DONE"',
    ].filter((line) => line.length > 0).join('\n')

    const result = await runStageTcl(sessionId, tcl, exec)
    if (result.error !== undefined || !result.ok) {
      state.stages.implement = { status: 'failed', stage: 'implement', summary: result.error ?? 'implementation stage failed' }
      throw flowError(`vivado implementation stage failed: ${result.error ?? 'unknown error'}`, 'VIVADO_STAGE_FAILED')
    }
    state.stages.implement = {
      status: 'done',
      stage: 'implement',
      startedAt: state.stages.implement.startedAt ?? Date.now() - result.elapsedMs,
      finishedAt: Date.now(),
      elapsedMs: result.elapsedMs,
      summary: `implementation done for ${top}${bitstream ? `; bitstream ${bit}` : ''}; timing report ${timing}`
        + `${relaxDrc ? '; DRC severity relaxed (logic validation only, not for hardware deployment)' : ''}`,
      artifacts: [timing, ...(bitstream ? [bit] : [])],
    }
    return state.stages.implement
  }

  const STAGE_RUNNERS = {
    project: runProjectStage,
    simulate: runSimulateStage,
    synthesize: runSynthesizeStage,
    implement: runImplementStage,
  }

  /** Run one stage through gate + executor, recording its state. */
  async function runStage(sessionId, stageId, args, exec, force) {
    const state = stateOf(sessionId)
    const def = stageDef(stageId)
    checkGate(state, stageId, force)
    state.stages[stageId] = { ...state.stages[stageId], status: 'running', startedAt: Date.now() }
    state.updatedAt = Date.now()
    try {
      const record = await STAGE_RUNNERS[stageId](sessionId, args, exec, state)
      state.updatedAt = Date.now()
      return record
    } catch (error) {
      state.updatedAt = Date.now()
      throw error
    }
  }

  // ---- stage tool result rendering --------------------------------------

  const STAGE_STATUSES = ['done', 'failed']

  function stageOutputSchema() {
    return {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', required: true },
        session_id: { type: 'string', required: true },
        stage: { type: 'string', required: true },
        status: { type: 'string', required: true, enum: STAGE_STATUSES },
        startedAt: { type: 'number' },
        finishedAt: { type: 'number' },
        elapsedMs: { type: 'number' },
        summary: { type: 'string' },
        artifacts: { type: 'array', items: { type: 'string' } },
      },
    }
  }

  function stageResultRender(value) {
    const text = `[${value.stage}] ${value.status} (${Math.round(value.elapsedMs ?? 0)}ms)\n${value.summary ?? ''}${value.artifacts?.length ? `\nartifacts:\n${value.artifacts.map((a) => `  ${a}`).join('\n')}` : ''}`
    return [{ type: 'text', text }]
  }

  function stageTool(name, description, parameters, stageId, runner, paramDefaults = {}) {
    return defineTool({
      name,
      description,
      parameters,
      output: {
        schema: stageOutputSchema(),
        render: (_args, value) => stageResultRender(value),
      },
      timeoutMs: 660_000,
      async execute(args, exec) {
        const sessionId = requiredString(args, 'session_id', 'session_id')
        liveSession(sessionId)
        const state = stateOf(sessionId)
        state.context.stageArgs = { ...(state.context.stageArgs ?? {}), [stageId]: args }
        const record = await runner(sessionId, { ...paramDefaults, ...args }, exec)
        return { ok: true, session_id: sessionId, ...record }
      },
    })
  }

  // ---- tool registrations -----------------------------------------------

  ctx.tools.register(stageTool(
    'vivado_stage_project',
    'Create or recreate the Vivado project for a session (create_project, add sources and constraints, set part and top). '
      + 'Runs first in the flow; later stages reuse the recorded project context.',
    {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      name: { type: 'string', required: true, description: 'Vivado project name; also the created directory name.' },
      part: { type: 'string', description: `Target device part; defaults to ${DEFAULT_PART}.` },
      dir: { type: 'string', description: 'Project directory (absolute, or relative to the workspace); defaults to vivado-projects/<name> under the workspace.' },
      sources: { type: 'array', items: { type: 'string' }, description: 'Verilog/SystemVerilog source files; absolute or workspace-relative paths.' },
      top: { type: 'string', required: true, description: 'Top module name for synthesis.' },
      xdc: { type: 'array', items: { type: 'string' }, description: 'Optional constraint files added to constrs_1.' },
      relax_drc: {
        type: 'boolean',
        description: 'Mark the project as a logic-only validation project: the implement stage may then downgrade '
          + 'KLOC-1/NSTD-1/UCIO-1 DRC errors to warnings so bitstream generation proceeds without XDC constraints. '
          + 'Never use for hardware deployment; defaults to false.',
      },
    },
    'project',
    (sessionId, args, exec) => runStage(sessionId, 'project', args, exec, false),
  ))

  ctx.tools.register(stageTool(
    'vivado_stage_simulate',
    'Run behavioral simulation with xsim on the session project (add files to sim_1, set the testbench top, launch_simulation, run, close_sim). '
      + 'Data files (e.g. vectors.mem read by $fopen/$readmemh) are copied into the xsim run directory first. Requires the project stage.',
    {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      top: { type: 'string', required: true, description: 'Testbench top module name.' },
      files: { type: 'array', items: { type: 'string' }, description: 'Extra simulation sources (e.g. the testbench); the project sources are added automatically.' },
      data_files: { type: 'array', items: { type: 'string' }, description: 'Data files copied into the xsim run directory for relative $fopen/$readmemh paths.' },
      run: { type: 'string', description: 'Simulation run time (e.g. "all", "100us"); defaults to "all".' },
    },
    'simulate',
    (sessionId, args, exec) => runStage(sessionId, 'simulate', args, exec, false),
  ))

  ctx.tools.register(stageTool(
    'vivado_stage_synthesize',
    'Synthesize the session project (synth_design) and write utilization and timing reports under <project>/reports. '
      + 'Requires the project and simulation stages (use vivado_run_flow force to bypass gates).',
    {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      part: { type: 'string', description: 'Target device part; defaults to the project part.' },
      top: { type: 'string', description: 'Top module; defaults to the project top.' },
    },
    'synthesize',
    (sessionId, args, exec) => runStage(sessionId, 'synthesize', args, exec, false),
  ))

  ctx.tools.register(stageTool(
    'vivado_stage_implement',
    'Implement the session design (opt_design, place_design, route_design), write the routed timing report, and '
      + 'optionally generate the bitstream. Requires the synthesis stage.',
    {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      bitstream: { type: 'boolean', description: 'Write the bitstream after routing; defaults to true.' },
      top: { type: 'string', description: 'Top module; defaults to the project top.' },
      relax_drc: {
        type: 'boolean',
        description: 'Downgrade KLOC-1/NSTD-1/UCIO-1 DRC errors to warnings so a logic-only design without XDC '
          + 'constraints can still generate a bitstream. For validation only, never for hardware deployment; defaults to false.',
      },
    },
    'implement',
    (sessionId, args, exec) => runStage(sessionId, 'implement', args, exec, false),
  ))

  ctx.tools.register(defineTool({
    name: 'vivado_run_flow',
    description: 'Run one or more flow stages in order (project -> simulate -> synthesize -> implement) using the '
      + 'session\'s recorded context. Stages whose predecessors are not done fail with VIVADO_FLOW_GATE unless '
      + 'force is true; stages missing context fail with VIVADO_FLOW_MISSING_CONTEXT. Stops at the first failed stage.',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      stages: {
        type: 'array',
        items: { type: 'string' },
        description: 'Stage ids in execution order, or "all" for the full flow; defaults to "all".',
      },
      force: { type: 'boolean', description: 'Bypass predecessor gates; defaults to false.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
          stages: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                stage: { type: 'string', required: true },
                status: { type: 'string', required: true, enum: ['done', 'failed', 'skipped'] },
                summary: { type: 'string' },
                error: { type: 'string' },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.stages.map((entry) => `[${entry.stage}] ${entry.status}${entry.error !== undefined ? `: ${entry.error}` : entry.summary !== undefined ? `: ${entry.summary}` : ''}`).join('\n'),
      }],
    },
    timeoutMs: 660_000,
    async execute(args, exec) {
      const sessionId = requiredString(args, 'session_id', 'session_id')
      liveSession(sessionId)
      const requested = args.stages === undefined || (Array.isArray(args.stages) && args.stages.length === 1 && args.stages[0] === 'all')
        ? FLOW.stages.map((stage) => stage.id)
        : stringList(args, 'stages', 'stages')
      const force = args.force === true
      const state = stateOf(sessionId)
      const results = []
      let ok = true
      for (const stageId of requested) {
        stageDef(stageId)
        if (!ok) {
          results.push({ stage: stageId, status: 'skipped' })
          continue
        }
        try {
          // Replay the arguments last recorded by the stage tool.
          const record = await runStage(sessionId, stageId, { ...(state.context.stageArgs?.[stageId] ?? {}) }, exec, force)
          results.push({ stage: stageId, status: record.status, summary: record.summary })
        } catch (error) {
          ok = false
          results.push({ stage: stageId, status: 'failed', error: error?.message ?? String(error) })
        }
      }
      return { ok, session_id: sessionId, stages: results }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'vivado_flow_status',
    description: 'Return the current flow state for a session: per-stage status and the recorded project context.',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
          flow: { type: 'json' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: FLOW.stages.map((stage) => {
          const record = value.flow?.stages?.[stage.id]
          return `[${stage.id}] ${record?.status ?? 'pending'}${record?.summary !== undefined ? ` — ${record.summary}` : ''}`
        }).join('\n'),
      }],
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      const sessionId = requiredString(args, 'session_id', 'session_id')
      liveSession(sessionId)
      const state = stateOf(sessionId)
      return {
        ok: true,
        session_id: sessionId,
        flow: {
          id: FLOW.id,
          description: FLOW.description,
          stages: state.stages,
          context: state.context,
          updatedAt: state.updatedAt,
        },
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'vivado_get_report',
    description: 'Read a report written by a flow stage (utilization, synthesis timing, routed timing) or an '
      + 'explicit report file under the project, and return its content (bounded).',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Session id returned by vivado_start_session.' },
      report: {
        type: 'string',
        enum: ['utilization', 'timing_synth', 'timing_route'],
        description: 'Named report; use path for any other file.',
      },
      path: { type: 'string', description: 'Explicit report file path (absolute or workspace-relative).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
          path: { type: 'string', required: true },
          content: { type: 'string', required: true },
          truncated: { type: 'boolean', required: true },
          bytes: { type: 'integer', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.content }],
    },
    timeoutMs: 30_000,
    async execute(args, exec) {
      const sessionId = requiredString(args, 'session_id', 'session_id')
      liveSession(sessionId)
      const state = stateOf(sessionId)
      const base = await baseDir(exec)
      let path
      if (typeof args.path === 'string' && args.path.trim() !== '') {
        path = absPath(args.path, base)
      } else if (args.report === 'utilization' || args.report === 'timing_synth' || args.report === 'timing_route') {
        const names = {
          utilization: 'utilization.rpt',
          timing_synth: 'timing_synth.rpt',
          timing_route: 'timing_route.rpt',
        }
        path = join(reportDir(state), names[args.report])
      } else {
        throw new ToolArgsError(['expected one of report (utilization/timing_synth/timing_route) or a non-empty path'])
      }
      if (!existsSync(path)) {
        throw flowError(`vivado report not found: ${path}`, 'VIVADO_REPORT_MISSING')
      }
      const raw = readFileSync(path)
      const truncated = raw.length > reportMaxBytes
      const content = raw.subarray(0, reportMaxBytes).toString('utf8')
      return { ok: true, session_id: sessionId, path, content, truncated, bytes: raw.length }
    },
  }))

  // ---- skill registration (optional: mounts only with the skills service)

  ctx.inject(['skills'], (skillCtx) => {
    skillCtx.skills.register({
      name: 'vivado-flow',
      source: 'runtime',
      description: 'Vivado stage workflow: project, simulation, synthesis, implementation, and reports through the vivado_* tools.',
      content: [
        '# Vivado flow 阶段工作流（vivado-flow）',
        '',
        '当用户要求“跑 Vivado 流程”（建工程、仿真、综合、实现、生成比特流、看报告）时使用本技能。',
        '',
        '## 阶段顺序与关卡',
        '',
        '1. **project（编写/工程）**：`vivado_stage_project` — create_project、加源文件/约束、设 part 与 top。',
        '2. **simulate（仿真）**：`vivado_stage_simulate` — xsim 行为仿真；测试台用相对路径读的数据文件（$fopen/$readmemh）会自动拷贝到 xsim 运行目录。',
        '3. **synthesize（综合）**：`vivado_stage_synthesize` — synth_design + utilization/timing 报告（写到 <project>/reports）。',
        '4. **implement（实现+比特流）**：`vivado_stage_implement` — opt/place/route + 时序报告 + write_bitstream。',
        '',
        '每个阶段默认要求前置阶段已完成（关卡），`vivado_run_flow` 可用 `force: true` 跳过；缺上下文（如没跑过 project）会报 VIVADO_FLOW_MISSING_CONTEXT。',
        '',
        '## 典型用法',
        '',
        '- 先 `vivado_start_session`（headless）拿 session id，再按顺序调用阶段工具；工程目录默认在 `<workspace>/vivado-projects/<name>`。',
        '- 跑完整流程：先 `vivado_stage_project`、`vivado_stage_simulate` 记录上下文，再 `vivado_run_flow stages: ["synthesize", "implement"]`；或逐个调用四个阶段工具。',
        '- 中途用 `vivado_flow_status` 查进度；用 `vivado_get_report`（utilization / timing_synth / timing_route 或显式 path）读报告。',
        '- 会话内的 Tcl 状态（当前工程）跨调用保持；同一 session 换新流程时重跑 `vivado_stage_project`（-force 重建）。',
        '- 结束务必 `vivado_close_session`；插件卸载/禁用会杀掉所有遗留进程。',
        '',
        '## 注意事项',
        '',
        '- 所有路径按绝对路径传给 Vivado，工作区内相对路径会基于会话工作区解析；新建文件都落在工作区内。',
        '- 阶段工具默认等待上限 600s；大设计综合/实现可能超过，需拆成多次 Tcl 或调小设计规模。',
        '- 阶段失败会抛 VIVADO_STAGE_FAILED（消息含 Vivado 错误），按错误修正后重跑该阶段即可；`-force` 重建不丢流程状态。',
      ].join('\n'),
    })
  })

  // Drop flow state when a session dies; clear the rest on plugin unload.
  sessions.onExit((sessionId) => flows.delete(sessionId))
  ctx.effect(() => () => flows.clear())
}
