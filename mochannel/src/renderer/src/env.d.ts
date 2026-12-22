/// <reference types="vite/client" />

// .vue 单文件组件类型声明（renderer 深度类型检查由 vue-tsc 负责，v0.1 用 vite esbuild 转译——墨库同款）。

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const component: DefineComponent<Record<string, never>, Record<string, never>, any>;
  export default component;
}

declare global {
  interface Window {
    mochannel: import('../preload/index.ts').MoChannelApi;
  }
}

export {};
