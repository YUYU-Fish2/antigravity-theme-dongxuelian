import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { getAppAsarStatus } from './asar.js';
import { getPortFilePath } from './cdp.js';
import {
  atomicWriteJson,
  ensureDesktopLaunchConfig,
  inspectDesktopLaunch,
  readStrictJsonObject,
  removeDesktopLaunchConfig,
} from './launch.js';
import { computePayloadFingerprint, ensurePrivateDir, restrictPrivateFile } from './watch.js';
import {
  cleanupExitedPidFile,
  getPayloadCacheFastPath,
  getPayloadCacheScriptPath,
  isProcessAlive,
  prepareRuntimePayload,
  readLiveWatcherPid,
  removeOnce,
  resolveRootPath,
  tryStopWatcherByPidFile,
  unlinkQuietly,
  writePayloadCache,
} from './runner.js';

export const PLUGIN_ID = 'antigravity-theme-dongxuelian';
export const PLUGIN_SIDECAR_NAME = 'theme';
export const PLUGIN_DISPLAY_NAME = '冬雪莲主题 (Dongxuelian Theme)';

const BUNDLED_SRC_FILES = Object.freeze([
  'assets.js',
  'cdp-client.js',
  'cdp.js',
  'i18n.js',
  'launch.js',
  'net.js',
  'runner.js',
  'snow.js',
  'theme.css',
  'watch.js',
]);

const BUNDLED_ASSET_FILES = Object.freeze([
  join('characters', 'web', 'avatar.webp'),
  join('scenes', 'web', 'reading.webp'),
  join('textures', 'web', 'paper.webp'),
  join('i18n', 'zh-CN.json'),
]);

function readJsonObject(filePath) {
  if (!existsSync(filePath)) return {};
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readHostConfig(filePath) {
  const result = readStrictJsonObject(filePath);
  if (result.error === 'missing') return {};
  if (!result.ok) throw new Error(`无法安全读取宿主配置：${filePath}（${result.error}）`);
  const { plugins } = result.value;
  if (plugins != null && (typeof plugins !== 'object' || Array.isArray(plugins))) {
    throw new Error(`宿主配置中的 plugins 格式无效：${filePath}`);
  }
  return result.value;
}

/**
 * 解析 Antigravity 插件部署与状态文件路径。
 * @param {object} [options]
 * @param {string} [options.home]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.pluginDir]
 * @param {string} [options.configFile]
 * @param {string} [options.dataDir]
 */
export function getPluginPaths({
  home = homedir(),
  env = process.env,
  pluginDir,
  configFile,
  dataDir,
} = {}) {
  const pluginsRoot = join(home, '.gemini', 'config', 'plugins');
  const resolvedPluginDir = pluginDir || join(pluginsRoot, PLUGIN_ID);
  const resolvedConfigFile = configFile || join(home, '.gemini', 'config', 'config.json');
  const resolvedDataDir =
    dataDir ||
    env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(home, '.gemini', 'antigravity', 'sidecar_data', PLUGIN_ID, PLUGIN_SIDECAR_NAME, 'data');
  const sidecarDir = join(resolvedPluginDir, 'sidecars', PLUGIN_SIDECAR_NAME);
  return {
    pluginsRoot,
    pluginDir: resolvedPluginDir,
    configFile: resolvedConfigFile,
    dataDir: resolvedDataDir,
    sidecarDir,
    manifestFile: join(resolvedPluginDir, 'plugin.json'),
    sidecarManifestFile: join(sidecarDir, 'sidecar.json'),
    sidecarEntryFile: join(sidecarDir, 'main.mjs'),
    panelHtmlFile: join(sidecarDir, 'panel.html'),
    settingsFile: join(resolvedDataDir, 'settings.json'),
    launchStateFile: join(resolvedDataDir, 'launch-state.json'),
    statusFile: join(resolvedDataDir, 'integration-state.json'),
    pidFile: join(resolvedDataDir, '.watch.pid'),
    sidecarPidFile: join(resolvedDataDir, '.sidecar.pid'),
    payloadCacheFile: join(resolvedDataDir, 'payload-cache.json'),
    compileCacheDir: join(resolvedDataDir, `${PLUGIN_ID}-compile-cache`),
    logFile: join(resolvedDataDir, 'sidecar.log'),
  };
}

/**
 * 生成插件 SVG 图标，沿用冬雪莲暖纸白与靛蓝墨调色。
 */
export function buildPluginLogoSvg() {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">',
    '  <rect x="4" y="4" width="56" height="56" rx="14" fill="#F7F3EB" stroke="#435882" stroke-width="3"/>',
    '  <path d="M32 14L35.8 25.2L47 29L35.8 32.8L32 44L28.2 32.8L17 29L28.2 25.2L32 14Z" fill="#536B9E"/>',
    '  <circle cx="46" cy="18" r="3.5" fill="#7D96C9"/>',
    '</svg>',
    '',
  ].join('\n');
}

/**
 * 生成 Antigravity 宿主读取的 `sidecar.json` 声明。
 */
export function buildSidecarManifest() {
  return {
    command: 'node',
    args: ['--max-semi-space-size=1', '--max-old-space-size=24', 'main.mjs', '--dxl-sidecar'],
    restart_policy: 'always',
    display_name: '冬雪莲主题',
    description: '由 Antigravity 宿主托管生命周期并零轮询注入暖纸白浅色主题与简体中文汉化',
    has_web_ui: true,
    ui_config: {
      display_name: '冬雪莲主题',
      views: [
        {
          path: '/',
          entrypoint: 'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
          title: '冬雪莲主题',
        },
      ],
    },
  };
}

/**
 * 生成右侧辅助栏 (`Aux Pane`) 中展示的冬雪莲主题轻量控制面板 HTML。
 */
export function buildPluginPanelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>冬雪莲主题控制面板</title>
  <script src="preload.js"></script>
  <style>
    :root { color-scheme: light dark; }
    body {
      margin: 0; padding: 0;
      background: var(--background, #F7F3EB);
      color: var(--foreground, #2C4268);
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    .panel { padding: 14px; }
    .card {
      background: var(--card, #FFFDF8);
      border: 1px solid var(--border, rgba(44, 66, 104, 0.15));
      border-radius: 12px;
      padding: 13px 14px;
      margin-bottom: 12px;
      box-shadow: 0 2px 10px rgba(44, 66, 104, 0.05);
    }
    h1 { font-size: 15px; margin: 0 0 6px; }
    .muted { color: var(--muted-foreground, #5C6578); font-size: 12px; margin: 0; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 2px 9px; border-radius: 999px;
      font-size: 11px; font-weight: 600;
      background: rgba(83, 107, 158, 0.12);
      color: var(--link, #435882);
      margin-bottom: 8px;
    }
    .badge::before {
      content: ""; width: 6px; height: 6px; border-radius: 50%;
      background: currentColor; opacity: 0.85;
    }
    .badge[data-state="active"] { background: rgba(54, 107, 81, 0.12); color: #366B51; }
    .badge[data-state="waiting"] { background: rgba(176, 125, 58, 0.14); color: #8C6126; }
    label.row {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 8px 4px; margin: 0 -4px; border-radius: 7px; cursor: pointer;
      transition: background-color 140ms ease;
    }
    label.row + label.row { border-top: 1px dashed rgba(44, 66, 104, 0.12); }
    label.row:hover { background: rgba(44, 66, 104, 0.045); }
    label.row input[type="checkbox"] {
      appearance: none; -webkit-appearance: none;
      position: relative; width: 32px; height: 18px; flex-shrink: 0;
      border-radius: 999px; margin: 0; cursor: pointer;
      background: rgba(44, 66, 104, 0.18);
      border: 1px solid rgba(44, 66, 104, 0.14);
      transition: background-color 160ms ease, border-color 160ms ease;
    }
    label.row input[type="checkbox"]::after {
      content: ""; position: absolute; top: 2px; left: 2px;
      width: 12px; height: 12px; border-radius: 50%;
      background: #FFFDF8; box-shadow: 0 1px 2px rgba(44, 66, 104, 0.25);
      transition: transform 160ms ease;
    }
    label.row input[type="checkbox"]:checked {
      background: var(--primary, #536B9E); border-color: var(--primary, #536B9E);
    }
    label.row input[type="checkbox"]:checked::after { transform: translateX(14px); }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
    button {
      border: 1px solid rgba(83, 107, 158, 0.32);
      background: var(--primary, #536B9E);
      color: var(--primary-foreground, #FFFDF8);
      border-radius: 8px; padding: 6px 12px; font-size: 12px; cursor: pointer;
      transition: background-color 140ms ease, transform 80ms ease, box-shadow 140ms ease;
    }
    button:hover { filter: brightness(0.94); }
    button.secondary {
      background: transparent; color: inherit;
      border-color: rgba(44, 66, 104, 0.20);
    }
    button.secondary:hover { filter: none; background: rgba(44, 66, 104, 0.06); }
    :is(button, input):focus-visible {
      outline: none;
      box-shadow: 0 0 0 3px rgba(83, 107, 158, 0.24);
    }
  </style>
</head>
<body>
  <main class="panel">
  <div class="card">
    <div id="badge" class="badge">正在连接...</div>
    <h1>冬雪莲涂鸦主题</h1>
    <p id="summary" class="muted">等待宿主状态...</p>
  </div>
  <div class="card">
    <label class="row"><span>显示侧栏 24px 头像</span><input id="opt-avatar" type="checkbox" /></label>
    <label class="row"><span>宽屏（>=1100px）对话左移微调</span><input id="opt-shift" type="checkbox" /></label>
    <label class="row"><span>全界面简体中文汉化</span><input id="opt-i18n" type="checkbox" /></label>
    <label class="row"><span>窗外初雪与输入框暖纸雪脊/霜息</span><input id="opt-snow" type="checkbox" /></label>
    <div class="actions">
      <button id="btn-reinject" type="button">立即重新注入</button>
      <button id="btn-repair" type="button" class="secondary">自检启动参数</button>
    </div>
  </div>
  </main>
  <script>
    const apiFetch = (url, init) => (window.sidecar && typeof window.sidecar.fetch === 'function') ? window.sidecar.fetch(url, init) : fetch(url, init);
    const badgeEl = document.getElementById('badge');
    const summaryEl = document.getElementById('summary');
    const opts = ['avatar', 'shift', 'i18n', 'snow'];

    function render(data) {
      const s = data.status || {};
      badgeEl.dataset.state = s.state || 'waiting';
      badgeEl.textContent = s.state === 'active' ? ('运行中 · 已挂载 ' + (s.attachedCount || 0) + ' 个窗口') : (s.state === 'disabled' ? '已停用' : '等待窗口或调试端口');
      const launchText = s.launchConflict ? '快捷方式调试参数冲突，已跳过'
        : s.launchFixedPort ? '快捷方式使用自定义固定端口'
        : s.launchConfigured ? '快捷方式参数正常' : '快捷方式未配置';
      const agySwitchText = !s.agySwitchDetected ? ''
        : s.agySwitchConflict ? ' ｜ agy-switch 调试参数冲突，已跳过'
        : s.agySwitchFixedPort ? ' ｜ agy-switch 使用自定义固定端口'
        : s.agySwitchConfigured ? ' ｜ agy-switch 已适配' : ' ｜ agy-switch 未配置';
      if (s.state === 'unknown') badgeEl.textContent = '无法确认启用状态';
      for (const control of document.querySelectorAll('button, input')) {
        control.disabled = s.state === 'disabled' || s.state === 'unknown';
      }
      summaryEl.textContent = (s.message || '') + (s.message ? ' ｜ ' : '') + launchText + agySwitchText;
      for (const k of opts) {
        const el = document.getElementById('opt-' + k);
        if (el && data.settings) el.checked = data.settings[k] !== false;
      }
    }

    async function refresh() {
      try {
        const res = await apiFetch('api/state');
        if (res.ok) render(await res.json());
      } catch {}
    }

    for (const k of opts) {
      document.getElementById('opt-' + k).addEventListener('change', async (e) => {
        await apiFetch('api/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [k]: Boolean(e.target.checked) }),
        });
        await refresh();
      });
    }
    document.getElementById('btn-reinject').addEventListener('click', async () => {
      await apiFetch('api/reinject', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await refresh();
    });
    document.getElementById('btn-repair').addEventListener('click', async () => {
      await apiFetch('api/repair-launch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await refresh();
    });
    refresh();
  </script>
</body>
</html>
`;
}

/**
 * 生成插件侧 `sidecars/theme/main.mjs` 守护进程脚本内容。
 * 由 Antigravity 宿主自动拉起与退出，内置快捷方式自愈、事件驱动注入与轻量 Web 控制面板。
 */
export function buildSidecarEntrySource() {
  return `import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID = '${PLUGIN_ID}';
const SIDECAR_DIR = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(SIDECAR_DIR, '..', '..');
const HOME = homedir();
const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(HOME, '.gemini', 'antigravity', 'sidecar_data', PLUGIN_ID, '${PLUGIN_SIDECAR_NAME}', 'data');
const CONFIG_FILE = join(HOME, '.gemini', 'config', 'config.json');
const SETTINGS_FILE = join(DATA_DIR, 'settings.json');
const LAUNCH_STATE_FILE = join(DATA_DIR, 'launch-state.json');
const STATUS_FILE = join(DATA_DIR, 'integration-state.json');
const PID_FILE = join(DATA_DIR, '.watch.pid');
const SIDECAR_PID_FILE = join(DATA_DIR, '.sidecar.pid');
const PAYLOAD_CACHE_FILE = join(DATA_DIR, 'payload-cache.json');
const LOG_FILE = join(DATA_DIR, 'sidecar.log');
const PANEL_HTML_PATH = join(SIDECAR_DIR, 'panel.html');
const envDataDir = typeof process.env.ABV_DATA_DIR === 'string' ? process.env.ABV_DATA_DIR.trim() : '';
const AGY_SWITCH_CONFIG_FILE = envDataDir
  ? join(envDataDir, 'gui_config.json')
  : join(HOME, '.antigravity_tools', 'gui_config.json');

const COMPILE_CACHE_DIR = join(DATA_DIR, '${PLUGIN_ID}-compile-cache');
for (const dir of [DATA_DIR, COMPILE_CACHE_DIR]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('运行目录不得为符号链接：' + dir);
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}
try { nodeModule.enableCompileCache?.(COMPILE_CACHE_DIR); } catch {}

const [{ getPortFilePath }, { createDaemonLogger, startWatch, unlinkPidFileIfOwned, restrictPrivateFile }, launch] = await Promise.all([
  import('../../src/cdp-client.js'),
  import('../../src/watch.js'),
  import('../../src/launch.js'),
]);
const { atomicWriteJson, readStrictJsonObject, ensureDesktopLaunchConfig, ensureAgySwitchLaunchConfig } = launch;

try {
  restrictPrivateFile(SIDECAR_PID_FILE);
  writeFileSync(SIDECAR_PID_FILE, \`\${process.pid}\\n\`, { mode: 0o600 });
} catch {}
process.on('exit', () => {
  try { unlinkPidFileIfOwned(SIDECAR_PID_FILE); } catch {}
});
// Windows 下宿主从 plugin 子目录拉起进程会占用目录句柄，主动切换到数据目录避免影响插件升级与卸载
try { process.chdir(DATA_DIR); } catch {}

const logger = createDaemonLogger(LOG_FILE);

function readPluginEnabled() {
  if (!existsSync(join(PLUGIN_ROOT, 'plugin.json'))) return 'disabled';
  const result = readStrictJsonObject(CONFIG_FILE);
  if (!result.ok) return 'unknown';
  const plugins = result.value.plugins;
  if (!plugins || typeof plugins !== 'object' || Array.isArray(plugins)) return 'unknown';
  if (!Object.hasOwn(plugins, PLUGIN_ID)) return 'disabled';
  const enabled = plugins[PLUGIN_ID]?.enabled;
  return enabled === true ? 'enabled' : enabled === false ? 'disabled' : 'unknown';
}

function readSettings() {
  const s = readStrictJsonObject(SETTINGS_FILE).value ?? { patchLaunch: false };
  return {
    patchLaunch: s.patchLaunch !== false,
    patchAgySwitch: s.patchLaunch !== false && s.patchAgySwitch !== false,
    avatar: s.avatar !== false,
    shift: s.shift !== false,
    i18n: s.i18n === true,
    snow: s.snow !== false,
    i18nOverride: typeof s.i18nOverride === 'string' && s.i18nOverride.trim() ? s.i18nOverride.trim() : undefined,
    port: Number.isInteger(s.port) ? s.port : undefined,
    repoRoot: typeof s.repoRoot === 'string' ? s.repoRoot : '',
  };
}

function resolveActiveRoot(settings) {
  const root = settings.repoRoot;
  if (process.env.DXL_DEV_LIVE_REPO === '1' && root && isAbsolute(root)) {
    try {
      if (lstatSync(root).isDirectory() && lstatSync(join(root, 'src')).isDirectory() &&
          lstatSync(join(root, 'src', 'theme.css')).isFile() &&
          lstatSync(join(root, 'package.json')).isFile()) return root;
    } catch {
      // 开发目录已移动或不可访问时仍可使用部署副本。
    }
  }
  return PLUGIN_ROOT;
}

let currentState = {
  state: 'waiting',
  attachedCount: 0,
  launchConfigured: false,
  launchConflict: false,
  launchFixedPort: false,
  agySwitchConflict: false,
  agySwitchFixedPort: false,
  agySwitchDetected: false,
  agySwitchConfigured: true,
  message: '正在初始化',
  checkedAt: new Date().toISOString(),
};

const statusFields = [...Object.keys(currentState), 'webPort'];
let statusWritten = false;
function writeStatus(patch) {
  const next = { ...currentState, ...patch };
  if (statusWritten && statusFields.every((key) => next[key] === currentState[key])) return;
  currentState = { ...next, checkedAt: new Date().toISOString() };
  try {
    atomicWriteJson(STATUS_FILE, currentState);
    restrictPrivateFile(STATUS_FILE);
    statusWritten = true;
  } catch (err) {
    logger.warn('[冬雪莲] 无法原子保存运行状态：' + err.message);
    statusWritten = false;
  }
}

let lastRepairAt = 0;
let lastRepairResult = null;
let repairInFlight = null;
const agySwitchRepairedMessage = '[冬雪莲] 已自动为 agy-switch 补全 Antigravity 调试启动参数（自动切号重启将保留主题）。';
function logRepairError(err) {
  logger.warn('[冬雪莲] 启动参数修复失败：' + err.message);
}

async function repairShortcuts(force = false) {
  if (stopping || readPluginEnabled() !== 'enabled') return null;
  if (repairInFlight) return repairInFlight;
  if (!force && lastRepairResult && Date.now() - lastRepairAt < 60000) return lastRepairResult;
  const { patchLaunch, patchAgySwitch } = readSettings();
  repairInFlight = ensureDesktopLaunchConfig({ home: HOME, stateFile: LAUNCH_STATE_FILE, patchLaunch, patchAgySwitch })
    .then((res) => {
      restrictPrivateFile(LAUNCH_STATE_FILE);
      lastRepairResult = res;
      lastRepairAt = Date.now();
      writeStatus({
        launchConfigured: res.nativeConfigured,
        launchConflict: res.nativeConflict,
        launchFixedPort: res.nativeFixedPort,
        agySwitchDetected: res.agySwitch.detected,
        agySwitchConfigured: res.agySwitch.configured,
        agySwitchConflict: Boolean(res.agySwitch.conflict),
        agySwitchFixedPort: Boolean(res.agySwitch.fixedPort),
      });
      if (res.agySwitch?.repaired) {
        logger.log(agySwitchRepairedMessage);
      } else if (res.repaired) {
        logger.log('[冬雪莲] 已自动修复 Antigravity 快捷方式调试参数，重启客户端后即可连接。');
      }
      return res;
    })
    .finally(() => {
      repairInFlight = null;
    });
  return repairInFlight;
}

let watcher = null;
let lastKey = '';
let syncRunning = null;
let syncPending = false;
let stopping = false;

async function syncController() {
  if (stopping) return;
  const activation = readPluginEnabled();
  const enabled = activation === 'enabled';
  const settings = readSettings();
  const rootDir = resolveActiveRoot(settings);
  const overridePath =
    settings.i18nOverride && existsSync(settings.i18nOverride) ? settings.i18nOverride : undefined;
  const nextKey = JSON.stringify({ activation, rootDir, ...settings, i18nOverride: overridePath });
  if (nextKey === lastKey && ((enabled && watcher) || (!enabled && !watcher))) {
    return;
  }
  lastKey = nextKey;

  if (watcher) {
    await watcher.stop().catch(() => {});
    watcher = null;
  }

  if (!enabled) {
    lastRepairResult = null;
    if (activation === 'unknown') {
      writeStatus({ state: 'unknown', attachedCount: 0, message: '宿主配置不可用，已暂停注入和修复' });
      return;
    }
    const { removeOnce } = await import('../../src/runner.js');
    await removeOnce({
      rootDir,
      port: settings.port,
      portFile: getPortFilePath({ home: HOME }),
      pidFile: PID_FILE,
      logger,
      skipAutostartHint: true,
    }).catch(() => {});
    writeStatus({ state: 'disabled', attachedCount: 0, message: '插件已停用' });
    return;
  }

  if (stopping || readPluginEnabled() !== 'enabled') return;
  watcher = await startWatch({
    rootDir,
    port: settings.port,
    portFile: getPortFilePath({ home: HOME }),
    pidFile: PID_FILE,
    payloadCacheFile: PAYLOAD_CACHE_FILE,
    watchCoreAssets: rootDir !== PLUGIN_ROOT,
    avatar: settings.avatar,
    shift: settings.shift,
    i18n: settings.i18n,
    snow: settings.snow,
    i18nOverride: overridePath,
    logger,
    onSync: ({ attachedCount }) => {
      writeStatus({
        state: attachedCount > 0 ? 'active' : 'waiting',
        attachedCount,
        message: attachedCount > 0 ? '主题已挂载至客户端窗口' : '已连接，等待可注入窗口',
      });
    },
    onWaitError: (err) => {
      writeStatus({
        state: 'waiting',
        attachedCount: 0,
        message: '等待 Antigravity CDP 就绪',
      });
      if (String(err?.message || '').includes('DevToolsActivePort')) {
        void repairShortcuts(false).catch(logRepairError);
      }
    },
  });
  // 快捷方式自愈仅影响下次客户端启动，放到首轮挂载之后异步执行，不阻塞首屏注入
  void repairShortcuts(false).catch(logRepairError);
}

const scheduleSync = () => {
  if (stopping) return syncRunning;
  syncPending = true;
  if (!syncRunning) {
    syncRunning = (async () => {
      try {
        while (syncPending && !stopping) {
          syncPending = false;
          await syncController().catch((err) => {
            logger.warn(\`[冬雪莲] 同步状态异常：\${err.message}\`);
          });
        }
      } finally {
        syncRunning = null;
      }
    })();
  }
  return syncRunning;
};

const watchers = [];
const watchTargetFile = (filePath) => {
  const dir = dirname(filePath);
  const base = basename(filePath);
  if (!existsSync(dir)) return;
  try {
    const w = watch(dir, (_evt, filename) => {
      if (!stopping && (!filename || basename(String(filename)) === base)) {
        scheduleSync();
      }
    });
    w.on?.('error', () => {});
    watchers.push(w);
  } catch {}
};

watchTargetFile(CONFIG_FILE);
watchTargetFile(SETTINGS_FILE);

let agySwitchTimer = null;
let agySwitchWatcher = null;
let agySwitchWatchDir = null;
const scheduleAgySwitchRepair = () => {
  if (stopping) return;
  clearTimeout(agySwitchTimer);
  agySwitchTimer = setTimeout(async () => {
    agySwitchTimer = null;
    watchAgySwitchConfig();
    try {
      if (stopping || readPluginEnabled() !== 'enabled' || !readSettings().patchAgySwitch) return;
      const result = await ensureAgySwitchLaunchConfig({ home: HOME, stateFile: LAUNCH_STATE_FILE });
      restrictPrivateFile(LAUNCH_STATE_FILE);
      writeStatus({
        agySwitchDetected: result.detected,
        agySwitchConfigured: result.configured,
        agySwitchConflict: Boolean(result.conflict),
        agySwitchFixedPort: Boolean(result.fixedPort),
      });
      if (result.repaired) logger.log(agySwitchRepairedMessage);
    } catch (err) {
      logRepairError(err);
    }
  }, 200);
};

const watchAgySwitchConfig = () => {
  let target = AGY_SWITCH_CONFIG_FILE;
  while (!existsSync(dirname(target))) {
    const parent = dirname(target);
    if (parent === target) return;
    target = parent;
  }
  const dir = dirname(target);
  if (agySwitchWatcher && dir === agySwitchWatchDir) return;
  agySwitchWatcher?.close();
  agySwitchWatcher = null;
  const base = basename(target);
  try {
    const w = watch(dir, (event, filename) => {
      if (agySwitchWatcher !== w) return;
      const name = filename && basename(String(filename));
      if (!name || name === base) scheduleAgySwitchRepair();
      else if (event === 'rename' && name === basename(dir)) {
        agySwitchWatchDir = null;
        scheduleAgySwitchRepair();
      }
    });
    agySwitchWatcher = w;
    agySwitchWatchDir = dir;
    w.on('error', () => {
      if (agySwitchWatcher !== w) return;
      agySwitchWatchDir = null;
      scheduleAgySwitchRepair();
    });
    // 补上查找祖先与挂载监听之间已创建的下一级目录。
    if (target !== AGY_SWITCH_CONFIG_FILE && existsSync(target)) scheduleAgySwitchRepair();
  } catch (err) {
    // 监听挂载前目录刚被移走时，从仍存在的祖先重新定位。
    if (err.code === 'ENOENT') scheduleAgySwitchRepair();
  }
};
watchAgySwitchConfig();

async function startWebUiServer() {
  const portStr = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  if (portStr === undefined || portStr === '') return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  const token = (process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim() || randomBytes(24).toString('hex');

  let panelMtime;
  let panelHtml;
  const getPanelHtml = () => {
    const { mtimeMs } = statSync(PANEL_HTML_PATH);
    if (mtimeMs !== panelMtime) {
      panelHtml = readFileSync(PANEL_HTML_PATH, 'utf8');
      panelMtime = mtimeMs;
    }
    return panelHtml;
  };
  const handleGetState = () => {
    const { avatar, shift, i18n, snow } = readSettings();
    const {
      state, attachedCount, message, launchConfigured, launchConflict, launchFixedPort,
      agySwitchDetected, agySwitchConfigured, agySwitchConflict, agySwitchFixedPort,
    } = currentState;
    return {
      status: {
        state, attachedCount, message, launchConfigured, launchConflict, launchFixedPort,
        agySwitchDetected, agySwitchConfigured, agySwitchConflict, agySwitchFixedPort,
      },
      settings: { avatar, shift, i18n, snow },
    };
  };
  const requireEnabled = () => {
    if (stopping || readPluginEnabled() !== 'enabled') {
      throw Object.assign(new Error('插件未明确启用'), { code: 'NOT_ENABLED' });
    }
  };
  const handleUpdateSettings = async (body) => {
    requireEnabled();
    const { value: next, ok } = readStrictJsonObject(SETTINGS_FILE);
    if (!ok) throw new Error('无法读取插件设置');
    for (const k of ['avatar', 'shift', 'i18n', 'snow']) {
      if (typeof body?.[k] === 'boolean') next[k] = body[k];
    }
    atomicWriteJson(SETTINGS_FILE, next);
    restrictPrivateFile(SETTINGS_FILE);
    await scheduleSync();
    return handleGetState();
  };
  const handleReinject = async () => {
    requireEnabled();
    const count = watcher ? await watcher.reinjectNow() : 0;
    return { ok: true, updated: count };
  };
  const handleRepairLaunch = async () => {
    requireEnabled();
    const result = await repairShortcuts(true);
    return { repaired: Boolean(result?.repaired), ...handleGetState() };
  };

  try {
    const sdk = await import('sidecar_sdk');
    const app = new sdk.SidecarApp();
    app.page('/', getPanelHtml);
    app.api('/api/state', handleGetState, 'GET');
    app.api('/api/settings', handleUpdateSettings, 'POST');
    app.api('/api/reinject', handleReinject, 'POST');
    app.api('/api/repair-launch', handleRepairLaunch, 'POST');
    await app.run();
    return app;
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND' && err?.code !== 'MODULE_NOT_FOUND') {
      logger.warn(\`[冬雪莲] sidecar_sdk 初始化失败，启用内置轻量面板服务：\${err.message}\`);
    }
  }

  // 当 Windows 未设置 NODE_PATH 解析 sidecar_sdk 时，启用标准库回退 HTTP 服务（仅监听 127.0.0.1）
  // 宿主仅在面板入口传递初始凭据，后续 API 请求只使用请求头。
  const preloadScript =
    "(function(){const url=new URL(location.href);const t=url.searchParams.get('token');" +
    "if(t){url.searchParams.delete('token');history.replaceState(null,'',url);}" +
    "window.sidecar={fetch:(u,o={})=>fetch(u,{...o,mode:'same-origin',headers:{...(o.headers||{}),...(t?{'X-DXL-Token':t}:{})}})};})();";
  const digest = (value) => createHash('sha256').update(value).digest();
  const expected = digest(token);
  const authenticated = (headers) => {
    const bearer = /^Bearer (.+)$/i.exec(headers.authorization || '')?.[1];
    const supplied = bearer || headers['x-dxl-token'];
    return typeof supplied === 'string' && timingSafeEqual(digest(supplied), expected);
  };
  let actualPort = port;
  // 由下方统一处理缺失和非法 Host，确保返回 403 并附上安全头。
  const server = createServer({ requireHostHeader: false }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const reject = (code, error) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error }));
    };
    const { host, origin } = req.headers;
    if (req.headersDistinct.host?.length !== 1 ||
        (host !== '127.0.0.1:' + actualPort && host !== 'localhost:' + actualPort)) {
      return reject(403, 'forbidden');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD' && origin !== undefined && origin !== 'http://' + host) {
      return reject(403, 'forbidden');
    }
    let url;
    try {
      url = new URL(req.url || '/', \`http://127.0.0.1:\${actualPort}\`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end('{"error":"bad request"}');
      return;
    }
    if (url.pathname.startsWith('/api/') && !authenticated(req.headers)) {
      return reject(401, 'unauthorized');
    }
    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const html = getPanelHtml();
        const script = html.match(/<script>([\\s\\S]*?)<\\/script>/)?.[1] || '';
        const hash = digest(script.replace(/\\r\\n?/g, '\\n')).toString('base64');
        res.setHeader('Content-Security-Policy',
          "default-src 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; " +
          "script-src 'self' 'sha256-" + hash + "'; style-src 'unsafe-inline'");
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      } catch {
        reject(500, 'panel unavailable');
      }
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadScript);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(handleGetState()));
      return;
    }
    if (req.method === 'POST' && ['/api/settings', '/api/reinject', '/api/repair-launch'].includes(url.pathname)) {
      if (stopping || readPluginEnabled() !== 'enabled') return reject(403, 'plugin not enabled');
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('data', (c) => {
        if (aborted) return;
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        totalBytes += buf.length;
        if (totalBytes > 16384) {
          aborted = true;
          req.pause();
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end('{"error":"payload too large"}', () => req.destroy());
          return;
        }
        chunks.push(buf);
      });
      req.on('end', async () => {
        if (aborted) return;
        let payload = {};
        try {
          const raw = totalBytes > 0 ? Buffer.concat(chunks, totalBytes).toString('utf8').trim() : '';
          payload = raw ? JSON.parse(raw) : {};
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"invalid json"}');
          return;
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end('{"error":"invalid json"}');
          return;
        }
        try {
          const out =
            url.pathname === '/api/settings'
              ? await handleUpdateSettings(payload)
              : url.pathname === '/api/reinject'
                ? await handleReinject()
                : await handleRepairLaunch();
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(out));
        } catch (err) {
          if (err.code === 'NOT_ENABLED') return reject(403, 'plugin not enabled');
          logger.warn('[冬雪莲] 面板操作失败：' + err.message);
          reject(500, 'operation failed');
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  try {
    await new Promise((resolveListen, rejectListen) => {
      const onError = (err) => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  } catch (err) {
    logger.error(\`[冬雪莲] Sidecar Web UI 监听端口 \${port} 失败：\${err.message}\`);
    try { server.close(); } catch {}
    return null;
  }
  actualPort = server.address()?.port || port;
  server.on('error', (err) => {
    logger.warn(\`[冬雪莲] Sidecar Web UI 服务异常：\${err.message}\`);
  });
  writeStatus({ webPort: actualPort });
  return {
    port: actualPort,
    close: () =>
      new Promise((r) => {
        server.close(r);
        server.closeAllConnections?.();
      }),
  };
}

let serverHandle = null;
// 先发起首轮 CDP 注入，再并行拉起控制面板 HTTP 服务，避免面板初始化阻塞首屏渲染
const initialSync = scheduleSync();
const serverPromise = startWebUiServer()
  .then((handle) => {
    serverHandle = handle;
    return handle;
  })
  .catch(() => null);
await Promise.all([initialSync, serverPromise]);
logger.log('[冬雪莲] Antigravity 插件 Sidecar 已启动（宿主托管，零系统自启与轮询）。');

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopping = true;
  clearTimeout(agySwitchTimer);
  agySwitchTimer = null;
  agySwitchWatcher?.close();
  for (const w of watchers) {
    try { w.close(); } catch {}
  }
  watchers.length = 0;
  await syncRunning;
  if (watcher) {
    await watcher.stop().catch(() => {});
    watcher = null;
  }
  writeStatus({ state: 'stopped', attachedCount: 0, message: 'Sidecar 已停止' });
  await serverPromise.catch(() => {});
  if (serverHandle && typeof serverHandle.close === 'function') {
    await Promise.resolve(serverHandle.close()).catch(() => {});
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
`;
}

function checkPluginPath(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink()) throw new Error(`插件路径不得为符号链接：${path}`);
  if (directory ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(`插件路径必须是${directory ? '目录' : '普通文件'}：${path}`);
  }
  return true;
}

// 逐层检查根目录以内的路径，避免中间目录为链接时越出根目录。
function checkPluginFile(root, rel) {
  const parts = rel.split(sep);
  const file = parts.pop();
  let dir = root;
  for (const part of parts) {
    dir = join(dir, part);
    checkPluginPath(dir, true);
  }
  return checkPluginPath(join(dir, file));
}

function writePrivateJson(path, value) {
  atomicWriteJson(path, value);
  restrictPrivateFile(path);
}

/**
 * 安装冬雪莲为标准 Antigravity 插件（Sidecar 宿主托管模式）并配置快捷方式回环参数自愈。
 * 客户端更新时仅覆盖安装包自身，不会覆盖用户插件目录，实现免重装跨更新生效。
 * @param {object} [options]
 * @param {boolean} [options.patchLaunch=true] 设为 false 关闭全部入口改造和后续自愈。
 * @param {boolean} [options.patchAgySwitch=true] 设为 false 单独关闭 agy-switch 改造和自愈。
 */
export async function installPlugin(options = {}) {
  if (options.i18nOnly === true) {
    throw new Error('--i18n-only 暂不支持 install-plugin 旧版 Sidecar 模式，请改用 npm run watch -- --i18n-only 或 npm run inject -- --i18n-only');
  }
  const rootDir = resolve(resolveRootPath(options.rootDir));
  const home = options.home || homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const logger = options.logger ?? console;
  const avatar = options.avatar !== false;
  const shift = options.shift !== false;
  const i18n = options.i18n === true;
  const snow = options.snow !== false;
  const i18nOverride =
    typeof options.i18nOverride === 'string' && options.i18nOverride.trim()
      ? resolve(process.cwd(), options.i18nOverride.trim())
      : undefined;

  const paths = getPluginPaths({
    home,
    env,
    pluginDir: options.pluginDir,
    configFile: options.configFile,
    dataDir: options.dataDir,
  });

  readHostConfig(paths.configFile);
  if (!options.pluginDir) checkPluginPath(paths.pluginsRoot, true);
  checkPluginPath(paths.pluginDir, true);
  checkPluginPath(paths.dataDir, true);
  checkPluginPath(rootDir, true);
  checkPluginPath(paths.compileCacheDir, true);
  for (const path of [paths.configFile, paths.settingsFile, paths.launchStateFile, paths.statusFile,
    paths.pidFile, paths.sidecarPidFile, paths.logFile, paths.payloadCacheFile,
    getPayloadCacheScriptPath(paths.payloadCacheFile), getPayloadCacheFastPath(paths.payloadCacheFile)]) {
    checkPluginPath(path);
  }
  const userFile = join('user', 'i18n.override.json');
  const files = [
    ...BUNDLED_SRC_FILES.map((name) => join('src', name)),
    ...BUNDLED_ASSET_FILES.map((name) => join('assets', name)),
  ];
  const hasUserFile = checkPluginFile(rootDir, userFile);
  checkPluginPath(join(rootDir, 'package.json'));
  const copies = files.map((rel) => {
    if (!checkPluginFile(rootDir, rel)) throw new Error(`缺少插件必需文件：${join(rootDir, rel)}`);
    return { source: join(rootDir, rel), rel };
  });
  if (hasUserFile) copies.push({ source: join(rootDir, userFile), rel: userFile });

  // 仓库内的额外词典随插件部署，显式指定的仓库外词典仍可独立热更新。
  let deployedOverride = i18nOverride;
  if (i18nOverride) {
    const rel = relative(rootDir, i18nOverride);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      deployedOverride = undefined;
      if (rel !== userFile && checkPluginFile(rootDir, rel)) {
        const extra = join('user', 'i18n.extra.json');
        copies.push({ source: i18nOverride, rel: extra });
        deployedOverride = resolve(paths.pluginDir, extra);
      }
    }
  }
  const generated = [
    'package.json', 'plugin.json', join('assets', 'logo.svg'),
    ...[paths.sidecarManifestFile, paths.panelHtmlFile, paths.sidecarEntryFile]
      .map((path) => relative(paths.pluginDir, path)),
  ];
  for (const { rel } of copies) checkPluginFile(paths.pluginDir, rel);
  for (const rel of generated) checkPluginFile(paths.pluginDir, rel);
  const retainedOverride = !hasUserFile && checkPluginFile(paths.pluginDir, userFile);

  // 先编译验证，再部署；缓存按部署后的实际路径与时间戳计算指纹。
  const flags = { avatar, shift, i18n, snow };
  const payload = prepareRuntimePayload({ rootDir, ...flags, i18nOverride });
  const { version } = payload;
  ensurePrivateDir(paths.dataDir);
  mkdirSync(paths.sidecarDir, { recursive: true });
  for (const { source, rel } of copies) {
    const dest = join(paths.pluginDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    if (dirname(rel) === 'user') restrictPrivateFile(dest);
  }

  writePrivateJson(join(paths.pluginDir, 'package.json'), { name: PLUGIN_ID, version, type: 'module', private: true });
  writeFileSync(join(paths.pluginDir, 'assets', 'logo.svg'), buildPluginLogoSvg(), 'utf8');
  writePrivateJson(paths.manifestFile, {
    name: PLUGIN_ID,
    display_name: PLUGIN_DISPLAY_NAME,
    description: '面向 Google Antigravity 2.x 的冬雪莲暖纸白浅色主题与离线简体中文汉化插件',
    version,
    logo: 'assets/logo.svg',
  });
  writePrivateJson(paths.sidecarManifestFile, buildSidecarManifest());
  writeFileSync(paths.panelHtmlFile, buildPluginPanelHtml(), 'utf8');
  writeFileSync(paths.sidecarEntryFile, buildSidecarEntrySource(), 'utf8');
  // 保留用户直接放在部署目录的词典时，让 Sidecar 按实际内容编译。
  if (!retainedOverride) {
    const fingerprint = computePayloadFingerprint({
      resolvedRoot: resolve(paths.pluginDir), ...flags, i18nOverride: deployedOverride,
    });
    writePayloadCache(paths.payloadCacheFile, fingerprint, payload);
  }

  const patchLaunch = options.patchLaunch !== false;
  const patchAgySwitch = patchLaunch && options.patchAgySwitch !== false;
  writePrivateJson(paths.settingsFile, {
    patchLaunch,
    patchAgySwitch,
    version,
    repoRoot: rootDir,
    avatar,
    shift,
    i18n,
    snow,
    ...(deployedOverride ? { i18nOverride: deployedOverride } : {}),
    ...(options.port ? { port: options.port } : {}),
    installedAt: new Date().toISOString(),
  });

  const config = readHostConfig(paths.configFile);
  const plugins = config.plugins && typeof config.plugins === 'object' ? { ...config.plugins } : {};
  const existingEntry = plugins[PLUGIN_ID] && typeof plugins[PLUGIN_ID] === 'object' ? { ...plugins[PLUGIN_ID] } : {};
  plugins[PLUGIN_ID] = { ...existingEntry, enabled: true };
  config.plugins = plugins;
  writePrivateJson(paths.configFile, config);

  const launch = await ensureDesktopLaunchConfig({
    platform,
    home,
    env,
    stateFile: paths.launchStateFile,
    execPowerShell: options.execPowerShell,
    systemDirs: options.systemDirs,
    patchLaunch,
    patchAgySwitch,
  });
  restrictPrivateFile(paths.launchStateFile);

  const appPatch = getAppAsarStatus({ appAsar: options.appAsar, platform, env, home });

  logger.log(`[冬雪莲 v${version}] Antigravity 插件模式安装完成！`);
  logger.log(`  - 插件目录：${paths.pluginDir}`);
  logger.log(`  - Sidecar 声明：${paths.sidecarManifestFile}`);
  const launchSummary = (allowed, configured, conflict, fixedPort) => {
    if (!allowed) return '已关闭自动改写';
    if (conflict) return '调试参数冲突，已跳过冲突入口';
    if (fixedPort) return '保留用户自定义固定端口';
    return configured ? '已就绪' : '未配置';
  };
  logger.log(`  - 快捷方式自愈：${launchSummary(patchLaunch, launch.nativeConfigured, launch.nativeConflict, launch.nativeFixedPort)}`);
  if (launch.agySwitch?.detected) {
    const { configured, conflict, fixedPort } = launch.agySwitch;
    logger.log(`  - agy-switch 切号适配：${launchSummary(patchAgySwitch, configured, conflict, fixedPort)}`);
  }
  if (appPatch.patched) {
    logger.log(
      '  - 提示：检测到客户端 app.asar 当前已有直注补丁，插件可与之共存；也可退出客户端后运行 npm run unpatch-app 还原原版安装包。',
    );
  }
  logger.log('  - 下一步：完全退出并从快捷方式重开一次 Antigravity，宿主将自动托管启动主题 Sidecar。');

  return {
    installed: true,
    version,
    pluginDir: paths.pluginDir,
    configFile: paths.configFile,
    settingsFile: paths.settingsFile,
    launch,
  };
}

/**
 * 卸载冬雪莲 Antigravity 插件：撤回自设的快捷方式调试参数、清理配置登记并删除插件目录。
 * @param {object} [options]
 */
export async function uninstallPlugin(options = {}) {
  const home = options.home || homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const logger = options.logger ?? console;
  const paths = getPluginPaths({
    home,
    env,
    pluginDir: options.pluginDir,
    configFile: options.configFile,
    dataDir: options.dataDir,
  });

  readHostConfig(paths.configFile);
  checkPluginPath(paths.dataDir, true);
  if (!options.pluginDir) checkPluginPath(paths.pluginsRoot, true);
  const savedSettings = existsSync(paths.settingsFile) ? readJsonObject(paths.settingsFile) : null;
  const savedPortNum = Number(savedSettings?.port);
  const validSavedPort =
    Number.isInteger(savedPortNum) && savedPortNum >= 1 && savedPortNum <= 65535 ? savedPortNum : undefined;
  const effectivePort = options.port !== undefined ? options.port : validSavedPort;

  // 先从宿主配置注销插件与 Sidecar（阻止 restart_policy: always 在停进程瞬间拉起新实例）
  if (existsSync(paths.configFile)) {
    const config = readHostConfig(paths.configFile);
    if (config.plugins && Object.prototype.hasOwnProperty.call(config.plugins, PLUGIN_ID)) {
      delete config.plugins[PLUGIN_ID];
    }
    if (config.sidecars && Object.prototype.hasOwnProperty.call(config.sidecars, `${PLUGIN_ID}/${PLUGIN_SIDECAR_NAME}`)) {
      delete config.sidecars[`${PLUGIN_ID}/${PLUGIN_SIDECAR_NAME}`];
    }
    writePrivateJson(paths.configFile, config);
  }

  // 再停止正在运行的 Sidecar，防止卸载撤回快捷方式期间被运行中 Sidecar 的自愈逻辑回写
  const sidecarStop = tryStopWatcherByPidFile(paths.sidecarPidFile, logger, paths.sidecarEntryFile);
  let sidecarStillRunning = Boolean(sidecarStop.unverifiedAlive);
  if (sidecarStop.signaled && sidecarStop.pid) {
    const deadline = Date.now() + 1500;
    while (isProcessAlive(sidecarStop.pid) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    sidecarStillRunning = isProcessAlive(sidecarStop.pid);
    cleanupExitedPidFile(paths.sidecarPidFile, sidecarStop.pid);
    if (sidecarStillRunning) {
      logger.warn(`[冬雪莲] 警告：Sidecar 进程 (PID ${sidecarStop.pid}) 在 1500ms 内尚未退出，将继续尝试清理配置。`);
    }
  } else if (sidecarStillRunning) {
    logger.warn(`[冬雪莲] 警告：无法确认 Sidecar 进程 (PID ${sidecarStop.pid}) 身份，已保留 .sidecar.pid 记录并继续清理其余配置。`);
  }

  const revertRes = await removeDesktopLaunchConfig({
    platform,
    home,
    env,
    stateFile: paths.launchStateFile,
    execPowerShell: options.execPowerShell,
  });

  restrictPrivateFile(paths.launchStateFile);
  const portFile = options.portFile || getPortFilePath({ platform, env, home });
  await removeOnce({
    ...options,
    port: effectivePort,
    portFile,
    pidFile: paths.pidFile,
    scriptPath: paths.sidecarEntryFile,
    logger,
    skipAutostartHint: true,
  }).catch((err) => logger.warn(`[冬雪莲] 移除页面注入失败：${err.message}`));

  let removedPluginDir = false;
  if (existsSync(paths.pluginDir)) {
    if (lstatSync(paths.pluginDir).isSymbolicLink()) {
      unlinkQuietly(paths.pluginDir);
      removedPluginDir = true;
    } else {
      rmSync(paths.pluginDir, { recursive: true, force: true });
      removedPluginDir = true;
    }
  }

  unlinkQuietly(paths.statusFile);
  unlinkQuietly(paths.payloadCacheFile);
  unlinkQuietly(getPayloadCacheScriptPath(paths.payloadCacheFile));
  unlinkQuietly(getPayloadCacheFastPath(paths.payloadCacheFile));
  try {
    const stat = lstatSync(paths.compileCacheDir);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      rmSync(paths.compileCacheDir, { recursive: true, force: true });
    }
  } catch {}
  if (existsSync(paths.launchStateFile) && Object.keys(readJsonObject(paths.launchStateFile)).length === 0) {
    unlinkQuietly(paths.launchStateFile);
  }

  const revertedShortcutsOnly = revertRes.revertedCount - (revertRes.revertedAgySwitch || 0);
  logger.log(
    `[冬雪莲] 插件模式卸载完成：${removedPluginDir ? '已删除插件目录，' : ''}${revertedShortcutsOnly > 0 ? `已撤回 ${revertedShortcutsOnly} 个快捷方式参数，` : ''}${revertRes.revertedAgySwitch > 0 ? '已还原 agy-switch 启动参数，' : ''}已清理配置项。`,
  );

  return {
    uninstalled: true,
    removedPluginDir,
    revertedShortcuts: revertRes.revertedCount,
    revertedAgySwitch: revertRes.revertedAgySwitch || 0,
    sidecarStillRunning,
  };
}

/**
 * 查询冬雪莲 Antigravity 插件与 Sidecar 当前运行状态。
 * @param {object} [options]
 */
export function getPluginStatus(options = {}) {
  const home = options.home || homedir();
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const paths = getPluginPaths({
    home,
    env,
    pluginDir: options.pluginDir,
    configFile: options.configFile,
    dataDir: options.dataDir,
  });

  const installed = existsSync(paths.manifestFile) && existsSync(paths.sidecarManifestFile);
  const config = readStrictJsonObject(paths.configFile);
  const enabled = installed && config.ok && config.value.plugins?.[PLUGIN_ID]?.enabled === true;
  const settings = existsSync(paths.settingsFile) ? readJsonObject(paths.settingsFile) : null;
  const identity = { scriptPath: paths.sidecarEntryFile };
  const sidecarPid = readLiveWatcherPid(paths.sidecarPidFile, identity) ?? readLiveWatcherPid(paths.pidFile, identity);
  const rawIntegration = existsSync(paths.statusFile) ? readJsonObject(paths.statusFile) : null;
  const integration =
    !sidecarPid && rawIntegration && rawIntegration.state === 'active'
      ? { ...rawIntegration, state: 'stopped', attachedCount: 0, message: 'Sidecar 未运行' }
      : rawIntegration;
  const launch = inspectDesktopLaunch({ platform, home, env });

  return {
    installed,
    enabled,
    running: Boolean(sidecarPid),
    pid: sidecarPid,
    version: settings?.version || (installed ? readJsonObject(paths.manifestFile).version : null) || null,
    pluginDir: paths.pluginDir,
    settings,
    integration,
    launch,
  };
}
