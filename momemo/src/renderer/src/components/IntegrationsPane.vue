<script setup lang="ts">
// 右栏 · 家族接入：墨库（检测在线状态）、家族 MCP 服务状态、MCP 诊断弹窗。
import { ref, onMounted } from 'vue';
import { NButton, NModal, NTag } from 'naive-ui';
import { momemoApi } from '../api.ts';
import KnowledgeBaseView from './KnowledgeBaseView.vue';
import McpView from './McpViews.vue';

const kbOpen = ref(false);
const mcpOpen = ref(false);
const familyMcp = ref<Array<{ id: string; name: string; online: boolean; port: number; command: string; args: string[]; capabilities: string[] }>>([]);
const mokbOnline = ref<boolean | null>(null);

async function checkMokbOnline(): Promise<void> {
  try {
    const entries = await listFamilyMcp();
    mokbOnline.value = entries.some(e => e.id === 'mokb' && e.online);
  } catch { mokbOnline.value = false; }
}
async function listFamilyMcp(): Promise<typeof familyMcp.value> {
  return (await momemoApi.mcpFamilyStatus()) as typeof familyMcp.value;
}
async function refreshFamilyMcp(): Promise<void> {
  try {
    familyMcp.value = await listFamilyMcp();
    await checkMokbOnline();
  } catch { /* 静默 */ }
}
onMounted(() => { void refreshFamilyMcp(); });
</script>

<template>
  <section class="pane integrate-pane" data-pane="integrate">
    <div class="pane-head">
      <h3>家族接入</h3>
    </div>
    <div class="pane-body">
      <div class="int-row">
        <div class="int-name">墨库 · 知识图谱</div>
        <p class="int-desc">文档分片、检索问答、变更时间线。{{ mokbOnline === true ? '墨库在线，可直接打开' : mokbOnline === false ? '墨库未运行——请先启动墨库' : '检测中…' }}</p>
        <NButton size="small" type="primary" block :disabled="mokbOnline !== true" @click="kbOpen = true">打开墨库</NButton>
      </div>
      <div class="int-row">
        <div class="int-name">家族 MCP 服务</div>
        <p class="int-desc">墨家族注册表中声明了 MCP 入口的在线产品——外部 agent 可直接接入调用。点击「扫描诊断」可查看本机 MCP 配置。</p>
        <div v-if="!familyMcp.length" class="dim" style="font-size:12px">暂无家族产品声明 MCP 入口</div>
        <div v-for="svc in familyMcp" :key="svc.id" class="fam-mcp-row">
          <span class="mo-dot" :class="svc.online ? 'ok' : 'off'" />
          <b>{{ svc.name }}</b>
          <NTag size="tiny" round :bordered="false" :type="svc.online ? 'success' : 'default'">{{ svc.online ? '在线' : '离线' }}</NTag>
          <span class="dim" style="font-size:11px;margin-left:auto">{{ svc.capabilities.join(' · ') || '—' }}</span>
        </div>
        <NButton size="small" block quaternary style="margin-top:8px" @click="mcpOpen = true">扫描 MCP 诊断</NButton>
      </div>
    </div>

    <NModal v-model:show="kbOpen" preset="card" title="墨库 MoKB · 知识库" class="kb-modal">
      <div class="kb-modal-body">
        <KnowledgeBaseView v-if="kbOpen" />
      </div>
    </NModal>
    <NModal v-model:show="mcpOpen" preset="card" title="MCP 接入诊断（只读）" class="mcp-modal">
      <div class="mcp-modal-body">
        <McpView v-if="mcpOpen" />
      </div>
    </NModal>
  </section>
</template>

<style>
.integrate-pane { display: flex; flex-direction: column; height: 100%; }
.integrate-pane .int-row { padding: 10px 0; border-bottom: 1px dashed var(--line); }
.integrate-pane .int-row:last-child { border-bottom: none; }
.integrate-pane .int-name { font-weight: 650; font-size: 13px; margin-bottom: 3px; }
.integrate-pane .int-desc { color: var(--muted); font-size: 12px; line-height: 1.6; margin: 0 0 8px; }
.integrate-pane .n-button--block { width: 100%; }
.fam-mcp-row { display: flex; align-items: center; gap: 6px; padding: 4px 0; font-size: 12px; }
.fam-mcp-row .mo-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
.fam-mcp-row .mo-dot.ok { background: #2E9E72; }
.fam-mcp-row .mo-dot.off { background: #9AA39D; }

/* 弹窗体量：墨库接近全屏，MCP 半屏 */
.kb-modal { width: min(94vw, 1400px); }
.kb-modal-body { height: 78vh; display: flex; }
.kb-modal-body .kb-view { flex: 1; }
.mcp-modal { width: min(92vw, 860px); }
.mcp-modal-body { max-height: 66vh; overflow: auto; }
</style>
