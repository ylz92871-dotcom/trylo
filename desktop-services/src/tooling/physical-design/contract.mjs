// Single source for MCP tools/list, desktop catalogue, host health and permission names.
const number = { type: 'number' };
const text = { type: 'string', minLength: 1 };
const list = (items, minItems = 0) => ({ type: 'array', items, minItems });
const pair = { ...list(number, 2), maxItems: 2 };
const record = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false });
const tool = (name, description, properties, required) =>
  ({ name, description, inputSchema: record(properties, required) });
const arm = { upper_mm: number, forearm_mm: number, payload_g: number };
const wire = record({ joint: text, net: text, pin: text, channel: text });
const sample = { t_ms: number, joint_names: list(text, 1), feedback: list(number, 1), reference: list(number, 1) };
const tracking = list(record(sample), 1);
const qos = record({ reliability: text, durability: text, liveliness: text, deadline_ns: number, lease_duration_ns: number }, []);
const endpoint = record({ topic: text, topic_type: text, endpoint_type: text, qos_profile: qos,
  node_name: text, node_namespace: text }, ['topic', 'topic_type', 'endpoint_type', 'qos_profile']);
const report = record({ lane: text, study_id: text, body_id: text, evidence_kind: text, status: text,
  issues: list(text), next_experiment: text });

const range = (minimum, maximum) => ({ type: 'number', minimum, maximum });
const xy = { ...list(range(-1000, 1000), 2), maxItems: 2 };
const episode = {
  task: record({
    start_mm: xy, target_mm: xy, size_mm: range(24, 40), mass_g: range(20, 200),
    tray_inner_mm: range(20, 400), rim_mm: range(1, 80), hold_ms: { type: 'integer', minimum: 1 },
  }, ['start_mm', 'target_mm']),
  stock: record({
    axes: list({ type: 'string', enum: ['xz', 'xyz'] }), spans_mm: list(range(50, 600)),
    openings_mm: list(range(20, 100)), grip_forces_n: list(range(.1, 30)), pad_frictions: list(range(.05, 2)),
  }, []),
  world: record({
    offset_mm: { ...list(range(-8, 8), 3), maxItems: 3 },
    friction_scale: range(.01, 2), blind: { type: 'boolean' },
    reverse_x: { type: 'boolean' }, reverse_y: { type: 'boolean' },
  }, []),
};

const synthesis = {
  task: episode.task,
  resources: record({
    base_mm: xy, bar_mm: range(0, 600), max_link_mm: range(40, 600),
    hinges: { type: 'integer', minimum: 0 }, stroke_mm: range(0, 600),
    opening_mm: range(20, 100), grip_forces_n: episode.stock.properties.grip_forces_n, pad_friction: range(.05, 2),
  }, []),
  world: record({ offset_mm: episode.world.properties.offset_mm,
    friction_scale: episode.world.properties.friction_scale, blind: { type: 'boolean' } }, []),
};

export const EXPERIMENT_SCHEMA = record(episode, ['task']);
// One synthesis request: task, resources and world only. The MCP tool adds
// `output` for its summary/model choice; the desktop entry must never receive it.
export const SYNTHESIS_SCHEMA = record(synthesis, ['task']);
export const SIMULATION_TOOLS = [
  tool('simulate_body', '在本地 MuJoCo 中从库存选配滑台和夹爪，主动标定，抓起方块移入托盘，验收失败后重选。输入起点和盘中心 [x,y] 毫米。默认边长 30 mm、65 g、盘内宽 90 mm、盘沿 12 mm、稳定 400 ms。stock 可限定零件，world 可注入装偏、摩擦变化或失明。output=model 附最后一版 MJCF 和控制计划。verify=true 检查实体干涉并对通过的装配复测加重、低摩擦和反装。optimize=true 启用复测并在库存内寻找能通过扰动的替代装配，重新装配确认后返回新结果，resilience 保留原始复测和候选依据。只做仿真。',
    { ...episode, output: { type: 'string', enum: ['summary', 'model'] },
      verify: { type: 'boolean' }, optimize: { type: 'boolean' } }, ['task']),
  tool('study_bodies', '在一次离线仿真中依次运行多个 simulate_body 任务，重测每个身体，按失败与恢复证据迁移或撤回夹持经验。withdraw 填从 1 开始的先前任务序号。经验仅在本次请求中有效。',
    { episodes: list(record({ ...episode, withdraw: list({ type: 'integer', minimum: 1 }) }, ['task']), 1) }),
  tool('synthesize_body', '从搬运任务合成新机构。只需提供 task.start_mm 和 target_mm。根据安装点 base_mm、杆料总长 bar_mm、单杆上限 max_link_mm、可用转轴数 hinges 和可选末级伸缩行程 stroke_mm，生成平面转动链、等长切杆和关节指令，使用固定升降夹具。MuJoCo 离线试抓，依据观测换型。output=model 返回最后实跑的 MJCF 和控制序列。看 verdict 与 selected_id 确认是否通过。', {
    ...SYNTHESIS_SCHEMA.properties,
    output: { type: 'string', enum: ['summary', 'model'] },
  }, ['task']),
];

export const DESIGN_TOOLS = [
  tool('evaluate_design', '离线评估双连杆 XZ 机械臂。按目标顺序求解可达性、静止到静止五次轨迹、肩肘峰值力矩及余量。限值按肩、肘排序，仅筛选理想模型。',
    { ...arm, targets_mm: list(pair, 2), segment_s: number, limits_nm: pair }),
  tool('screen_arm', '计算平面双杆的可达性、关节角和静态重力矩。输入为毫米制 [X,Z] 目标。', { ...arm, targets_mm: list(pair, 1) }),
  tool('trajectory_loads', '估算肩绝对角、肘相对角组成的有序轨迹的力矩峰值。每段时长相同，角度为度。', { ...arm, poses_deg: list(pair, 2), segment_s: number }),
  tool('arm_mjcf', '生成双杆被动 MJCF 文本，接触关闭，不运行仿真。', arm),
  tool('check_wiring', '对比一对一信号的设计和观察接线表，检查引脚或通道互换。共享总线需另行检查。', { design: list(wire), actual: list(wire) }),
  tool('audit_tracking', '检查离线关节日志的跟踪误差和时间断档。位置用已解绕的 rad，缺失目标不能补造。',
    { samples: tracking, joint: text, tolerance_rad: number, max_gap_ms: number }),
  tool('audit_ros_qos', '检查离线 ROS 2 发布订阅端点的 QoS 快照。使用 PUBLISHER 或 SUBSCRIPTION，不连接 ROS 网络。', { endpoints: list(endpoint, 1) }),
  tool('audit_tip', '按曝光时刻对齐已标定的末端 XZ 观测和编码器位置，计算平面串联关节的正算残差。长度按关节顺序，角度用 rad。',
    { joint_names: list(text, 1), lengths_mm: list(number, 1),
      samples: list(record(sample, ['t_ms', 'joint_names', 'feedback']), 1),
      observations: list(record({ t_ms: number, valid: { type: 'boolean' }, xz_mm: pair }, ['t_ms', 'valid']), 1), max_gap_ms: number }),
  tool('fit_joint_delay', '用独立等间隔日志估计延迟和增益。至少两次 train、一次 validation、一次 test。使用过去帧，报告 MAE、P95 和回退建议。history_steps 默认 8。',
    { joint: text, dt_ms: number, history_steps: { type: 'integer', minimum: 2 },
      trials: list(record({ trial_id: text, split: { enum: ['train', 'validation', 'test'], type: 'string' }, samples: tracking }), 4) },
    ['joint', 'dt_ms', 'trials']),
  tool('identify', '用独立的等采样率训练和测试角度序列比较二阶预测、保持与匀速外推，单位 rad。', { train: list(number, 3), test: list(number, 3) }),
  tool('review_study', '按相同研究和机型汇总 mechanical、electronics、simulation、ros、perception、learning 六组的报告摘要。保留失败和缺失项，不代表实物验收。',
    { study_id: text, body_id: text, results: list(report) }),
  ...SIMULATION_TOOLS,
];

export const DESIGN = Object.freeze({ id: 'physical-design', displayName: '机械臂设计与验证', version: '0.2.0',
  serverName: 'trylo-body', expectedTools: DESIGN_TOOLS.map(tool => tool.name) });

export function validateInput(schema, value, field = 'input') {
  function invalid() { throw new Error('invalid_design_input: ' + field); }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw new Error('missing_design_field: ' + key);
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) invalid();
      validateInput(schema.properties[key], child, field + '.' + key);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < schema.minItems || value.length > schema.maxItems) invalid();
    value.forEach((item, i) => validateInput(schema.items, item, field + '[' + i + ']'));
  } else if (schema.type === 'number' || schema.type === 'integer') {
    if (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum
        || (schema.type === 'integer' && !Number.isSafeInteger(value))) invalid();
  } else if (typeof value !== schema.type || (schema.enum && !schema.enum.includes(value))
      || (schema.minLength && value.trim().length < schema.minLength)) invalid();
}
