// 账本导出/导入目标路径策略（P2-11，纯逻辑）。
//
// renderer 传入的 file 若直接拿来读写文件，等于把主进程的文件读写能力暴露给任何页面脚本（绕过系统对话框）。
// 因此生产环境一律忽略 file 参数、只允许走 dialog；仅自检脚本在显式设置 MOLENS_TEST_ALLOW_FILE_PATH=1 时可用。

export function explicitTransferFile(input: unknown, allowFilePath: boolean): string {
  if (!allowFilePath) return '';
  const file = input && typeof input === 'object' ? (input as { file?: unknown }).file : undefined;
  return typeof file === 'string' && file ? file : '';
}
