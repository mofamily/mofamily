'use strict';
// 墨渠 UI 自检的数据夹具：按主进程 snapshotData() 的输出形状构造几种任务状态。
// 只用于 scripts/verify-ui.mjs（不连真实 channel.db、注册表与兄弟产品）。
// 口径（2026-12-12 架构纠偏）：墨渠对接的是 agent（墨坊），不直接对接墨桥——夹具里的调用对象只有 mofang / mokb。

const minutesAgo = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

const ARTICLE = '文字部分包含 AI Agent、MCP、Tool 与 Function 的关系和易混点，能沉淀为开发理解与踩坑经验。Agent 负责规划与决策，MCP 是模型与外部工具之间的标准连接方式，Tool 是模型可以调用的单个能力，Function 是工具在代码层面的实现形态。';

function task(overrides) {
  return {
    id: 't-1',
    source_type: 'web',
    site: 'ghz',
    source_url: 'https://mp.weixin.qq.com/s/dX14HbTvVpvxvgdqoC_Jg',
    title: 'AI Agent 的完整架构，建议收藏',
    verdict: null,
    user_decision: 'pending',
    status: 'queued',
    detail: null,
    model: null,
    elapsed_ms: null,
    created_at: minutesAgo(5),
    batch_id: null,
    ...overrides,
  };
}

const POINTS = [
  'AI Agent 的完整架构图适合 AI 应用开发人员，包括 Agent 开发和 MCP 程序开发。',
  'MCP 是模型与外部工具之间的标准连接方式，Tool 是模型可以调用的单个能力。',
  'Function 是工具在代码层面的实现形态，同一个工具可以用不同的编程语言实现。',
  'Agent 负责规划与决策：把目标拆成步骤，选择合适的工具，并根据返回结果调整下一步。',
  'Tool 与 Function 的区别：Tool 面向模型，描述「能做什么」；Function 面向开发者，描述「怎么实现」。',
  '接入 MCP 时，先在 MCP 服务端注册工具，再让 Agent 通过 MCP 客户端发现并调用这些工具。',
  '易混点：MCP 不是模型，也不是提示词框架；它只约定模型与工具之间如何发现和调用。',
  '把上述关系沉淀成文档，可以减少团队在 Agent 开发中的理解偏差与重复踩坑。',
].map((content, index) => ({
  id: `t-1#p${index}`,
  task_id: 't-1',
  content,
  anchor: index % 3 === 2 ? null : `段落#${index + 2}`,
  verify_state: 'unverified',
  verify_url: null,
  verify_note: null,
}));

const OUT_DIR = 'C:\\Users\\jz\\AppData\\Roaming\\MoFamily\\mochannel\\out';
const ARCHIVE_DIR = 'C:\\Users\\jz\\AppData\\Roaming\\MoFamily\\mochannel\\archive';
const MODEL = 'glm-4.6';

function call(id, overrides) {
  return {
    id,
    task_id: 't-1',
    time: minutesAgo(20 - id),
    stage: 'analyze',
    target: 'mofang',
    path: '/family/chat',
    model: MODEL,
    request: JSON.stringify({ skill: 'mochannel.screen@1.0.0', messages: [{ role: 'system', content: '你是内容甄别助手。'.repeat(40) }, { role: 'user', content: ARTICLE.repeat(12) }], temperature: 0.2 }),
    response: JSON.stringify({ verdict: 'useful', reason: ARTICLE, points: POINTS.map(p => ({ content: p.content, anchor: p.anchor })), official: ['https://modelcontextprotocol.io'] }),
    ok: true,
    error: null,
    elapsed_ms: 16456,
    skill: 'mochannel.screen@1.0.0',
    ...overrides,
  };
}

const OPS = [
  ['task', '接入来源：webpage/generic https://mp.weixin.qq.com/s/dX14HbTvVpvxvgdqoC_Jg'],
  ['task', '文本化完成：提取到 12 段文字，共 1860 字'],
  ['task', '甄别完成：有用（glm-4.6），8 条知识点，等待你的决策'],
  ['system', '应用启动：channel.db 已加载，HTTP 端点就绪'],
  ['task', '任务失败：域名解析结果包含非公网地址，已阻止请求'],
  ['task', '接入来源：webpage/generic https://weixin.qq.com/sph/ApNz7SCNN7'],
  ['gate', '决策：改判为消遣 → 只留档到 archive'],
  ['verify', '联网验证完成：3 条已验证、2 条未验证、1 条存疑'],
  ['agent', '来源获取 agent：首次抓取无正文，已改用移动端入口重试成功'],
  ['agent', '墨坊梳理完成：整理为 5 个主题段落'],
  ['deliver', '产物已生成：out/ai-agent-arch-t-9.md、out/ai-agent-arch-t-9.html'],
  ['mokb', '墨库扫描源已注册，增量扫描完成：新增 1 篇'],
  ['task', `任务失败：墨坊在限定时间内没有返回（与来源网站无关）。`],
  ['system', '上次退出时任务尚未完成，已停止；请重新接入来源'],
].map(([kind, text], index) => ({ time: minutesAgo(3 + index * 4), kind, text, task_id: kind === 'system' ? null : 't-1' }));

const FAMILY = [
  { name: '墨坊', online: true, version: '0.1.0', detail: '墨坊在线' },
  { name: '墨库', online: false, version: null, detail: '墨库未运行' },
  { name: '墨镜', online: false, version: null, detail: '墨镜无响应：连接超时' },
];

// 外部 agent（《外部Agent接入方案》2026-12-20）：墨坊是内置默认、不在清单里；这里是两个按方式②接入的命令行。
const AGENTS = [
  { id: 'agent-qoder', name: 'Qoder 命令行', method: 'command', enabled: true, steps: ['analyze'], config: { command: 'qodercli.exe', args: ['-p'], promptVia: 'stdin', output: 'text' }, lastTest: { at: minutesAgo(25), ok: true, message: '回答：你好', elapsedMs: 1830 }, createdAt: minutesAgo(60), updatedAt: minutesAgo(25) },
  { id: 'agent-dsh', name: 'DSH', method: 'command', enabled: true, steps: ['analyze', 'verify'], config: { command: 'node', args: ['dsh\\lib\\bin.js', 'headless', '-'], promptVia: 'stdin', output: 'text' }, lastTest: { at: minutesAgo(50), ok: false, message: 'MISSING_CREDENTIAL: no API key for provider route "deepseek-official"', elapsedMs: 640 }, createdAt: minutesAgo(60), updatedAt: minutesAgo(50) },
];
const ROUTES_QODER = { analyze: 'agent-qoder', verify: 'mofang', source: 'mofang' };

// 技能清单（与 src/core/skills/registry.ts 里的三个技能一致；工具只有 agent 通道 mofang.chat）。
const SKILLS = [
  { id: 'mochannel.screen', version: '1.0.0', purpose: '判断一段内容是有用知识还是消遣内容，并提取带锚点的知识点', tools: ['mofang.chat'] },
  { id: 'mochannel.verify', version: '1.0.0', purpose: '依据检索到的证据判断知识点是否成立', tools: ['mofang.chat'] },
  { id: 'mochannel.source-agent', version: '1.1.0', purpose: '常规提取失败后，判断网页正文在页面摘要的哪一部分', tools: ['mofang.chat', 'inspect_page', 'finish', 'give_up'] },
];

// 工具（视频下载与转写、图片文字识别）随安装包一起提供：默认按「已就绪」构造；没带上的场景在下面单独给出。
const TOOLS_READY = [
  { id: 'yt-dlp', name: '视频字幕与下载（yt-dlp）', ready: true, source: '随安装包' },
  { id: 'ffmpeg', name: '音频抽取（ffmpeg）', ready: true, source: '随安装包' },
  { id: 'faster-whisper', name: '语音转文字（faster-whisper）', ready: true, source: '随安装包' },
  { id: 'paddleocr', name: '图片文字识别（PaddleOCR）', ready: true, source: '随安装包' },
];
const TOOLS_MISSING = TOOLS_READY.map(tool => ({ ...tool, ready: false, source: null }));

const base = () => ({
  outbox: { out: OUT_DIR, archive: ARCHIVE_DIR },
  mokbRegistered: false,
  mokbStatusMessage: '扫描源未注册，采纳时自动注册',
  family: FAMILY,
  skills: SKILLS,
  tools: TOOLS_READY,
  toolsNote: null,
  mofangDock: {
    workdir: null,
    defaultDir: 'C:\\Users\\jz\\AppData\\Roaming\\MoFamily\\mochannel\\workspace',
    modelSnapshot: { model: MODEL, provider: 'zhipu', capturedAt: minutesAgo(30) },
    configChanges: [
      { time: minutesAgo(12), field: 'outboxDir', old_value: null, new_value: 'D:\\墨渠产物', origin: '设置页' },
      { time: minutesAgo(40), field: 'sessionBinding', old_value: null, new_value: 'mp.weixin.qq.com/s/dX14… → mp.weixin.qq.com/s/dX14…', origin: '设置页' },
    ],
  },
});

const GATING = task({
  id: 't-1',
  verdict: 'useful',
  status: 'gating',
  model: MODEL,
  elapsed_ms: 16456,
  detail: ARTICLE,
});

// 消遣、一条知识点都没提取到：决策门上只有「留档」和「重新甄别」能点，补一条知识点后才能改判进墨库。
const ZERO_POINTS = task({
  id: 't-0',
  title: '周末去哪儿吃：城市探店合集',
  source_url: 'https://mp.weixin.qq.com/s/ZeroPoints000000',
  verdict: 'leisure',
  status: 'gating',
  model: MODEL,
  elapsed_ms: 9200,
  detail: '通篇是探店打卡与情绪表达，没有可沉淀的知识点。',
  created_at: minutesAgo(3),
});

// 墨坊没运行导致甄别失败：失败的那次调用也留了痕；任务卡上给出「重新甄别」。
const MOFANG_OFFLINE = '墨坊未运行——甄别需要墨坊。 请先启动墨坊并确认已启用可用模型，再点「重新甄别」（不用重新接入来源）。（原文：墨坊没有回应（registry 中没有 mofang 的活跃端点（对方可能未运行）））';
const FAILED = task({ id: 't-21', status: 'failed', detail: MOFANG_OFFLINE, created_at: minutesAgo(4) });
// 外部 agent 甄别没回应：失败停在甄别这一步、记下是哪个 agent，任务卡上给出「重新调用它 / 换一个 agent 重试」（不自动重试、不自动换人）。
const QODER_SILENT = 'Qoder 命令行在限定时间内没有回应。 可以重新调用「Qoder 命令行」，或换一个 agent 重试；要不要重试由你决定。（原文：外部 agent「Qoder 命令行」没有回应（等待 150 秒没有结果））';
const AGENT_FAILED = task({ id: 't-31', status: 'failed', detail: QODER_SILENT, created_at: minutesAgo(4), fail_step: 'analyze', fail_agent: 'agent-qoder' });
const AGENT_CALL = call(9, { task_id: 't-31', target: 'agent-qoder', path: 'command:agent-qoder', model: null, ok: false, error: '外部 agent「Qoder 命令行」没有回应（等待 150 秒没有结果）', response: null, elapsed_ms: 150_000, request: JSON.stringify({ skill: 'mochannel.screen@1.0.0', messages: [{ role: 'system', content: '你是内容甄别助手。' }, { role: 'user', content: ARTICLE }] }) });

const HISTORY = [
  GATING,
  task({ id: 't-9', title: 'MCP 与 Function Calling 的区别', verdict: 'useful', user_decision: 'approved', status: 'done', model: MODEL, elapsed_ms: 48210, detail: '产物已生成', created_at: minutesAgo(90) }),
  task({ id: 't-8', title: '周末去哪儿吃：城市探店合集', verdict: 'leisure', user_decision: 'approved', status: 'done', model: MODEL, detail: '已留档到 archive', created_at: minutesAgo(140) }),
  task({ id: 't-7', title: 'https://weixin.qq.com/sph/ApNz7SCNN7', status: 'stopped', detail: '上次退出时任务尚未完成，已停止；请重新接入来源', created_at: minutesAgo(200) }),
  task({ id: 't-6', title: 'https://weixin.qq.com/sph/ApNz7SCNN7', status: 'failed', detail: '任务失败：域名解析结果包含非公网地址，已阻止请求', created_at: minutesAgo(230) }),
  task({ id: 't-5', title: null, status: 'failed', detail: '任务失败：墨坊在限定时间内没有返回（与来源网站无关）。', created_at: minutesAgo(260) }),
];

const CALLS = [
  call(1, { stage: 'source-agent', request: JSON.stringify({ skill: 'mochannel.source-agent@1.1.0', goal: '取到公众号文章正文', attempts: [{ try: '桌面端页面', result: '只有页面外壳' }, { try: '移动端入口', result: '取到 12 段文字' }] }) }),
  call(2, { elapsed_ms: 16456 }),
  call(3, { stage: 'verify', skill: 'mochannel.verify@1.0.0', elapsed_ms: 21300, response: JSON.stringify({ results: POINTS.map((p, i) => ({ content: p.content, state: i < 3 ? 'verified' : i === 5 ? 'conflict' : 'unverified' })) }) }),
  call(4, { stage: 'refine', path: '/family/refine', skill: null, elapsed_ms: 30012, ok: false, error: '墨坊梳理未成功：HTTP 503 mofang offline', response: null, request: JSON.stringify({ points: POINTS.map(p => p.content), style: '主题段落' }) }),
  call(5, { stage: 'mokb-sync', target: 'mokb', path: '/api/settings', model: null, skill: null, elapsed_ms: 41, request: JSON.stringify({ sources: [{ name: 'mochannel', root: OUT_DIR, type: 'dir', enabled: true, prefix: 'mochannel' }] }), response: JSON.stringify({ ok: true }) }),
];

/** 调用记录很多（一次任务里验证、梳理各有多次调用）——检查点开靠后的记录时能否滚到可见位置。 */
const MANY_CALLS = Array.from({ length: 14 }, (_, index) => call(index + 1, {
  stage: index < 2 ? 'analyze' : index < 10 ? 'verify' : index < 12 ? 'refine' : 'mokb-sync',
  target: index < 12 ? 'mofang' : 'mokb',
  path: index < 12 ? (index < 10 ? '/family/chat' : '/family/refine') : '/api/settings',
  skill: index < 10 ? `mochannel.${index < 2 ? 'screen' : 'verify'}@1.0.0` : null,
  elapsed_ms: 800 + index * 3170,
}));

/** 用了一阵之后的真实体量：任务历史 20 条、操作记录 40 条。 */
const BUSY_TASKS = Array.from({ length: 20 }, (_, index) => {
  const status = ['done', 'failed', 'done', 'stopped', 'gating', 'done'][index % 6];
  return task({
    id: `t-b${index}`,
    title: index % 3 === 0 ? null : `第 ${index + 1} 篇：${'很长的标题'.repeat(index % 4 + 1)}`,
    source_url: `https://mp.weixin.qq.com/s/${'AbCdEfGh'.repeat(1 + (index % 3))}`,
    status,
    verdict: status === 'done' ? (index % 2 ? 'useful' : 'leisure') : null,
    user_decision: status === 'done' ? 'approved' : 'pending',
    detail: status === 'failed' ? '任务失败：墨坊在限定时间内没有返回（与来源网站无关）。' : null,
    created_at: minutesAgo(10 + index * 37),
  });
});
// 每条流水记在它自己所属的任务名下（recordOp(text, taskId)）：20 个任务轮着来——
// 当前任务（t-b4）的轨迹排在时间线最前（标「当前」），其余 19 个跟在后面
const busyOwner = index => `t-b${index % BUSY_TASKS.length}`;
const BUSY_CALLS = MANY_CALLS.map((row, index) => ({ ...row, task_id: busyOwner(index) }));
const BUSY_OPS = Array.from({ length: 40 }, (_, index) => {
  // 类别只用管线里真实会写入的几种（task/gate/verify/agent/deliver/mokb/system）
  const kinds = ['task', 'gate', 'verify', 'agent', 'deliver', 'mokb', 'system'];
  return { time: minutesAgo(2 + index * 9), kind: kinds[index % kinds.length], text: OPS[index % OPS.length].text, task_id: busyOwner(index) };
});

/** 各场景：键名即场景名。gating 是默认场景（停在决策门、知识点较多）。 */
const SCENARIOS = {
  gating: () => ({ ...base(), tasks: HISTORY, active: GATING, points: POINTS, references: [], deliverables: [], calls: CALLS, ops: OPS }),
  zeropoints: () => ({ ...base(), tasks: [ZERO_POINTS, ...HISTORY.slice(1)], active: ZERO_POINTS, points: [], references: [], deliverables: [], calls: [call(11, { task_id: 't-0', response: JSON.stringify({ verdict: 'leisure', reason: '通篇是探店打卡与情绪表达，没有可沉淀的知识点。', points: [], official: [] }) })], ops: OPS.slice(0, 3).map(op => ({ ...op, task_id: 't-0', text: op.text.replace('有用（glm-4.6），8 条知识点', '消遣（glm-4.6），0 条知识点') })) }),
  failed: () => ({ ...base(), tasks: [FAILED, ...HISTORY.slice(1)], active: FAILED, points: [], references: [], deliverables: [], calls: [call(9, { task_id: 't-21', ok: false, error: '墨坊没有回应（registry 中没有 mofang 的活跃端点（对方可能未运行））', response: null, elapsed_ms: 1 })], ops: [
    { time: minutesAgo(9), kind: 'task', text: '接入来源：webpage/gzh https://mp.weixin.qq.com/s/63I6tfYVl74ffOLVDrptkA', task_id: 't-21' },
    { time: minutesAgo(8), kind: 'task', text: '文本化完成：提取到 12 段文字，共 1860 字', task_id: 't-21' },
    { time: minutesAgo(7), kind: 'task', text: '任务失败：墨坊未运行——甄别需要墨坊。', task_id: 't-21' },
  ] }),
  manycalls: () => ({ ...base(), tasks: HISTORY, active: GATING, points: POINTS.slice(0, 2), references: [], deliverables: [], calls: MANY_CALLS, ops: OPS }),
  busy: () => ({ ...base(), tasks: BUSY_TASKS, active: BUSY_TASKS[4], points: POINTS, references: [], deliverables: [], calls: BUSY_CALLS, ops: BUSY_OPS }),
  empty: () => ({ ...base(), tasks: [], active: null, points: [], references: [], deliverables: [], calls: [], ops: [] }),
  running: () => ({ ...base(), tasks: [task({ id: 't-20', status: 'analyzing', detail: '文本化完成：提取到 12 段文字，共 1860 字' }), ...HISTORY.slice(1)], active: task({ id: 't-20', status: 'analyzing', detail: '文本化完成：提取到 12 段文字，共 1860 字' }), points: [], references: [], deliverables: [], calls: CALLS.slice(0, 1), ops: OPS }),
  /** 同一条任务先在运行、随后失败 / 被停止（配合 pushPartial 使用）：步骤条应标在停下的那一步。 */
  failedafterrun: () => ({ ...base(), tasks: [task({ id: 't-20', status: 'failed', detail: MOFANG_OFFLINE }), ...HISTORY.slice(1)], active: task({ id: 't-20', status: 'failed', detail: MOFANG_OFFLINE }), points: [], references: [], deliverables: [], calls: [], ops: [] }),
  stoppedafterrun: () => ({ ...base(), tasks: [task({ id: 't-20', status: 'stopped', detail: '任务已停止' }), ...HISTORY.slice(1)], active: task({ id: 't-20', status: 'stopped', detail: '任务已停止' }), points: [], references: [], deliverables: [], calls: [], ops: [] }),
  done: () => ({
    ...base(),
    tasks: [task({ id: 't-9', title: 'MCP 与 Function Calling 的区别', verdict: 'useful', user_decision: 'approved', status: 'done', model: MODEL, elapsed_ms: 48210, detail: '产物已生成，墨库已自动入库', created_at: minutesAgo(2) }), ...HISTORY.slice(1)],
    active: task({ id: 't-9', title: 'MCP 与 Function Calling 的区别', verdict: 'useful', user_decision: 'approved', status: 'done', model: MODEL, elapsed_ms: 48210, detail: '产物已生成，墨库已自动入库', created_at: minutesAgo(2) }),
    points: POINTS.map((p, i) => ({ ...p, task_id: 't-9', id: `t-9#p${i}`, verify_state: i < 3 ? 'verified' : i === 5 ? 'conflict' : 'unverified' })),
    references: [
      { id: 't-9#ref0', target: 'https://modelcontextprotocol.io/specification', kind: 'references', anchor: '段落#2', verify_state: 'verified', note: null },
      { id: 't-9#ref1', target: 'https://www.anthropic.com/engineering/building-effective-agents', kind: 'references', anchor: '段落#4', verify_state: 'verified', note: null },
      { id: 't-9#ref2', target: 'https://example.com/not-found-source', kind: 'references', anchor: '段落#6', verify_state: 'unverified', note: null },
      { id: 't-9#ref3', target: 'https://example.org/conflicting-claim', kind: 'references', anchor: '段落#8', verify_state: 'conflict', note: '与段落#3 的说法矛盾' },
    ],
    deliverables: [
      { kind: 'markdown', path: `${OUT_DIR}\\mcp-vs-function-calling-t-9.md` },
      { kind: 'html', path: `${OUT_DIR}\\mcp-vs-function-calling-t-9.html` },
      { kind: 'references', path: `${OUT_DIR}\\mcp-vs-function-calling-t-9.references.json` },
    ],
    calls: CALLS,
    ops: OPS,
  }),
  /** 工具没有随程序带上（安装包不完整）：显示「未就绪」和说明，不提供下载或安装的按钮。 */
  toolmissing: () => ({ ...base(), tools: TOOLS_MISSING, toolsNote: '安装包里没有带上：视频字幕与下载（yt-dlp）、音频抽取（ffmpeg）、语音转文字（faster-whisper）、图片文字识别（PaddleOCR）。请重新安装墨渠；如果还是不行，可以把环境变量 MOCHANNEL_YTDLP、MOCHANNEL_FFMPEG、MOCHANNEL_ASR_COMMAND、MOCHANNEL_OCR 指向自己已经装好的工具。', tasks: HISTORY, active: GATING, points: POINTS, references: [], deliverables: [], calls: CALLS, ops: OPS }),
  /** 外部 agent 没回应导致甄别失败：失败卡上给出「重新调用它 / 换一个 agent 重试」。 */
  agentfailed: () => ({ ...base(), agents: AGENTS, agentRoutes: ROUTES_QODER, tasks: [AGENT_FAILED, ...HISTORY.slice(1)], active: AGENT_FAILED, points: [], references: [], deliverables: [], calls: [AGENT_CALL], ops: [
    { time: minutesAgo(9), kind: 'task', text: '接入来源：webpage/gzh https://mp.weixin.qq.com/s/63I6tfYVl74ffOLVDrptkA', task_id: 't-31' },
    { time: minutesAgo(8), kind: 'task', text: '文本化完成：提取到 12 段文字，共 1860 字', task_id: 't-31' },
    { time: minutesAgo(7), kind: 'task', text: '任务失败：Qoder 命令行在限定时间内没有回应。', task_id: 't-31' },
  ] }),
  /** 甄别交给外部 agent 并成功到达决策门：决策门上除了「重新甄别」，还能点名换一个 agent 重判；调用记录里对方显示 agent 的名字。 */
  agentgating: () => ({ ...base(), agents: AGENTS, agentRoutes: ROUTES_QODER, tasks: HISTORY, active: GATING, points: POINTS, references: [], deliverables: [], calls: [AGENT_CALL, ...CALLS], ops: OPS }),
};

module.exports = { SCENARIOS, POINTS };
