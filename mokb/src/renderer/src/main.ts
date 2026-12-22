import { createApp } from 'vue';
// 家族共享视觉底座（CSS 变量/标题栏/品牌/滚动条/表格）——墨库色板已提炼回共享真源，
// 这里引入后 App.vue 不再维护私有 :root 变量块（2026-12-05 审查收口）。
import '../../../../docs/family/design/family-theme.css';
// 现代化质感套件（扫光/光影/圆角/列宽拖拽把手）——家族统一视觉语言（2026-12-06）。
import '../../../../docs/family/design/family-modern.css';
import App from './App.vue';

createApp(App).mount('#app');
