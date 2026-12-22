// 三态主题（家族标配，墨桥同款）：choice 存 localStorage；启动向主进程广播（T-04——
// 否则重启后 WCO 底色与界面主题不一致）。
import { ref, computed } from 'vue'
import type { GlobalThemeOverrides } from 'naive-ui'
import { familyThemeOverrides } from '../../../../../docs/family/design/family-theme.ts'

export type ThemeChoice = 'system' | 'light' | 'dark'

const STORAGE_KEY = 'mohub-theme'
const choice = ref<ThemeChoice>('system')
const systemDark = ref(false)
let started = false

function resolveDark(): boolean {
  if (choice.value === 'dark') return true
  if (choice.value === 'light') return false
  return systemDark.value
}
const isDark = computed(resolveDark)
const themeLabel = computed(() => ({ system: '跟随系统', light: '浅色', dark: '深色' })[choice.value])
export const themeOverrides = computed<GlobalThemeOverrides>(() => familyThemeOverrides(isDark.value) as GlobalThemeOverrides)

function apply(): void {
  document.documentElement.classList.toggle('dark', resolveDark())
}

export function useTheme() {
  if (!started) {
    started = true
    try {
      const saved = localStorage.getItem(STORAGE_KEY)
      if (saved === 'system' || saved === 'light' || saved === 'dark') choice.value = saved
    } catch { /* 隐私模式 */ }
    try {
      systemDark.value = window.matchMedia('(prefers-color-scheme: dark)').matches
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', e => { systemDark.value = e.matches; apply() })
    } catch { /* 非标准环境 */ }
    window.mohub?.onNativeThemeChanged?.((dark: boolean) => { systemDark.value = dark; apply() })
    apply()
    // 启动同步给主进程：nativeTheme 不动的话 WCO 按系统主题画（T-04 实锤色带）
    window.mohub?.setThemeSource?.(choice.value)
  }
  function set(value: ThemeChoice): void {
    choice.value = value
    try { localStorage.setItem(STORAGE_KEY, value) } catch { /* 隐私模式 */ }
    apply()
    window.mohub?.setThemeSource?.(value)
  }
  return { choice, isDark, themeLabel, themeOverrides, set }
}
