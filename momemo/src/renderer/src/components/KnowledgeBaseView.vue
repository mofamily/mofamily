<script setup lang="ts">
// 墨库 iframe 认证：token 只留在宿主内存，子页面同源 postMessage 请求后单独发送。
import { ref, shallowRef, onMounted, onBeforeUnmount } from 'vue';
import { NButton } from 'naive-ui';
import { momemoApi } from '../api.ts';

const url = ref('');
const token: { value: string } = { value: '' };
const frame = shallowRef<HTMLIFrameElement | null>(null);
const loading = ref(true);
const error = ref('');

function authenticate(event: MessageEvent): void {
  const source = frame.value?.contentWindow;
  if (!source || event.source !== source || event.origin !== new URL(url.value).origin) return;
  const data = event.data as { type?: unknown } | null;
  if (data?.type !== 'mokb:ready' || !token.value) return;
  source.postMessage({ type: 'mokb:auth', token: token.value }, event.origin);
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  token.value = '';
  try {
    const result = await momemoApi.kbEmbed();
    if (result.ok && result.url && result.token) {
      url.value = result.url;
      token.value = result.token;
    } else {
      error.value = result.error ?? '墨库认证信息不完整';
    }
  } catch (e) {
    error.value = (e as Error).message;
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  window.addEventListener('message', authenticate);
  return load();
});

onBeforeUnmount(() => {
  window.removeEventListener('message', authenticate);
  token.value = '';
});
</script>

<template>
  <div class="kb-view">
    <div v-if="loading" class="kb-loading">正在启动墨库服务（Node 子进程 · 端口 31320）…</div>
    <div v-else-if="error" class="kb-error">
      <p class="error">{{ error }}</p>
      <NButton size="small" @click="load">重试</NButton>
    </div>
    <iframe v-else ref="frame" class="kb-frame" :src="url" title="墨库知识库" />
  </div>
</template>

<style>
.kb-view { height: 100%; display: flex; flex-direction: column; }
.kb-view .kb-loading { color: var(--muted); padding: 40px; text-align: center; }
.kb-view .kb-error { padding: 24px; text-align: center; }
.kb-view .kb-frame { flex: 1; width: 100%; border: 1px solid var(--line); border-radius: 14px; background: var(--panel); }
</style>
