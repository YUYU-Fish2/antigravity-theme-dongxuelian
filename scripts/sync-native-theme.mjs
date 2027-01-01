import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  checkNativeTheme, isMain, label, packageRoot, planLegacyOrphans, pluginName, writePackageFiles,
} from './check-native-theme.mjs';

export function syncNativeTheme({ root = packageRoot, home = homedir() } = {}) {
  const { files } = checkNativeTheme(root);
  const destination = join(resolve(home), '.gemini', 'config', 'plugins', pluginName);
  const plannedOrphans = planLegacyOrphans(destination);
  const { removedOrphans } = writePackageFiles(destination, files, { orphans: plannedOrphans });
  if (removedOrphans.length) {
    console.log('已安全清理历史残留文件：' + removedOrphans.join(', '));
  }
  return destination;
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { 'root': { type: 'string' } } });
    const destination = syncNativeTheme({ root: values.root });
    console.log('冬雪莲原生主题已同步到 ' + destination);
    console.log('Antigravity 的 Apply 仅保存当前卡片对应的模式。请在 Plugins → Installed → 冬雪莲 · 雪国列车 → Themes 中分别对浅色和深色卡片各点一次 Apply。');
    console.log('也可在 Settings → Appearance → Preset 中选择「' + label + '」，并将外观模式设为跟随系统。');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
