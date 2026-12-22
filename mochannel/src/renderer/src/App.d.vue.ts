// ./App.vue 的类型声明：NodeNext 解析模式下，相对导入 .vue 不走 env.d.ts 的
// `declare module '*.vue'` 通配（tsc --traceResolution 实证：剥离 .vue 后找的就是
// 本文件）。每新增一个被相对导入的 .vue 就照此加一份 *.d.vue.ts；
// 根治方案是引入 vue-tsc（依赖安装红线，由用户执行）。
import type { DefineComponent } from 'vue';
export default {} as DefineComponent<Record<string, never>, Record<string, never>, unknown>;
