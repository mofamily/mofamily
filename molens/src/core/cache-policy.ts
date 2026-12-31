// 缓存口径（**按来源各自的规则**）：tokens_in 是否已经包含缓存读 / 缓存写。
//
// 背景：不同软件的 usage 字段语义不同，不能拿一套公式套所有来源——
//   · Anthropic 系（Claude Code 的 input_tokens + cache_read_input_tokens / cache_creation_input_tokens，
//     Qoder CN 的 message.usage 同构，ZCode 的 cache_read_input_tokens / cache_creation_input_tokens）：
//     输入 **不含**缓存读写，缓存是独立上报的两项；
//   · OpenAI / Gemini 系（WorkBuddy 的 prompt_tokens + prompt_tokens_details.cached_tokens、
//     Codex 的 input_tokens + cached_input_tokens、CodeArts 的 prompt_tokens + cached_tokens、
//     千问的 input_token_count + cached_content_token_count、WPS 灵犀 / 小浣熊的 prompt_tokens + cached_tokens）：
//     输入 **已含**缓存读（cached 只是输入里的一部分）；
//   · MiniMax / AutoClaw（2026-12-28 实测校正）：见下方 POLICIES 的说明——它们的 cacheRead 是**累计值**，
//     已由适配器换算成增量，且 input **不含**缓存命中 ⇒ 与 Anthropic 系同构。
//   · DSH 日聚合：totalIn 明确不含缓存（缓存走独立字段，见 dsh.ts 注释）。
//
// 计价：inclusive ⇒ 可计费输入 = tokens_in − 缓存读 − 缓存写（缓存另按缓存单价计）；
//       exclusive ⇒ 可计费输入 = tokens_in（缓存读写另按缓存单价计）。
// 展示：含缓存输入 = inclusive ⇒ max(tokens_in, 缓存)；exclusive ⇒ tokens_in + 缓存。
//       缓存命中率 = 缓存读+写 / 含缓存输入。

export interface CachePolicy {
  /** tokens_in 是否已包含缓存读 token。 */
  inputIncludesCacheRead: boolean;
  /** tokens_in 是否已包含缓存写 token。 */
  inputIncludesCacheWrite: boolean;
}

const INCLUSIVE: CachePolicy = { inputIncludesCacheRead: true, inputIncludesCacheWrite: true };
const EXCLUSIVE: CachePolicy = { inputIncludesCacheRead: false, inputIncludesCacheWrite: false };

/** 已核实的来源口径（**没取证的一律按「输入已含缓存」的通用 OpenAI 口径处理**，与历史行为一致）。
 *  ⚠️ 2026-12-28：autoclaw 原来在这里被标成 INCLUSIVE，与上面新增的 EXCLUSIVE **重名** ——
 *  JS 对象字面量里后写的键会覆盖先写的 ⇒ 实际生效的是 INCLUSIVE（错）。
 *  现在只保留一处（EXCLUSIVE），实测依据：total = input + output + cacheRead（62/62 条吻合）。 */
const POLICIES: Record<string, CachePolicy> = {
  claude: EXCLUSIVE,
  // qoder-cn（2026-12-29 实测，用 CC Switch 数据对账）：`input_tokens` **已含** cache_read_input_tokens
  // （实测 844/844 行 input >= cache_read；CC Switch 的 input_tokens 是「净输入」，两者相加恰好等于墨镜 tokens_in）。
  // 之前误标为 EXCLUSIVE ⇒ 「含缓存读总消耗」被重复计算（qoder-cn 放大 ~1.9 倍）。
  'qoder-cn': INCLUSIVE,
  // zcode（同上，2026-12-29 实测对账）：`inputTokens` 已含 cacheReadInputTokens
  // （2183/2209 行 input >= cache_read；CC Switch 的 input_tokens 是净输入）。
  zcode: INCLUSIVE,
  dsh: EXCLUSIVE,
  // MiniMax / AutoClaw（2026-12-28 实测校正，2026-12-30 再校正）：
  //   · 两者 `input` 都是本次调用的**新鲜输入**，不含缓存命中（实测 total = input + output + cacheRead）⇒ EXCLUSIVE；
  //   · cacheRead 语义**不同**（2026-12-30 实测）：
  //       - MiniMax：per-call（每行就是本次调用的真实缓存读），适配器原样入账；
  //       - AutoClaw：run 内累计值，适配器差分换算成增量（见 adapters/cumulative-cache.ts）。
  //   两者都按 EXCLUSIVE 处理（input 不含缓存）。
  minimax: EXCLUSIVE,
  autoclaw: EXCLUSIVE,
  workbuddy: INCLUSIVE,
  codex: INCLUSIVE,
  codearts: INCLUSIVE,
  // 千问 CLI（2026-12-30 复核 195/195 条有缓存行）：input_token_count 已含 cached_content_token_count ⇒ INCLUSIVE。
  qwen: INCLUSIVE,
  // 千问 PC 客户端（2026-12-30 实测 71 条 usage 项）：input_tokens 不含 cache_read_input_tokens
  // （63/70 条 cache_read > input，例如 input 1024 + cache_read 33792）⇒ 与 Anthropic 系同构 EXCLUSIVE。
  qianwen: EXCLUSIVE,
  lingxi: INCLUSIVE,
  xiaohuanxiong: INCLUSIVE,
  // TeleAgent（2026-12-28 实测 4546/4546 行）：total = input + output，input 已含 cache.read ⇒ OpenAI 系「输入含缓存」。
  teleagent: INCLUSIVE,
  // AtomCode（2026-12-28 实测）：.events usage.prompt 已含 cached（prompt = 非缓存输入 + cached；
  // 对照 .index turn_stats：tokens.input + tokens.cached_input == usage.prompt）⇒ OpenAI 系「输入含缓存」。
  atomcode: INCLUSIVE,
  // Pi（2026-12-28 实测 pi-coding-agent 源码）：totalTokens = input + output + cacheRead + cacheWrite
  // ⇒ input 是**本次新鲜输入**，不含缓存命中/写入 ⇒ 与 Anthropic 系同构（EXCLUSIVE）。
  pi: EXCLUSIVE,
  // 华为 DevEco Code（2026-12-30 实测 6/6 条）：tokens.total = input + output + reasoning + cache.read + cache.write
  // （如 16231 = 1+116+44+16070+0）⇒ input 不含缓存读/写，与 Anthropic 系同构 EXCLUSIVE。
  deveco: EXCLUSIVE,
  // Trae（2026-12-29 实测）：token_usage 的 prompt_tokens 已含 cache_read/cache_creation
  // （实测 total_tokens = prompt_tokens + completion_tokens，cache 字段单列）⇒ OpenAI 系「输入含缓存」。
  trae: INCLUSIVE,
};

/** 取某来源的缓存口径。 */
export function cachePolicyOf(source: string): CachePolicy {
  return POLICIES[source] ?? INCLUSIVE;
}

/** 可计费输入（按输入单价计的那部分）：inclusive 扣掉已含的缓存，exclusive 原样。 */
export function billableInputOf(source: string, tokensIn: number, cacheRead: number, cacheWrite: number): number {
  const policy = cachePolicyOf(source);
  const included = (policy.inputIncludesCacheRead ? cacheRead : 0) + (policy.inputIncludesCacheWrite ? cacheWrite : 0);
  return Math.max(0, tokensIn - included);
}

/** 含缓存输入总量（KPI「含缓存读总消耗」的输入侧 = 它 + tokensOut）。 */
export function inputWithCacheOf(source: string, tokensIn: number, cacheRead: number, cacheWrite: number): number {
  const policy = cachePolicyOf(source);
  if (!policy.inputIncludesCacheRead && !policy.inputIncludesCacheWrite) return tokensIn + cacheRead + cacheWrite;
  const included = (policy.inputIncludesCacheRead ? cacheRead : 0) + (policy.inputIncludesCacheWrite ? cacheWrite : 0);
  return Math.max(tokensIn, included);
}
