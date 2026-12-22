import { createApp } from 'vue';
import App from './App.vue';
// 家族共享视觉底座：色板/标题栏（family-theme）+ 现代化质感套件（family-modern）。
// fx-scope/.fx-card/.pane 质感规则全部在 family-modern.css——App.vue workbench 已挂 fx-scope，
// 不引入这份 CSS 等于空挂（2026-12-07 全家族一致性巡检修复）。
import '../../../../docs/family/design/family-theme.css';
import '../../../../docs/family/design/family-modern.css';

createApp(App).mount('#app');
