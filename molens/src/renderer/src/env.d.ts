// .vue 单文件组件的类型声明（renderer 的深度类型检查由 vue-tsc 负责，v0.1 用 vite esbuild 转译）。

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const component: DefineComponent<Record<string, never>, Record<string, never>, any>;
  export default component;
}

// Vite 静态资源原始文本导入（免责声明/文档随安装包内置，不依赖开发机路径）
declare module '*?raw' {
  const content: string;
  export default content;
}
