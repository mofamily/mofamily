// .vue 单文件组件类型声明 + 渲染层全局桥类型。
// NodeNext 解析模式下相对导入 .vue 不走下面的通配（墨渠同款修法）：每个被相对导入的
// .vue 配一份 *.d.vue.ts；根治方案是引入 vue-tsc（依赖安装归用户）。

import type { DefineComponent } from 'vue';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const component: DefineComponent<Record<string, never>, Record<string, never>, any>;
export default component;

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const component: DefineComponent<Record<string, never>, Record<string, never>, any>;
  export default component;
}

declare global {
  interface Window {
    /** 主进程主题桥（T-04）：App 壳在 useTheme 里调用。 */
    mohub?: {
      setThemeSource?: (choice: 'system' | 'light' | 'dark') => void;
      onNativeThemeChanged?: (listener: (dark: boolean) => void) => void;
    };
  }
}
