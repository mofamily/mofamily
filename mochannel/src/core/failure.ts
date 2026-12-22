// 墨渠失败翻译（家族 failure.ts 模式的子集）：把网络/上游的英文原文翻成
// 「结构化错误码 + 一句中文结论 + 下一步做什么」，原文进详情。绝不静默掩盖。
// code 用于底部执行日志面板的结构化展示（2026-12-08 设计稿 §7.5.3）。

const RULES: Array<{ code: string, test: RegExp, summary: string, advice: string }> = [
  {
    // 外部 agent（《外部Agent接入方案》）：等到时限也没回。任务失败时不自动重试、不自动换人——由用户决定。
    code: 'E-AGENT-TIMEOUT',
    test: /外部 agent「(.+?)」没有回应[^\n]*在限定时间内没有返回/,
    summary: '{agent}在限定时间内没有返回——它太慢或卡住了（与来源网站无关）。',
    advice: '可以重新调用{agent}，或换一个 agent 重试；本次调用的耗时可在「任务轨迹」里查看。',
  },
  {
    code: 'E-AGENT-ERROR',
    test: /外部 agent「(.+?)」没有回应/,
    summary: '{agent}没有完成这次处理。',
    advice: '可以重新调用{agent}，或换一个 agent 重试；原始原因见执行日志与任务轨迹。',
  },
  {
    code: 'E-AGENT-SOURCE',
    test: /外部 agent「(.+?)」没有完成取正文/,
    summary: '{agent}没有完成取正文，常规方法也没有取到。',
    advice: '到设置里把「取正文」改回墨坊（内置），再重新接入这个来源；也可以换一个能做这一步的 agent。',
  },
  {
    // 墨坊没运行时内核的原文是「registry 中没有 mofang 的活跃端点（对方可能未运行）」。
    code: 'E-MOFANG-OFFLINE',
    test: /没有 mofang 的活跃端点|mofang 的令牌文件不可读/,
    summary: '墨坊未运行——甄别需要墨坊。',
    advice: '请先启动墨坊并确认已启用可用模型，再点「重新甄别」（不用重新接入来源）。',
  },
  {
    code: 'E-MOFANG-TIMEOUT',
    test: /墨坊没有回应[^\n]*(aborted due to timeout|TimeoutError)/i,
    summary: '墨坊在限定时间内没有返回——模型太慢或卡住了（与来源网站无关）。',
    advice: '稍后点「重新甄别」；反复出现时到墨坊里看看当前启用的模型是否可用。本次调用的耗时可在「任务轨迹」里查看。',
  },
  {
    code: 'E-MOFANG-ERROR',
    test: /墨坊没有回应/,
    summary: '墨坊没有完成这次处理。',
    advice: '到墨坊里确认已启用可用模型，再点「重新甄别」；原始原因见执行日志与任务轨迹。',
  },
  {
    // 用户点名指定的外部 agent 用不了（已删除、停用、做不了这一步）：如实说明，不换人。
    code: 'E-AGENT-UNAVAILABLE',
    test: /指定的外部 agent「(.+?)」.+，不能让它做/,
    summary: '{agent}现在用不了，这次没有处理。',
    advice: '到设置里确认这个 agent 还在、已启用，并且能做这一步；或者换一个 agent 重试。',
  },
  {
    code: 'E-SOURCE-CLIENT-ONLY',
    test: /微信没有把这篇文章的正文返回给墨渠/,
    summary: '微信只返回了页面外壳，没有返回文章正文——这类内容需要在微信里打开，墨渠拿不到。',
    advice: '在浏览器或微信里打开原链接，把正文复制保存为 .txt/.md 文件，再用「选择本地文件」导入。',
  },
  {
    code: 'E-SOURCE-IMAGE-ONLY',
    test: /这篇文章的正文是图片/,
    summary: '这篇文章的正文是图片，墨渠读不到图片里的文字。',
    advice: '把图片里的文字整理成 .txt/.md 文件，再用「选择本地文件」导入。',
  },
  {
    code: 'E-SOURCE-CLIENT-ONLY',
    test: /视频号内容只能在微信内播放/,
    summary: '这是视频号链接——内容只能在微信客户端内播放，墨渠无法直接获取。',
    advice: '在电脑微信里打开该视频，录屏后用「选择本地文件」导入录屏文件；或把想沉淀的文字复制保存为 .txt/.md 再导入。',
  },
  {
    code: 'E-SOURCE-EMPTY',
    test: /页面只取到 \d+ 字的界面文字/,
    summary: '墨渠和来源获取 agent 都只取到了页面上的少量界面文字，没有取到正文。',
    advice: '这类页面可能需要在客户端内打开，或正文由脚本加载——可把正文复制保存为 .txt/.md 文件，再用「选择本地文件」导入。',
  },
  {
    code: 'E-NETWORK',
    test: /fetch failed/i,
    summary: '网络请求失败——目标站点不可达，或本机需要代理才能访问外网。',
    advice: '检查网络；若站点需要代理，墨渠走系统代理（设置里开了系统代理就会生效）。',
  },
  {
    code: 'E-UPSTREAM-TIMEOUT',
    test: /timeout|timed out|aborted/i,
    summary: '请求超时或被中止——对方响应太慢，或任务被手动停止。',
    advice: '稍后重试；若反复超时，检查该站点是否可正常在浏览器打开。',
  },
  {
    code: 'E-SOURCE-AUTH',
    test: /HTTP 40[134]/,
    summary: '目标站点拒绝访问（401/403/404）——页面可能需要登录、已删除或反爬。',
    advice: '先用「打开原链接」确认页面在浏览器里能正常打开。',
  },
  {
    code: 'E-UPSTREAM-SERVER',
    test: /HTTP 5\d\d/,
    summary: '目标站点服务器故障（5xx）——不是墨渠的问题。',
    advice: '稍后重试。',
  },
  {
    code: 'E-SOURCE-UNSUPPORTED',
    test: /不支持的内容类型|纯脚本渲染/,
    summary: '页面结构墨渠暂时提取不了正文。',
    advice: '这类页面由脚本加载或需要在应用内打开——可先「打开原链接」查看，再把正文复制保存为 .txt/.md 文件，用「选择本地文件」导入。',
  },
  {
    code: 'E-LOCAL-DISK',
    test: /EPERM|EACCES|ENOSPC|磁盘|只读/,
    summary: '本地磁盘写入失败——目录不可写或空间不足。',
    advice: '检查工作目录与产物出口目录的权限和磁盘空间。',
  },
];

export function describeFailure(error: string): { code: string, summary: string, advice: string } {
  for (const rule of RULES) {
    const match = rule.test.exec(error);
    if (!match) continue;
    // 外部 agent 的三条规则里，{agent} 换成实际是哪一个（结论里写明是谁没完成）。
    const fill = (text: string): string => match[1] ? text.replace(/\{agent\}/g, `「${match[1]}」`) : text.replace(/\{agent\}/g, '外部 agent');
    return { code: rule.code, summary: fill(rule.summary), advice: fill(rule.advice) };
  }
  return { code: 'E-UNKNOWN', summary: error || '未知错误', advice: '请把上面的原始信息反馈给开发者。' };
}
