// 渲染进程入口：引入家族共享视觉底座与全局样式，挂载根组件 App。
import { createApp } from 'vue';
// 家族共享视觉底座：色板/标题栏（family-theme）+ 现代化质感套件（family-modern）。
// fx-* opt-in：墨镜三列工作台重构（2026-12-07）后已在 App.vue workbench 挂 fx-scope。
import '../../../../docs/family/design/family-theme.css';
import '../../../../docs/family/design/family-modern.css';
import App from './App.vue';

createApp(App).mount('#app');
