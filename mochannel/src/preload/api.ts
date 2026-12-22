// preload 固定动作集（纯工厂，可脱离 Electron 自检）。不暴露 invoke/任意通道/任何口令。

export interface PreloadIpc {
  invoke(channel: string, payload?: unknown): Promise<unknown>;
  on(channel: string, listener: (event: unknown, payload: unknown) => void): void;
}

export type Decision = 'approved' | 'rejected' | 'modified';
export type DeliveryTarget = 'mokb' | 'archive';

export function createMoChannelApi(ipc: PreloadIpc) {
  const api = {
    detect: (input: string) => {
      if (typeof input !== 'string') throw new Error('input 必须是字符串');
      return ipc.invoke('mochannel:detect', input);
    },
    run: (input: string | string[]) => {
      const sources = Array.isArray(input) ? input : [input];
      if (!sources.length || sources.some(item => typeof item !== 'string' || !item.trim())) throw new Error('来源必填');
      return ipc.invoke('mochannel:run', Array.isArray(input) ? input : input);
    },
    runBatch: (inputs: string[]) => {
      if (!Array.isArray(inputs) || !inputs.length || inputs.some(item => typeof item !== 'string' || !item.trim())) throw new Error('批量来源必填');
      return ipc.invoke('mochannel:run', inputs);
    },
    stop: (taskId: string) => {
      if (typeof taskId !== 'string' || !taskId) throw new Error('taskId 必填');
      return ipc.invoke('mochannel:stop', taskId);
    },
    decide: (payload: { taskId: string; decision: Decision; target: DeliveryTarget; points?: Array<{ content: string; anchor: string }> }) => {
      if (!payload || typeof payload.taskId !== 'string' || !payload.taskId) throw new Error('taskId 必填');
      if (!['approved', 'rejected', 'modified'].includes(payload.decision)) throw new Error('decision 非法');
      if (payload.target !== 'mokb' && payload.target !== 'archive') throw new Error('target 必须是 mokb 或 archive');
      return ipc.invoke('mochannel:decide', payload);
    },
    /** 重新甄别：把任务已取到的正文再交给 agent 判一次（失败的任务也能重跑，不用重新接入来源）。
     *  agentId：这一次点名让谁来重判（失败卡上的「重新调用它 / 换一个 agent 重试」）；只对这一次生效。 */
    reanalyze: (taskId: string, agentId?: string) => {
      if (typeof taskId !== 'string' || !taskId) throw new Error('taskId 必填');
      if (agentId !== undefined && (typeof agentId !== 'string' || !agentId)) throw new Error('agentId 非法');
      return ipc.invoke('mochannel:reanalyze', agentId === undefined ? taskId : { taskId, agentId });
    },
    /** 某个任务的详情（知识点/引用边/产物）；任务不存在时为 null。 */
    taskDetail: (taskId: string) => {
      if (typeof taskId !== 'string' || !taskId) throw new Error('taskId 必填');
      return ipc.invoke('mochannel:task-detail', taskId);
    },
    snapshot: () => ipc.invoke('mochannel:snapshot'),
    onState: (listener: (snapshot: unknown) => void) => {
      ipc.on('mochannel:state', (_event, snapshot) => listener(snapshot));
    },
    onStatus: (listener: (info: { taskId: string; status: string; detail?: string }) => void) => {
      ipc.on('mochannel:status', (_event, info) => listener(info as { taskId: string; status: string; detail?: string }));
    },
    /** 步骤日志实时流（2026-12-08 定案：底部执行日志面板）——主进程 pipeline.onLog 逐条推送。 */
    onTaskLog: (listener: (info: { taskId: string; entry: unknown }) => void) => {
      ipc.on('mochannel:tasklog', (_event, info) => listener(info as { taskId: string; entry: unknown }));
    },
    setTheme: (choice: 'system' | 'light' | 'dark') => ipc.invoke('mochannel:set-theme', choice),
    onNativeThemeChanged: (listener: (dark: boolean) => void) => {
      ipc.on('mochannel:native-theme', (_event, dark) => listener(dark as boolean));
    },
    openExternal: (url: string) => {
      if (typeof url !== 'string') throw new Error('url 必填');
      return ipc.invoke('mochannel:open-external', url);
    },
    /** 打开系统文件对话框选择本地文件（视频/音频/文档），返回绝对路径列表；取消时为空数组。 */
    pickFile: () => ipc.invoke('mochannel:pick-file'),
    /** 应用设置（关闭行为 / 产物出口目录 / 墨坊工作目录），存 dataRoot\settings.json。 */
    appSettingsGet: () => ipc.invoke('mochannel:app-settings-get'),
    appSettingsSet: (patch: unknown) => {
      if (!patch || typeof patch !== 'object') throw new Error('patch 必须是对象');
      return ipc.invoke('mochannel:app-settings-set', patch);
    },
    /** 系统目录对话框选目录（产物出口 / 墨坊工作目录配置用）；取消返回 null。 */
    pickDir: () => ipc.invoke('mochannel:pick-dir'),
    /** 技能完整定义（含各步骤的系统提示词正文）——设置弹窗「技能与提示词」用。 */
    skillPrompts: () => ipc.invoke('mochannel:skill-prompts'),
    // ── 设置弹窗「墨坊对接」（按 2026-12-08 设计稿 §6）──
    /** 现在就探一次墨坊：{ online, version, detail }。 */
    mofangTest: () => ipc.invoke('mochannel:mofang-test'),
    /** 会话绑定清单：[{ source, title, sessionId, sessionTitle, workdir, updatedAt }]。 */
    mofangBindings: () => ipc.invoke('mochannel:mofang-bindings'),
    /** 解除一条会话绑定。 */
    mofangUnbind: (source: string) => {
      if (typeof source !== 'string' || !source) throw new Error('source 必填');
      return ipc.invoke('mochannel:mofang-unbind', source);
    },
    /** 某个工作目录下墨坊侧现有的会话。 */
    mofangSessions: (workdir: string) => {
      if (typeof workdir !== 'string' || !workdir) throw new Error('workdir 必填');
      return ipc.invoke('mochannel:mofang-sessions', { workdir });
    },
    /** 换绑到已有会话（给 sessionId）或新建会话再绑（不给）。 */
    mofangRebind: (payload: { source: string; sessionId?: string }) => {
      if (!payload || typeof payload.source !== 'string' || !payload.source) throw new Error('source 必填');
      return ipc.invoke('mochannel:mofang-rebind', payload);
    },
    /** 墨坊工作目录占用：{ sources, files, bytes }；目录没配置或读不了时为 null。 */
    workspaceStats: () => ipc.invoke('mochannel:workspace-stats'),
    // ── 外部 agent（《外部Agent接入方案》）：墨坊是内置默认，外部 agent 可选 ──
    /** 外部 agent 清单、三步默认各由谁来做（routes），以及可以一键添加的预设（presets）。 */
    agentList: () => ipc.invoke('mochannel:agent-list'),
    /** 新增或修改一份档案；不合法时主进程返回一句能照着改的说明。 */
    agentSave: (profile: unknown) => {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('档案必须是对象');
      return ipc.invoke('mochannel:agent-save', profile);
    },
    agentDelete: (id: string) => {
      if (typeof id !== 'string' || !id) throw new Error('agent id 必填');
      return ipc.invoke('mochannel:agent-delete', id);
    },
    /** 「测试」：真的调用一次，返回 { result: { at, ok, message, elapsedMs }, agents, routes }。 */
    agentTest: (profile: unknown) => {
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('档案必须是对象');
      return ipc.invoke('mochannel:agent-test', profile);
    },
    /** 修改默认安排：{ analyze?, verify?, source? }，每项是 'mofang' 或某个外部 agent 的标识。 */
    agentRoutes: (patch: Record<string, string>) => {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('patch 必须是对象');
      const allowed = ['analyze', 'verify', 'source'];
      if (!Object.keys(patch).length || Object.keys(patch).some(key => !allowed.includes(key))) throw new Error('只能修改 analyze / verify / source 三项');
      return ipc.invoke('mochannel:agent-routes', patch);
    },
  };
  return api;
}

export type MoChannelApi = ReturnType<typeof createMoChannelApi>;
