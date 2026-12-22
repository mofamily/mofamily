// ./SettingsModal.vue 的类型声明（与 App.d.vue.ts 同理：NodeNext 解析模式下相对导入 .vue 需要逐个声明）。
import type { DefineComponent } from 'vue';

export interface SettingsModalProps {
  show: boolean;
  familyPeers: Array<{ name: string; online: boolean; version?: string | null; detail: string }>;
  tasks: Array<Record<string, unknown>>;
  defaultWorkdir: string;
  modelSnapshot: { model: string; provider: string; capturedAt: string } | null;
  configChanges: Array<{ time: string; field: string; old_value: string | null; new_value: string | null; origin: string }>;
  mokbRegistered: boolean | null;
  mokbStatusMessage: string;
}

export default {} as DefineComponent<SettingsModalProps, Record<string, never>, unknown>;
