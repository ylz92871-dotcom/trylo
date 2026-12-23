import { FRAME_LIMIT } from '../../protocol/frames.mjs';
import { EXPERIMENT_SCHEMA, SYNTHESIS_SCHEMA, validateInput } from './contract.mjs';
import { compute as runWorker } from './runtime.mjs';

const idSchema = { type: 'string', minLength: 1 };
const stopSchema = { type: 'object', required: ['requestId'], properties: { requestId: idSchema } };
const runSchema = { type: 'object', required: ['requestId', 'experiment'],
  properties: { requestId: idSchema, experiment: EXPERIMENT_SCHEMA,
    verify: { type: 'boolean' }, optimize: { type: 'boolean' } } };
// `mode` is optional so every existing slide-table request keeps its envelope.
// A synthesis request never carries output, stock, verify, optimize or capture.
const chainSchema = { type: 'object', required: ['mode', 'requestId', 'experiment'],
  properties: { mode: { type: 'string', enum: ['synthesis'] }, requestId: idSchema,
    experiment: SYNTHESIS_SCHEMA } };

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function runSchemaFor(params) {
  if (params?.mode === undefined) return runSchema;
  if (params.mode === 'synthesis') return chainSchema;
  throw failure('SIMULATION_INPUT', '仿真模式无效。');
}

function validate(schema, params) {
  try {
    validateInput(schema, params);
  } catch {
    throw failure('SIMULATION_INPUT', '仿真参数无效，请检查任务、库存和环境设置。');
  }
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(params.requestId)) {
    throw failure('SIMULATION_INPUT', '仿真请求编号无效。');
  }
}

function runtimeFailure(error) {
  if (error?.message === 'design_python_missing') {
    return failure('SIMULATION_UNAVAILABLE', '本地分析环境缺少 Python 3.10 或更高版本。');
  }
  return failure('SIMULATION_UNAVAILABLE', '本地仿真组件缺失或校验失败，请检查工具版本。');
}

// Preserve the existing IPC frame limit. Only large runs need correlated
// parts. Six bytes cover the worst JSON escape of a UTF-16 code unit.
async function sendRun(run, requestId, emit, signal) {
  const text = JSON.stringify(run);
  if (Buffer.byteLength(text) <= FRAME_LIMIT / 2) return run;
  const chunkSize = Math.floor((FRAME_LIMIT - 1024) / 6);
  let parts = 0;
  for (let offset = 0; offset < text.length; offset += chunkSize) {
    signal.throwIfAborted();
    await emit('bodySimulationPart', { requestId, index: parts, text: text.slice(offset, offset + chunkSize) });
    parts++;
  }
  // The final emit can yield to cancellation too.
  signal.throwIfAborted();
  return { parts };
}

export function createManualSimulation({ resolve, compute = runWorker, emit }) {
  const active = new Map();
  return {
    async run(params) {
      validate(runSchemaFor(params), params);
      const { requestId, experiment } = params;
      const synthesis = params.mode === 'synthesis';
      const verify = !synthesis && params.verify === true;
      const optimize = !synthesis && params.optimize === true;
      if (active.has(requestId)) throw failure('SIMULATION_BUSY', '这次仿真已在运行。');
      const controller = new AbortController();
      const { signal } = controller;
      active.set(requestId, controller);
      try {
        let runtime;
        try {
          runtime = await resolve(undefined, signal);
        } catch (error) {
          throw runtimeFailure(error);
        }
        signal.throwIfAborted();
        if (!runtime?.simulationPython) {
          const detail = runtime?.simulationError ? '仿真环境不可用，请检查 MuJoCo 3.3.7、NumPy 2.3.5 和' : '尚未配置仿真环境，请检查';
          throw failure('SIMULATION_UNAVAILABLE', detail + '宿主的 TRYLO_SIMULATION_PYTHON 设置。');
        }
        const command = synthesis
          ? { name: 'synthesize_body', input: experiment, capture: true }
          : { name: 'simulate_body', input: experiment, capture: true };
        if (verify || optimize) command.verify = true;
        if (optimize) command.optimize = true;
        const result = await compute(runtime, command, signal);
        signal.throwIfAborted();
        return await sendRun(result, requestId, emit, signal);
      } catch (error) {
        if (signal.aborted) throw failure('SIMULATION_CANCELLED', '仿真已取消。');
        if (error?.code === 'SIMULATION_UNAVAILABLE') throw error;
        throw failure('SIMULATION_FAILED', '未能完成本地仿真，请检查仿真环境后重试。');
      } finally {
        active.delete(requestId);
      }
    },
    cancel(params) {
      validate(stopSchema, params);
      const controller = active.get(params.requestId);
      controller?.abort();
      return { cancelled: Boolean(controller) };
    },
    dispose() {
      for (const controller of active.values()) controller.abort();
    },
  };
}
