const fs = require('node:fs');
const path = require('node:path');

module.exports = function materializeFamilyDependencies(context) {
  const appDir = context.packager.projectDir;
  const scope = path.join(appDir, 'node_modules', '@mofamily');
  for (const [name, entry] of [['kernel', 'dist/index.js'], ['mokb', 'out/service/index.js']]) {
    const target = path.join(scope, name);
    if (!fs.existsSync(target) || !fs.lstatSync(target).isSymbolicLink()) continue;
    const source = path.resolve(__dirname, '..', name === 'kernel' ? 'mokernel' : name);
    if (!fs.existsSync(path.join(source, entry))) {
      throw new Error(`家族依赖 ${name} 尚未构建，请先在 ${name} 执行 npm run build`);
    }
    // electron-builder 无法把指向项目外的依赖链接纳入 asarUnpack，打包前需物化为真实目录。
    fs.unlinkSync(target);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(source, 'package.json'), path.join(target, 'package.json'));
    fs.cpSync(path.join(source, path.dirname(entry)), path.join(target, path.dirname(entry)), { recursive: true });
    console.log(`家族依赖 ${name} 已物化到 node_modules，避免目录链接导致打包越界`);
  }
};
