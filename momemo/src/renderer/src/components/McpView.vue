<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { NButton, NEmpty, NTag } from 'naive-ui';
import { momemoApi, type McpDiscoveryView } from '../api.ts';

const result = ref<McpDiscoveryView>({ servers: [], diagnostics: [] });
const loading = ref(false);
const error = ref('');

async function refresh(): Promise<void> {
  loading.value = true;
  error.value = '';
  try { result.value = await momemoApi.mcpDiscovery(); }
  catch (e) { error.value = (e as Error).message; }
  finally { loading.value = false; }
}
onMounted(refresh);
</script>

<template>
  <section class="mcp-view">
    <div class="view-head">
      <div><h2>MCP 自动发现</h2><p class="hint">只读扫描项目与 Cursor、Claude、Codex 配置；不启动服务、不联网、不展示凭据。</p></div>
      <NButton size="small" :loading="loading" @click="refresh">重新扫描</NButton>
    </div>
    <p v-if="error" class="error">{{ error }}</p>
    <NEmpty v-if="!result.servers.length && !loading" description="未发现完整可展示的 MCP 配置" />
    <ul v-else class="server-list">
      <li v-for="server in result.servers" :key="`${server.source}:${server.name}`" class="server-row">
        <div class="line"><strong>{{ server.name }}</strong><NTag size="small">{{ server.transport }}</NTag><NTag size="small" type="info">{{ server.scope === 'project' ? '项目' : '用户' }}</NTag></div>
        <p v-if="server.command" class="mono">{{ server.command }} {{ server.args.join(' ') }}</p>
        <p v-if="server.url" class="mono">{{ server.url }}</p>
        <p class="path">{{ server.sourcePath }}</p>
        <p v-if="!server.complete" class="warning">连接信息不完整或已脱敏，请到原始配置中检查。</p>
      </li>
    </ul>
    <div v-if="result.diagnostics.length" class="diagnostics">
      <h3>扫描诊断（{{ result.diagnostics.length }}）</h3>
      <p v-for="(d, i) in result.diagnostics" :key="i">{{ d.message }} · {{ d.sourcePath }}</p>
    </div>
  </section>
</template>

<style>
.mcp-view .view-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
.mcp-view .hint { color: var(--muted); font-size: 12px; }
.mcp-view .server-list { list-style: none; padding: 0; margin: 12px 0; }
.mcp-view .server-row { padding: 13px 14px; margin-bottom: 10px; border: 1px solid var(--line); border-radius: 12px; background: var(--panel); }
.mcp-view .line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mcp-view .path, .mcp-view .mono { overflow-wrap: anywhere; white-space: normal; color: var(--muted); font-size: 12px; }
.mcp-view .warning { color: var(--warning); font-size: 12px; }
.mcp-view .diagnostics { border-top: 1px solid var(--line); margin-top: 16px; padding-top: 8px; }
.mcp-view .diagnostics p { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
</style>
