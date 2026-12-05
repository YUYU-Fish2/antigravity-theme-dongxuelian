import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  openSync,
  writeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CdpSession,
  fetchBrowserWsUrl,
  getPortFilePath,
  isAntigravityAppUrl,
  listPages,
  readBrowserEndpoint,
  validatePort,
} from './cdp-client.js';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_I18N_PATH = 'assets/i18n/zh-CN.json';
const DEFAULT_OVERRIDE_PATH = 'user/i18n.override.json';
const ROLLBACK_FAST_EXPRESSION =
  "(() => { const s = document.getElementById('dxl-antigravity-theme'); if (!s || s.getAttribute('data-dxl-css-sig') || s.getAttribute('data-dxl-fast') !== 'true') return false; if (typeof window === 'object' && window && window.__dxlEnterTimer) { try { clearTimeout(window.__dxlEnterTimer); } catch {} delete window.__dxlEnterTimer; } s.remove(); const h = document.documentElement; if (h) { h.removeAttribute('data-dxl-theme'); h.removeAttribute('data-dxl-shift'); h.removeAttribute('data-dxl-snow'); h.removeAttribute('data-dxl-entering'); h.removeAttribute('data-dxl-entered'); } return true; })()";

export function resolveRootPath(rootDir = DEFAULT_ROOT) {
  if (rootDir instanceof URL) {
    return fileURLToPath(rootDir);
  }
  return rootDir ? String(rootDir) : DEFAULT_ROOT;
}

/**
 * 读取项目版本号，失败时回退到 `0.1.0`。
 * @param {string} rootDir
 * @returns {string}
 */
export function readPackageVersion(rootDir = DEFAULT_ROOT) {
  try {
    const pkgPath = join(resolveRootPath(rootDir), 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // 忽略读取异常并返回默认版本
  }
  return '0.1.0';
}

const PAYLOAD_FINGERPRINT_FILES = Object.freeze([
  'package.json',
  'src/theme.css',
  'src/cdp.js',
  'src/cdp-client.js',
  'src/i18n.js',
  'src/snow.js',
  'src/assets.js',
  'src/runner.js',
  'assets/characters/web/avatar.webp',
  'assets/scenes/web/reading.webp',
  'assets/textures/web/paper.webp',
]);

function statFingerprint(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, snow = true, i18nOverride }) {
  const overridePath =
    typeof i18nOverride === 'string' && i18nOverride.trim()
      ? resolve(process.cwd(), i18nOverride.trim())
      : '';
  const files = {};
  for (const rel of PAYLOAD_FINGERPRINT_FILES) {
    files[rel] = statFingerprint(join(resolvedRoot, rel));
  }
  if (i18n) {
    files[DEFAULT_I18N_PATH] = statFingerprint(join(resolvedRoot, DEFAULT_I18N_PATH));
    files[DEFAULT_OVERRIDE_PATH] = statFingerprint(join(resolvedRoot, DEFAULT_OVERRIDE_PATH));
    if (overridePath) {
      files[`override:${overridePath}`] = statFingerprint(overridePath);
    }
  }
  return JSON.stringify({
    cacheFormatVersion: 4,
    resolvedRoot,
    avatar: Boolean(avatar),
    shift: Boolean(shift),
    i18n: Boolean(i18n),
    snow: Boolean(snow),
    overridePath,
    files,
  });
}

/**
 * 推导运行时脚本独立缓存文件路径（与元数据 `.json` 配套，避免 JSON 转义双倍膨胀）。
 * @param {string} cacheFile
 * @returns {string}
 */
export function getPayloadCacheScriptPath(cacheFile) {
  if (typeof cacheFile !== 'string' || !cacheFile) return '';
  return cacheFile.endsWith('.json') ? `${cacheFile.slice(0, -5)}.js` : `${cacheFile}.js`;
}

/**
 * 推导首屏极速骨架脚本独立缓存文件路径（与 `.json` / `.js` 配套，可选降级）。
 * @param {string} cacheFile
 * @returns {string}
 */
export function getPayloadCacheFastPath(cacheFile) {
  if (typeof cacheFile !== 'string' || !cacheFile) return '';
  return cacheFile.endsWith('.json') ? `${cacheFile.slice(0, -5)}.fast.js` : `${cacheFile}.fast.js`;
}

function readOptionalFastScript(cacheFile, cached) {
  if (
    typeof cached?.fastScriptFile !== 'string' ||
    !cached.fastScriptFile ||
    typeof cached?.fastScriptSha256 !== 'string' ||
    !cached.fastScriptSha256
  ) {
    return '';
  }
  try {
    const fastScript = readFileSync(join(dirname(cacheFile), basename(cached.fastScriptFile)), 'utf8');
    if (
      fastScript &&
      createHash('sha256').update(fastScript).digest('hex') === cached.fastScriptSha256.toLowerCase()
    ) {
      return fastScript;
    }
  } catch {
    // 骨架缓存缺失或损坏时自动降级为单阶段完整注入，不触发完整重编译
  }
  return '';
}

/**
 * 仅校验指纹并读取轻量化首屏骨架缓存（不读取完整大脚本），供两阶段启动抢先上色。
 * @param {object} params
 * @returns {{ fingerprint: string, fastScript: string, version: string|null }}
 */
export function readHotFastPayloadCache({ resolvedRoot, avatar, shift, i18n, snow = true, i18nOverride, cacheFile }) {
  const fingerprint = computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, snow, i18nOverride });
  if (!cacheFile || !existsSync(cacheFile)) {
    return { fingerprint, fastScript: '', version: null };
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!cached || cached.fingerprint !== fingerprint || typeof cached.version !== 'string') {
      return { fingerprint, fastScript: '', version: null };
    }
    const fastScript = readOptionalFastScript(cacheFile, cached);
    return { fingerprint, fastScript, version: fastScript ? cached.version : null };
  } catch {
    return { fingerprint, fastScript: '', version: null };
  }
}

/**
 * 单次校验热缓存指纹并读取已编译脚本文本；未命中或损坏时返回 `{ fingerprint, payload: null }` 供上层直接复用于写入。
 * @param {object} params
 * @returns {{ fingerprint: string, payload: { css: string, script: string, fastScript: string, version: string, fromCache: true } | null }}
 */
export function readHotPayloadCache({ resolvedRoot, avatar, shift, i18n, snow = true, i18nOverride, cacheFile, precomputedFingerprint }) {
  const fingerprint =
    precomputedFingerprint ?? computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, snow, i18nOverride });
  if (!cacheFile || !existsSync(cacheFile)) {
    return { fingerprint, payload: null };
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!cached || cached.fingerprint !== fingerprint || typeof cached.version !== 'string') {
      return { fingerprint, payload: null };
    }
    let script = cached.script;
    const isTwoFile = typeof cached.scriptFile === 'string' && cached.scriptFile;
    if (isTwoFile) {
      if (typeof cached.scriptSha256 !== 'string' || !cached.scriptSha256) {
        return { fingerprint, payload: null };
      }
      script = readFileSync(join(dirname(cacheFile), basename(cached.scriptFile)), 'utf8');
      if (!script) return { fingerprint, payload: null };
    }
    if (typeof script === 'string' && (
      (!isTwoFile && !Object.hasOwn(cached, 'scriptSha256')) ||
      (typeof cached.scriptSha256 === 'string' &&
        createHash('sha256').update(script).digest('hex') === cached.scriptSha256.toLowerCase())
    )) {
      const fastScript = readOptionalFastScript(cacheFile, cached);
      return { fingerprint, payload: { css: '', script, fastScript, version: cached.version, fromCache: true } };
    }
  } catch {
    // 缓存损坏时回退重新编译
  }
  return { fingerprint, payload: null };
}

export async function mapWithConcurrency(items, limit, worker) {
  let next = 0;
  async function consume() {
    while (next < items.length) {
      const index = next++;
      await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume));
}

export function warnIfConflicts(evalResult, pageLabel, logger) {
  const conflicts = evalResult?.conflicts;
  if (Array.isArray(conflicts) && conflicts.length > 0) {
    logger?.warn?.(
      `[冬雪莲] 警告：页面「${pageLabel}」检测到同时启用其他 CDP 主题（${conflicts.join(', ')}），可能产生样式互相覆盖；请先停用或卸载冲突主题后再注入。`,
    );
  }
}

/**
 * 向单个页面会话注入脚本；当 `deferNewDocument` 为 true 时在首屏 `Runtime.evaluate` 完成后立即返回，
 * 并将 `Page.addScriptToEvaluateOnNewDocument` 异步放在首屏之后发送以提前首屏就绪时间。
 */
export async function injectPageSession(
  session,
  script,
  { pageLabel = '', logger, deferNewDocument = false, escapedScript, scheduleRegister } = {},
) {
  const escaped = escapedScript ?? JSON.stringify(script);
  const evaluate = () => session.evaluateRaw ? session.evaluateRaw(escaped) : session.evaluate(script);
  const register = () => session.sendRaw
    ? session.sendRaw('Page.addScriptToEvaluateOnNewDocument', '{"source":' + escaped + '}')
    : session.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
  if (deferNewDocument) {
    const evalResult = await evaluate();
    warnIfConflicts(evalResult, pageLabel, logger);
    const runRegister = typeof scheduleRegister === 'function' ? () => scheduleRegister(register) : register;
    const registerPromise = runRegister()
      .then((registered) => registered?.identifier ?? null)
      .catch(() => null);
    return {
      evalResult,
      scriptId: null,
      registerPromise,
    };
  }

  // 单次 CLI 注入结束后立即关闭连接，需等待两项命令均完成后再返回
  const [evalResult, registered] = await Promise.all([evaluate(), register()]);
  warnIfConflicts(evalResult, pageLabel, logger);
  return {
    evalResult,
    scriptId: registered?.identifier ?? null,
    registerPromise: null,
  };
}

export function unlinkQuietly(filePath) {
  try {
    if (existsSync(filePath)) {
      unlinkSync(filePath);
    }
  } catch {
    // 忽略清理文件异常
  }
}

/**
 * 仅在 PID 文件内容确属指定进程时才删除，避免旧进程退出时误删新守护写入的 PID。
 * @param {string} pidFile
 * @param {number} [ownerPid]
 */
export function unlinkPidFileIfOwned(pidFile, ownerPid = process.pid) {
  if (!pidFile || !existsSync(pidFile)) {
    return false;
  }
  try {
    const recorded = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    if (recorded === ownerPid) {
      unlinkSync(pidFile);
      return true;
    }
  } catch {
    // 忽略读取或清理失败
  }
  return false;
}

/**
 * 检查指定 PID 进程是否存活。
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * 校验 `ELECTRON_RUN_AS_NODE=1` 拉起的 Antigravity/Electron 进程命令行是否属于本主题守护/Sidecar，
 * 严禁将 Antigravity GUI 主进程或渲染进程误判为本主题进程。
 * @param {string} cmdLine
 * @returns {boolean}
 */
export function isOurElectronNodeCommandLine(cmdLine) {
  if (!cmdLine) {
    return false;
  }
  const lower = String(cmdLine).toLowerCase();
  if (lower.includes('--type=') || lower.includes('--remote-debugging-port')) {
    return false;
  }
  const hasMainEntry = /(?:^|[\s"'\\/])main\.mjs(?:\s|["']|$)/.test(lower);
  // 1. 完整路径指向本主题插件 Sidecar（兼容 sidecars/theme/main.mjs 与 sidecar/main.mjs）
  if (/[\\/]antigravity-theme-dongxuelian[\\/]sidecars?(?:[\\/][^\\/\s"']+)?[\\/]main\.mjs(?:\s|["']|$)/.test(lower)) {
    return true;
  }
  // 2. 带本主题专属标识参数 --dxl-sidecar 的相对路径入口（Antigravity 2.x 以 cwd=sidecars/theme 启动 main.mjs）
  if (hasMainEntry && /(?:^|\s)--dxl-sidecar(?:\s|$)/.test(lower)) {
    return true;
  }
  // 3. 向后兼容旧版 sidecar.json 已启动的真机 Sidecar（相对 main.mjs + sidecar_sdk + 专属 1/24MB 双堆参数）
  if (
    hasMainEntry &&
    lower.includes('sidecar_sdk/register_loader.js') &&
    lower.includes('--max-semi-space-size=1') &&
    lower.includes('--max-old-space-size=24')
  ) {
    return true;
  }
  // 4. 本主题独立后台守护脚本（要求命令行包含本主题路径特征，或由 Antigravity 宿主以 --daemon 方式拉起）
  return (
    /[\\/]bin[\\/]watch\.js(?:\s|["']|$)/.test(lower) &&
    (lower.includes('dongxuelian') ||
      lower.includes('主题开发') ||
      (lower.includes('--daemon') && lower.includes('antigravity')))
  );
}

/**
 * 探测指定 PID 的进程类型。
 * @param {number} pid
 * @returns {'node'|'other'|'dead'|'unknown'} `unknown` 表示进程存活但无法确认其映像（探测命令失败或超时）
 */
export function getNodeProcessStatus(pid) {
  if (!isProcessAlive(pid)) {
    return 'dead';
  }
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2000,
      });
      if (!out.includes(`"${pid}"`)) {
        // tasklist 未列出该 PID：进程已退出
        return isProcessAlive(pid) ? 'unknown' : 'dead';
      }
      const lower = out.toLowerCase();
      if (lower.includes('"node.exe"')) {
        return 'node';
      }
      // Antigravity 2.x 通过 agy-node.cmd 以 ELECTRON_RUN_AS_NODE=1 拉起 Sidecar，映像名为 Antigravity.exe/electron.exe
      if (lower.includes('"antigravity.exe"') || lower.includes('"electron.exe"')) {
        try {
          const cmdLine = execFileSync(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`,
            ],
            {
              encoding: 'utf8',
              windowsHide: true,
              timeout: 3000,
            },
          ).trim();
          if (!cmdLine) {
            return isProcessAlive(pid) ? 'unknown' : 'dead';
          }
          return isOurElectronNodeCommandLine(cmdLine) ? 'node' : 'other';
        } catch {
          return 'unknown';
        }
      }
      return 'other';
    }
    if (process.platform === 'linux' && existsSync(`/proc/${pid}/comm`)) {
      const comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim().toLowerCase();
      if (comm.startsWith('node')) {
        return 'node';
      }
      if (comm.includes('antigravity') || comm.includes('electron')) {
        try {
          const cmdLine = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
          return isOurElectronNodeCommandLine(cmdLine) ? 'node' : 'other';
        } catch {
          return 'unknown';
        }
      }
      return 'other';
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const comm = basename(out.trim()).toLowerCase();
    if (comm.startsWith('node')) {
      return 'node';
    }
    if (comm.includes('antigravity') || comm.includes('electron')) {
      try {
        const args = execFileSync('ps', ['-p', String(pid), '-o', 'args='], {
          encoding: 'utf8',
          timeout: 2000,
        }).trim();
        return isOurElectronNodeCommandLine(args) ? 'node' : 'other';
      } catch {
        return 'unknown';
      }
    }
    return 'other';
  } catch {
    return 'unknown';
  }
}

/**
 * 判断指定 PID 是否为存活中的 Node 进程（避免重启后 PID 复用导致误判或误杀）。
 * @param {number} pid
 * @param {object} [options]
 * @param {boolean} [options.assumeOnUnknown] 无法确认进程映像时的返回值（默认 true：保守视为仍在运行）
 * @returns {boolean}
 */
export function isNodeProcessPid(pid, { assumeOnUnknown = true } = {}) {
  const status = getNodeProcessStatus(pid);
  if (status === 'unknown') {
    return assumeOnUnknown;
  }
  return status === 'node';
}

/**
 * 读取 `.watch.pid` 文件中记录的存活 Node 进程 PID；若进程已退出或已被其他程序复用则清理文件。
 * @param {string} pidFile
 * @param {object} [options]
 * @param {boolean} [options.assumeOnUnknown] 无法确认进程映像时是否仍视为守护进程（默认 true，避免重复拉起）
 * @returns {number|null}
 */
export function readLiveWatcherPid(pidFile, { assumeOnUnknown = true } = {}) {
  if (!pidFile || !existsSync(pidFile)) {
    return null;
  }
  let parsedPid = null;
  try {
    const pidText = readFileSync(pidFile, 'utf8').trim();
    const candidate = Number.parseInt(pidText, 10);
    if (Number.isInteger(candidate) && candidate > 0) {
      parsedPid = candidate;
    }
  } catch {
    return null;
  }
  if (!parsedPid) {
    unlinkQuietly(pidFile);
    return null;
  }
  const status = getNodeProcessStatus(parsedPid);
  if (status === 'dead' || status === 'other') {
    unlinkPidFileIfOwned(pidFile, parsedPid);
    return null;
  }
  if (status === 'unknown' && !assumeOnUnknown) {
    return null;
  }
  return parsedPid;
}

export function tryStopWatcherByPidFile(pidFile, logger) {
  // 发送终止信号前必须确认是 Node/本主题 Sidecar 进程：无法确认时宁可不杀，避免误伤复用 PID 的其他程序
  const pid = readLiveWatcherPid(pidFile, { assumeOnUnknown: false });
  if (!pid) {
    let unverifiedPid = null;
    if (existsSync(pidFile)) {
      try {
        const candidate = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
        if (Number.isInteger(candidate) && candidate > 0 && isProcessAlive(candidate)) {
          unverifiedPid = candidate;
        }
      } catch {
        // 忽略读取异常
      }
      logger?.warn?.('[冬雪莲] 无法确认 .watch.pid 记录的进程身份，已跳过停止操作。');
    }
    return { signaled: false, pid: unverifiedPid, unverifiedAlive: Boolean(unverifiedPid) };
  }
  let signaled = false;
  // 仅当 PID 文件仍归属该 PID 时才清理并发送停止信号，防止并发新实例覆写后被误删或误杀
  if (!unlinkPidFileIfOwned(pidFile, pid)) {
    return { signaled: false, pid: null, unverifiedAlive: false };
  }
  try {
    if (pid !== process.pid && getNodeProcessStatus(pid) === 'node') {
      process.kill(pid, 'SIGTERM');
      signaled = true;
      logger?.log?.(`[冬雪莲] 已向监听进程 (PID ${pid}) 发送停止信号。`);
    }
  } catch (err) {
    if (err?.code === 'ESRCH') {
      unlinkPidFileIfOwned(pidFile, pid);
    }
  }
  return { signaled, pid, unverifiedAlive: false };
}

export function cleanupExitedPidFile(pidFile, pid) {
  if (!pidFile || !pid || !existsSync(pidFile)) {
    return;
  }
  if (!isProcessAlive(pid)) {
    unlinkPidFileIfOwned(pidFile, pid);
  }
}

/**
 * 在守护日志超过体积上限时轮转为 `.1` 备份，防止长期驻留无限膨胀。
 * @param {string} logFile
 * @param {number} [maxBytes]
 */
export function rotateLogIfNeeded(logFile, maxBytes = 512 * 1024) {
  try {
    if (existsSync(logFile) && statSync(logFile).size >= maxBytes) {
      renameSync(logFile, `${logFile}.1`);
    }
  } catch {
    // 忽略日志轮转异常
  }
}

/**
 * 创建写入文件并带时间戳的后台守护日志器。
 * @param {string} logFile
 * @returns {{ log: (msg: any) => void, warn: (msg: any) => void, error: (msg: any) => void }}
 */
export function createDaemonLogger(logFile, { maxBytes = 512 * 1024 } = {}) {
  rotateLogIfNeeded(logFile, maxBytes);
  const writeLine = (level, args) => {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const text = args.map((item) => (typeof item === 'string' ? item : String(item))).join(' ');
    try {
      // 守护进程常驻期间也要轮转（日志写入频率很低，逐行 stat 的开销可忽略）
      rotateLogIfNeeded(logFile, maxBytes);
      appendFileSync(logFile, `[${ts}] [${level}] ${text}\n`, 'utf8');
    } catch {
      // 忽略日志写入失败
    }
  };
  return {
    log: (...args) => writeLine('INFO', args),
    warn: (...args) => writeLine('WARN', args),
    error: (...args) => writeLine('ERROR', args),
  };
}

/**
 * 启动长期监听会话控制器：自动附加新窗口并热重载样式与汉化配置。
 * @param {object} [options]
 * @returns {Promise<{
 *   stop: () => Promise<void>,
 *   syncNow: () => Promise<number>,
 *   reinjectNow: () => Promise<number>,
 *   getAttachedCount: () => number,
 *   pidFile: string
 * }>}
 */
export async function startWatch(options = {}) {
  const resolvedRoot = resolveRootPath(options.rootDir);
  const {
    port,
    portFile = getPortFilePath(),
    pidFile = join(resolvedRoot, '.watch.pid'),
    payloadCacheFile,
    avatar = true,
    shift = true,
    i18n = true,
    snow = true,
    i18nOverride,
    watchCoreAssets = true,
    cssDebounceMs = 150,
    fetchImpl,
    WebSocketImpl,
    timeoutMs = 5000,
    logger = console,
    onSync,
    onWaitError,
    onPidWritten,
  } = options;

  let compilerPromise = null;
  const loadCompiler = () => (compilerPromise ??= import('./runner.js'));

  const compilePayload = async (initialFingerprint) => {
    // 命中双文件热缓存时直接读取编译产物，跳过加载 i18n/assets/cdp 构建器，降低冷启动耗时与堆占用
    let precomputedFingerprint = initialFingerprint;
    if (payloadCacheFile) {
      const { payload, fingerprint } = readHotPayloadCache({
        resolvedRoot,
        avatar,
        shift,
        i18n,
        snow,
        i18nOverride,
        cacheFile: payloadCacheFile,
        precomputedFingerprint,
      });
      precomputedFingerprint = fingerprint;
      if (payload) {
        return payload;
      }
    }
    const { prepareRuntimePayload } = await loadCompiler();
    return prepareRuntimePayload({
      rootDir: resolvedRoot,
      avatar,
      shift,
      i18n,
      snow,
      i18nOverride,
      cacheFile: payloadCacheFile,
      precomputedFingerprint,
    });
  };

  // 未启用持久化缓存时仍在启动期预编译（维持快速失败语义）；启用缓存时延迟到首次发现页面时单次校验读取
  let initialPayload = payloadCacheFile ? null : await compilePayload();
  let payloadVersion = 0;
  const attached = new Map();
  let stopped = false;
  let browserSession = null;
  let browserEndpointKey = null;
  let syncInFlight = null;
  let syncQueued = false;
  let lastSyncConnected = false;
  let reinjectInFlight = null;
  let reinjectQueued = false;
  let cssTimer = null;
  let portTimer = null;
  let retryTimer = null;
  let pageRetryTimer = null;
  let detachRetryTimer = null;
  let pageRetryAttempt = 0;
  let reconnectTimer = null;
  const PORT_READY_BACKOFF_MS = [40, 100, 250, 600, 1500];
  const fsWatchers = [];
  let waitErrorLogged = false;

  try {
    mkdirSync(dirname(pidFile), { recursive: true });
    writeFileSync(pidFile, `${process.pid}\n`, 'utf8');
  } catch (err) {
    logger.warn(`[冬雪莲] 写入 PID 文件失败（${pidFile}）：${err.message}`);
  } finally {
    onPidWritten?.();
  }

  const runReinjectPass = async () => {
    if (stopped) {
      return 0;
    }
    initialPayload = null;
    let payload;
    try {
      payload = await compilePayload();
      payloadVersion += 1;
    } catch (err) {
      logger.warn(`[冬雪莲] 运行时载荷重新编译失败：${err.message}`);
      return 0;
    }

    let updated = 0;
    const escapedScript = JSON.stringify(payload.script);
    await mapWithConcurrency(Array.from(attached.entries()), 4, async ([pageId, entry]) => {
      if (stopped) {
        return;
      }
      try {
        if (entry.registerPromise) {
          await entry.registerPromise;
        }
        if (entry.scriptId) {
          await entry.session
            .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.scriptId })
            .catch(() => {});
        }
        const registered = await entry.session.sendRaw(
          'Page.addScriptToEvaluateOnNewDocument', '{"source":' + escapedScript + '}',
        );
        entry.scriptId = registered?.identifier ?? null;
        entry.docScriptFailed = !entry.scriptId;
        await entry.session.evaluateRaw(escapedScript);
        entry.payloadVersion = payloadVersion;
        updated += 1;
      } catch (err) {
        logger.warn(`[冬雪莲] 热更新页面 ${pageId} 失败：${err.message}`);
        attached.delete(pageId);
        await entry.session.close().catch(() => {});
      }
    });
    logger.log(`[冬雪莲] 检测到配置或样式变更，已热重载 ${updated} 个页面。`);
    return updated;
  };

  const reinjectNow = async () => {
    if (stopped) {
      return 0;
    }
    if (reinjectInFlight) {
      reinjectQueued = true;
      return reinjectInFlight;
    }
    reinjectInFlight = (async () => {
      let lastUpdated = 0;
      do {
        reinjectQueued = false;
        lastUpdated = await runReinjectPass();
      } while (reinjectQueued && !stopped);
      return lastUpdated;
    })().finally(() => {
      reinjectInFlight = null;
    });
    return reinjectInFlight;
  };

  let syncNow;

  const ensureBrowserDiscovery = async (targetPort, browserWsPath) => {
    const endpointKey = `${targetPort}${browserWsPath}`;
    if (stopped || (browserSession && !browserSession.closed && browserEndpointKey === endpointKey)) {
      return;
    }
    if (browserSession) {
      const oldSession = browserSession;
      browserSession = null;
      browserEndpointKey = null;
      await oldSession.close().catch(() => {});
    }

    const bindAndDiscover = async (wsUrl) => {
      const session = new CdpSession(wsUrl, { WebSocketImpl, timeoutMs });
      let discoveryReady = false;
      const onTargetUpdate = (detail) => {
        if (stopped) return;
        const info = detail?.targetInfo;
        const existing = info?.targetId ? attached.get(info.targetId) : null;
        if (
          info?.type === 'page' &&
          isAntigravityAppUrl(info.url) &&
          (!existing || existing.docScriptFailed)
        ) {
          void syncNow();
        }
      };
      session.on('Target.targetCreated', onTargetUpdate);
      session.on('Target.targetInfoChanged', onTargetUpdate);
      session.on('Target.targetDestroyed', (detail) => {
        const targetId = detail?.targetId;
        const entry = targetId ? attached.get(targetId) : null;
        if (entry) {
          attached.delete(targetId);
          void entry.session.close().catch(() => {});
        }
      });
      session.on('close', () => {
        if (browserSession === session) {
          browserSession = null;
          browserEndpointKey = null;
        }
        // 已建立长连接后断开（例如客户端瞬间重启），触发有界退避重连，不使用无限周期轮询
        if (discoveryReady && !stopped) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!stopped) void syncPortWithBackoff(0);
          }, 250);
        }
      });

      try {
        await session.connect();
        await session.send('Target.setDiscoverTargets', { discover: true });
        discoveryReady = true;
        if (stopped) {
          await session.close().catch(() => {});
          return null;
        }
        return session;
      } catch (err) {
        await session.close().catch(() => {});
        throw err;
      }
    };

    let session = null;
    try {
      session = await bindAndDiscover(`ws://127.0.0.1:${targetPort}${browserWsPath}`);
    } catch (err) {
      // 显式 --port 或单行端口文件缺少 Browser UUID 时，退回 /json/version 查询一次完整地址
      if (browserWsPath === '/devtools/browser') {
        const resolvedUrl = await fetchBrowserWsUrl(targetPort, { fetchImpl, timeoutMs }).catch(() => null);
        if (resolvedUrl && !stopped) {
          session = await bindAndDiscover(resolvedUrl);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (session && !stopped) {
      browserSession = session;
      browserEndpointKey = endpointKey;
    }
  };

  const runSyncPass = async () => {
    let needsCatchUp = false;
    try {
      const { port: targetPort, browserWsPath } = readBrowserEndpoint(portFile, { port });
      const pages = await listPages(targetPort, { fetchImpl, timeoutMs });
      lastSyncConnected = true;
      waitErrorLogged = false;

      const discovery = ensureBrowserDiscovery(targetPort, browserWsPath).catch(() => {});
      const needDocRetry = [];
      for (const [pageId, entry] of attached.entries()) {
        if (entry.docScriptFailed && !entry.session.closed) {
          needDocRetry.push([pageId, entry]);
        }
      }
      const unattached = pages.filter((page) => !attached.has(page.id));
      if (!stopped && (unattached.length > 0 || needDocRetry.length > 0)) {
        let fastScript = '';
        let fastFingerprint;
        let fullPayloadPromise = null;
        if (initialPayload) {
          const ready = initialPayload;
          initialPayload = null;
          fastScript = ready.fastScript || '';
          const escapedScript = JSON.stringify(ready.script);
          fullPayloadPromise = Promise.resolve({ ...ready, escapedScript });
        } else if (payloadCacheFile) {
          // 优先仅校验并读取极轻骨架（<10KB），在读取/校验 880KB 完整载荷前就能先上色
          const fastHit = readHotFastPayloadCache({
            resolvedRoot,
            avatar,
            shift,
            i18n,
            snow,
            i18nOverride,
            cacheFile: payloadCacheFile,
          });
          fastFingerprint = fastHit.fingerprint;
          fastScript = fastHit.fastScript;
        }

        const getFullPayload = () => {
          if (!fullPayloadPromise) {
            fullPayloadPromise = compilePayload(fastFingerprint).then((compiled) => ({
              ...compiled,
              escapedScript: JSON.stringify(compiled.script),
            }));
          }
          return fullPayloadPromise;
        };

        if (!fastScript && !fullPayloadPromise) {
          try {
            const compiled = await getFullPayload();
            fastScript = compiled.fastScript || '';
          } catch (err) {
            logger.warn(`[冬雪莲] 运行时载荷编译失败：${err.message}`);
            await discovery;
            return needsCatchUp;
          }
        }

        const escapedFastScript = fastScript ? JSON.stringify(fastScript) : '';
        const versionAtInject = payloadVersion;
        const pendingPageIds = new Set();
        let hadPageFailure = false;
        let activeRegisters = 0;
        const registerWaiters = [];
        const scheduleRegister = (task) => new Promise((resolveReg, rejectReg) => {
          const run = () => {
            activeRegisters += 1;
            Promise.resolve()
              .then(task)
              .then(resolveReg, rejectReg)
              .finally(() => {
                activeRegisters -= 1;
                const next = registerWaiters.shift();
                if (next) next();
              });
          };
          if (activeRegisters < 4) run();
          else registerWaiters.push(run);
        });
        await mapWithConcurrency(unattached, 4, async (page) => {
          if (stopped || attached.has(page.id) || pendingPageIds.has(page.id)) {
            return;
          }
          pendingPageIds.add(page.id);
          const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
          let fastAppliedOnPage = false;
          const rollbackFastIfOwned = async () => {
            if (!fastAppliedOnPage) return;
            fastAppliedOnPage = false;
            await session.evaluate(ROLLBACK_FAST_EXPRESSION).catch(() => {});
          };
          try {
            await session.connect();
            if (stopped || session.closed) {
              if (!stopped) hadPageFailure = true;
              await session.close().catch(() => {});
              return;
            }
            let registeredEntry = null;
            session.on('close', () => {
              const removed = registeredEntry && attached.get(page.id) === registeredEntry
                ? attached.delete(page.id)
                : false;
              // 与失败重试退避定时器分离，避免同轮其他页面挂载成功清掉已挂载页的断连补挂
              if (removed && !stopped && !detachRetryTimer) {
                detachRetryTimer = setTimeout(() => {
                  detachRetryTimer = null;
                  if (!stopped) void syncNow();
                }, 250);
              }
            });
            if (escapedFastScript) {
              const runFast = session.evaluateRaw
                ? session.evaluateRaw(escapedFastScript)
                : session.evaluate(fastScript);
              const fastRes = await runFast.catch(() => null);
              if (fastRes?.fastPainted) {
                fastAppliedOnPage = true;
              }
              if (stopped || session.closed) {
                if (!stopped) hadPageFailure = true;
                await rollbackFastIfOwned();
                await session.close().catch(() => {});
                return;
              }
            }
            const full = await getFullPayload();
            if (stopped || session.closed) {
              if (!stopped) hadPageFailure = true;
              await rollbackFastIfOwned();
              await session.close().catch(() => {});
              return;
            }
            const { scriptId, registerPromise } = await injectPageSession(session, full.script, {
              pageLabel: page.title || page.id,
              logger,
              deferNewDocument: true,
              escapedScript: full.escapedScript,
              scheduleRegister,
            });
            fastAppliedOnPage = false;
            if (stopped || session.closed) {
              await session.close().catch(() => {});
              if (!stopped && !detachRetryTimer) {
                detachRetryTimer = setTimeout(() => {
                  detachRetryTimer = null;
                  if (!stopped) void syncNow();
                }, 250);
              }
              return;
            }
            const entry = {
              session,
              scriptId,
              registerPromise: null,
              docScriptFailed: false,
              title: page.title || '',
              payloadVersion: versionAtInject,
            };
            registeredEntry = entry;
            if (registerPromise) {
              entry.registerPromise = registerPromise.then(async (id) => {
                if (!id && !stopped && attached.get(page.id) === entry && !session.closed) {
                  // 首次异步预注册失败时补试一次，防止刷新后静默丢失主题
                  try {
                    const retryReg = session.sendRaw
                      ? await session.sendRaw('Page.addScriptToEvaluateOnNewDocument', '{"source":' + full.escapedScript + '}')
                      : await session.send('Page.addScriptToEvaluateOnNewDocument', { source: full.script });
                    id = retryReg?.identifier ?? null;
                  } catch {
                    logger.warn(`[冬雪莲] 页面新文档预注册失败（${page.title || page.id}），刷新后将由监听重新补注。`);
                  }
                }
                entry.scriptId = id;
                entry.docScriptFailed = !id && !stopped && !session.closed;
                entry.registerPromise = null;
                return id;
              });
            }
            attached.set(page.id, entry);
            if (versionAtInject !== payloadVersion) {
              needsCatchUp = true;
            }
            logger.log(`[冬雪莲] 已挂载并注入页面：${page.title || page.id}`);
          } catch (err) {
            hadPageFailure = true;
            await rollbackFastIfOwned();
            await session.close().catch(() => {});
            logger.warn(`[冬雪莲] 注入页面失败（${page.id}）：${err.message}`);
          } finally {
            pendingPageIds.delete(page.id);
          }
        });
        if (!stopped && needDocRetry.length > 0) {
          const fullForRetry = await getFullPayload().catch(() => null);
          if (fullForRetry) {
            await mapWithConcurrency(needDocRetry, 4, async ([pageId, entry]) => {
              if (stopped || attached.get(pageId) !== entry || entry.session.closed) return;
              try {
                const retryReg = entry.session.sendRaw
                  ? await entry.session.sendRaw('Page.addScriptToEvaluateOnNewDocument', '{"source":' + fullForRetry.escapedScript + '}')
                  : await entry.session.send('Page.addScriptToEvaluateOnNewDocument', { source: fullForRetry.script });
                if (retryReg?.identifier) {
                  entry.scriptId = retryReg.identifier;
                  // 补注当前文档，避免在预注册缺失期间已完成刷新的页面停留在无主题状态
                  if (entry.session.evaluateRaw) {
                    await entry.session.evaluateRaw(fullForRetry.escapedScript);
                  } else {
                    await entry.session.evaluate(fullForRetry.script);
                  }
                  entry.docScriptFailed = false;
                }
              } catch {
                // 下次目标变化或同步时再补试
              }
            });
          }
        }
        if (hadPageFailure && !stopped) {
          if (pageRetryAttempt < 3 && !pageRetryTimer) {
            const delayMs = 250 * 2 ** pageRetryAttempt;
            pageRetryAttempt += 1;
            pageRetryTimer = setTimeout(() => {
              pageRetryTimer = null;
              if (!stopped) void syncNow();
            }, delayMs);
          }
        } else {
          pageRetryAttempt = 0;
          clearTimeout(pageRetryTimer);
          pageRetryTimer = null;
        }
      }
      await discovery;
      if (!stopped) {
        onSync?.({ connected: true, attachedCount: attached.size, port: targetPort });
      }
    } catch (err) {
      lastSyncConnected = false;
      onWaitError?.(err);
      if (!waitErrorLogged) {
        waitErrorLogged = true;
        logger.log(`[冬雪莲] 等待 Antigravity CDP 就绪：${err.message}`);
      }
    }
    return needsCatchUp;
  };

  syncNow = async () => {
    if (stopped) {
      return attached.size;
    }
    if (syncInFlight) {
      syncQueued = true;
      return syncInFlight;
    }
    syncInFlight = (async () => {
      let needsCatchUp = false;
      do {
        syncQueued = false;
        if (await runSyncPass()) {
          needsCatchUp = true;
        }
      } while (syncQueued && !stopped);
      if (needsCatchUp && !stopped) {
        await reinjectNow();
      }
      return attached.size;
    })().finally(() => {
      syncInFlight = null;
    });
    return syncInFlight;
  };

  const syncPortWithBackoff = async (attempt = 0) => {
    if (stopped) return;
    await syncNow();
    if ((!lastSyncConnected || !browserSession) && !stopped && attempt < PORT_READY_BACKOFF_MS.length) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void syncPortWithBackoff(attempt + 1);
      }, PORT_READY_BACKOFF_MS[attempt]);
    }
  };

  const registerDirWatcher = (dir, targetNames, onChange) => {
    const resolvedDir = resolve(dir);
    let activeWatcher = null;
    let activeWatchDir = null;
    let reattachTimer = null;
    let disposed = false;
    let waitingForDir = false;
    let attachFailures = 0;

    const findAnchor = () => {
      let current = resolvedDir;
      let child = null;
      while (!existsSync(current)) {
        const parent = dirname(current);
        if (!parent || parent === current) {
          return null;
        }
        child = basename(current);
        current = parent;
      }
      return {
        watchDir: current,
        childName: child,
        isTarget: current === resolvedDir,
      };
    };

    const hasAnyTargetFile = () => {
      if (!targetNames || targetNames.size === 0) return true;
      for (const name of targetNames) {
        if (existsSync(join(resolvedDir, name))) {
          return true;
        }
      }
      return false;
    };

    const closeActive = () => {
      if (!activeWatcher) return;
      const w = activeWatcher;
      activeWatcher = null;
      activeWatchDir = null;
      try {
        w.close();
      } catch {
        // 忽略关闭监听异常
      }
    };

    const scheduleAttach = (delayMs = 50) => {
      if (stopped || disposed || reattachTimer) return;
      reattachTimer = setTimeout(() => {
        reattachTimer = null;
        attach();
      }, delayMs);
    };

    const retryAfterError = (err) => {
      if (err?.code === 'ENOENT') {
        scheduleAttach(150);
      } else {
        const delayMs = Math.min(30000, 150 * 2 ** Math.min(attachFailures, 8));
        scheduleAttach(delayMs);
        attachFailures += 1;
      }
    };

    const attach = () => {
      if (stopped || disposed) return;
      const anchor = findAnchor();
      if (!anchor) return;
      if (activeWatcher && activeWatchDir === anchor.watchDir) {
        return;
      }
      closeActive();
      try {
        const previousFailures = attachFailures;
        const attachedAt = Date.now();
        let receivedEvent = false;
        const watcher = watch(anchor.watchDir, (_eventType, filename) => {
          if (stopped || disposed || activeWatcher !== watcher) return;
          receivedEvent = true;
          if (!existsSync(anchor.watchDir)) {
            waitingForDir = true;
            closeActive();
            scheduleAttach(30);
            return;
          }
          if (!anchor.isTarget) {
            if (
              filename &&
              basename(String(filename)) !== anchor.childName &&
              !existsSync(join(anchor.watchDir, anchor.childName))
            ) {
              return;
            }
            if (existsSync(join(anchor.watchDir, anchor.childName))) {
              attach();
            }
            return;
          }
          if (filename && targetNames && !targetNames.has(basename(String(filename)))) {
            return;
          }
          onChange();
        });
        watcher.on?.('error', (err) => {
          if (stopped || disposed || activeWatcher !== watcher) return;
          // 某些平台先返回 watcher，随后才异步报告挂载失败。
          if (!receivedEvent && Date.now() - attachedAt < 5000) attachFailures = previousFailures;
          logger.warn(`[冬雪莲] 文件监听异常（${anchor.watchDir}）：${err.message}`);
          waitingForDir = true;
          closeActive();
          retryAfterError(err);
        });
        watcher.on?.('close', () => {
          if (stopped || disposed || activeWatcher !== watcher) return;
          activeWatcher = null;
          activeWatchDir = null;
          waitingForDir = true;
          scheduleAttach(80);
        });
        attachFailures = 0;
        activeWatcher = watcher;
        activeWatchDir = anchor.watchDir;
        if (anchor.isTarget) {
          const upgraded = waitingForDir;
          waitingForDir = false;
          if (upgraded && hasAnyTargetFile()) {
            onChange();
          }
        } else {
          waitingForDir = true;
        }
      } catch (err) {
        logger.warn(`[冬雪莲] 启动文件监听失败（${anchor.watchDir}）：${err.message}`);
        waitingForDir = true;
        retryAfterError(err);
      }
    };

    attach();
    const handle = {
      close() {
        disposed = true;
        clearTimeout(reattachTimer);
        reattachTimer = null;
        closeActive();
      },
    };
    fsWatchers.push(handle);
    return handle;
  };

  const watchCandidates = [];
  if (watchCoreAssets) {
    watchCandidates.push(join(resolvedRoot, 'src', 'theme.css'));
  }
  if (i18n) {
    if (watchCoreAssets) {
      watchCandidates.push(join(resolvedRoot, DEFAULT_I18N_PATH));
    }
    watchCandidates.push(join(resolvedRoot, DEFAULT_OVERRIDE_PATH));
    if (typeof i18nOverride === 'string' && i18nOverride.trim()) {
      watchCandidates.push(resolve(process.cwd(), i18nOverride.trim()));
    }
  }
  const uniqueWatchPaths = Array.from(new Set(watchCandidates.map((p) => resolve(p))));
  const dirTargetsMap = new Map();
  for (const targetPath of uniqueWatchPaths) {
    const dir = dirname(targetPath);
    if (!dirTargetsMap.has(dir)) {
      dirTargetsMap.set(dir, new Set());
    }
    dirTargetsMap.get(dir).add(basename(targetPath));
  }
  for (const [dir, targetNames] of dirTargetsMap.entries()) {
    registerDirWatcher(dir, targetNames, () => {
      clearTimeout(cssTimer);
      cssTimer = setTimeout(() => {
        void reinjectNow();
      }, cssDebounceMs);
    });
  }

  // 纯事件驱动监听 DevToolsActivePort：客户端未启动或未变更时不触发任何轮询请求
  const resolvedPortFile = resolve(portFile);
  const portDir = dirname(resolvedPortFile);
  const portBase = basename(resolvedPortFile);

  const triggerPortSync = () => {
    clearTimeout(portTimer);
    clearTimeout(retryTimer);
    portTimer = setTimeout(() => {
      portTimer = null;
      void syncPortWithBackoff(0);
    }, 25);
  };

  const attachPortFileWatcher = () => {
    if (stopped) return;
    registerDirWatcher(portDir, new Set([portBase]), triggerPortSync);
  };

  attachPortFileWatcher();

  await syncNow();
  initialPayload = null;
  if (
    !stopped &&
    (!lastSyncConnected || !browserSession) &&
    (port !== undefined || existsSync(resolvedPortFile))
  ) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void syncPortWithBackoff(0);
    }, PORT_READY_BACKOFF_MS[0]);
  }

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(cssTimer);
    clearTimeout(portTimer);
    clearTimeout(retryTimer);
    clearTimeout(pageRetryTimer);
    clearTimeout(detachRetryTimer);
    clearTimeout(reconnectTimer);
    for (const watcher of fsWatchers) {
      try {
        watcher.close();
      } catch {
        // 忽略关闭监听异常
      }
    }
    fsWatchers.length = 0;
    await Promise.allSettled([syncInFlight, reinjectInFlight].filter(Boolean));
    if (browserSession) {
      await browserSession.close().catch(() => {});
      browserSession = null;
      browserEndpointKey = null;
    }
    await Promise.allSettled(
      Array.from(attached.values()).map(async (entry) => {
        try {
          if (entry.registerPromise) {
            await Promise.race([
              entry.registerPromise,
              new Promise((r) => setTimeout(r, 300)),
            ]);
          }
          if (entry.scriptId && !entry.session.closed) {
            await Promise.race([
              entry.session
                .send('Page.removeScriptToEvaluateOnNewDocument', { identifier: entry.scriptId })
                .catch(() => {}),
              new Promise((r) => setTimeout(r, 300)),
            ]);
          }
        } finally {
          await entry.session.close().catch(() => {});
        }
      }),
    );
    attached.clear();
    unlinkPidFileIfOwned(pidFile);
  };

  return {
    stop,
    syncNow,
    reinjectNow,
    getAttachedCount: () => attached.size,
    pidFile,
  };
}

/**
 * 解析命令行参数。
 * @param {string[]} [argv]
 * @returns {{ port: number|undefined, avatar: boolean, shift: boolean, i18n: boolean, i18nOverride: string|undefined, daemon: boolean, ifNotRunning: boolean, help: boolean }}
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    port: undefined,
    avatar: true,
    shift: true,
    i18n: true,
    snow: true,
    i18nOverride: undefined,
    daemon: false,
    ifNotRunning: false,
    help: false,
  };

  const validateNonEmptyPath = (value, message) => {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) {
      throw new Error(message);
    }
    return trimmed;
  };

  const readNextOptionValue = (index, missingMessage) => {
    const next = argv[index + 1];
    // 仅把 `--xxx` / `-h` 视为下一个选项，允许以单个 `-` 开头的路径值
    if (next === undefined || next.startsWith('--') || next === '-h') {
      throw new Error(missingMessage);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--daemon') {
      options.daemon = true;
      continue;
    }
    if (arg === '--if-not-running') {
      options.ifNotRunning = true;
      continue;
    }
    if (arg === '--no-avatar') {
      options.avatar = false;
      continue;
    }
    if (arg === '--no-shift') {
      options.shift = false;
      continue;
    }
    if (arg === '--no-i18n') {
      options.i18n = false;
      continue;
    }
    if (arg === '--no-snow') {
      options.snow = false;
      continue;
    }
    if (arg === '--i18n-override') {
      options.i18nOverride = validateNonEmptyPath(
        readNextOptionValue(i, '--i18n-override 需要传入覆盖词典文件路径'),
        '--i18n-override 需要传入有效的覆盖词典文件路径',
      );
      i += 1;
      continue;
    }
    if (arg.startsWith('--i18n-override=')) {
      options.i18nOverride = validateNonEmptyPath(
        arg.slice('--i18n-override='.length),
        '--i18n-override 需要传入有效的覆盖词典文件路径',
      );
      continue;
    }
    if (arg === '--app-asar') {
      options.appAsar = validateNonEmptyPath(
        readNextOptionValue(i, '--app-asar 需要传入有效的 app.asar 文件路径'),
        '--app-asar 需要传入有效的 app.asar 文件路径',
      );
      i += 1;
      continue;
    }
    if (arg.startsWith('--app-asar=')) {
      options.appAsar = validateNonEmptyPath(
        arg.slice('--app-asar='.length),
        '--app-asar 需要传入有效的 app.asar 文件路径',
      );
      continue;
    }
    if (arg === '--port') {
      options.port = validatePort(
        readNextOptionValue(i, '--port 需要传入 1~65535 的整数端口号'),
      );
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      options.port = validatePort(arg.slice('--port='.length));
      continue;
    }
    throw new Error(`未知参数：${arg}。可使用 --help 查看帮助。`);
  }

  return options;
}

/**
 * 生成 CLI 帮助文本。
 * @param {string} [commandName]
 * @returns {string}
 */
export function formatUsage(commandName = 'inject') {
  const npmScriptName =
    commandName === 'install'
      ? 'install-theme'
      : commandName === 'uninstall'
        ? 'uninstall-theme'
        : commandName;
  return [
    `冬雪莲 Antigravity 桌面端主题工具 (${commandName})`,
    '',
    '用法：',
    `  npm run ${npmScriptName} -- [选项]`,
    `  node bin/${commandName}.js [选项]`,
    '',
    '选项：',
    '  --port <端口>             手动指定 Antigravity CDP 端口（默认读取 DevToolsActivePort）',
    '  --no-avatar               不注入侧边栏 24px 冬雪莲头像徽标',
    '  --no-shift                关闭对话流居中阅读偏移微调',
    '  --no-i18n                 关闭界面简体中文汉化（若已汉化则自动还原英文）',
    '  --no-snow                 关闭窗外微雪与输入框暖纸雪脊/霜息效果',
    '  --i18n-override <路径>    指定额外的用户覆盖词典 JSON 文件',
    '  --app-asar <路径>         手动指定 Antigravity resources/app.asar 路径（用于 patch-app/unpatch-app）',
    '  --daemon                  以无交互后台日志模式运行监听（主要用于自启守护）',
    '  --if-not-running          仅在当前无运行中监听进程时启动（避免重复守护）',
    '  -h, --help                显示此帮助信息',
  ].join('\n');
}

async function acquirePidLock(pidFile, { timeoutMs = 5000 } = {}) {
  const lockFile = `${pidFile}.lock`;
  mkdirSync(dirname(pidFile), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  const createLock = () => {
    const fd = openSync(lockFile, 'wx');
    try {
      writeSync(fd, `${process.pid}\n`, null, 'utf8');
    } finally {
      closeSync(fd);
    }
    let released = false;
    const cleanup = () => {
      if (released) return;
      released = true;
      process.off('exit', cleanup);
      unlinkPidFileIfOwned(lockFile, process.pid);
    };
    process.once('exit', cleanup);
    return cleanup;
  };

  while (true) {
    try {
      return createLock();
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
    }

    let stale = false;
    try {
      const raw = readFileSync(lockFile, 'utf8').trim();
      const lockPid = Number.parseInt(raw, 10);
      const ageMs = Date.now() - statSync(lockFile).mtimeMs;
      if (Number.isInteger(lockPid) && lockPid > 0) {
        if (lockPid !== process.pid) {
          const status = getNodeProcessStatus(lockPid);
          if (status === 'dead' || status === 'other' || (status === 'unknown' && ageMs > 10000)) {
            stale = true;
          }
        }
      } else if (ageMs > 1500) {
        stale = true;
      }
    } catch (readErr) {
      if (readErr?.code === 'ENOENT') {
        continue;
      }
      stale = true;
    }

    if (stale) {
      unlinkQuietly(lockFile);
      continue;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * 以阻塞守护模式运行监听循环，收到 `SIGINT`/`SIGTERM` 后优雅清理退出。
 * @param {object} [options]
 * @returns {Promise<void>}
 */
export async function watchLoop(options = {}) {
  const resolvedRoot = resolveRootPath(options.rootDir);
  const pidFile = options.pidFile ?? join(resolvedRoot, '.watch.pid');
  const logFile = options.logFile ?? join(resolvedRoot, 'watch.log');
  const isDaemon = Boolean(options.daemon);
  const logger = options.logger ?? (isDaemon ? createDaemonLogger(logFile) : console);

  let releasePidLock = null;
  let controller;
  try {
    if (options.ifNotRunning) {
      releasePidLock = await acquirePidLock(pidFile);
      const livePid = readLiveWatcherPid(pidFile);
      if (livePid && livePid !== process.pid) {
        logger.log(`[冬雪莲] 监听进程已在运行 (PID ${livePid})，跳过重复启动。`);
        return;
      }
      if (!releasePidLock) {
        logger.warn(`[冬雪莲] 获取守护进程锁超时（${pidFile}.lock），跳过重复启动。`);
        return;
      }
    }

    controller = await startWatch({
      ...options,
      payloadCacheFile: options.payloadCacheFile === undefined
        ? join(resolvedRoot, '.runtime', 'payload-cache.json')
        : options.payloadCacheFile,
      rootDir: resolvedRoot,
      pidFile,
      logger,
      onPidWritten: () => {
        releasePidLock?.();
        releasePidLock = null;
      },
    });
  } finally {
    releasePidLock?.();
    releasePidLock = null;
  }
  logger.log(
    isDaemon
      ? '[冬雪莲] 后台守护监听已启动（自动追踪窗口、客户端重启重连及热重载）。'
      : '[冬雪莲] 监听模式已启动（自动追踪新窗口并热重载样式与汉化配置），按 Ctrl+C 退出。',
  );

  // 守护模式下无控制台可见，未处理的 Promise 拒绝只记录日志不退出；未捕获异常记录后退出，交由看门狗复活
  const onUnhandledRejection = (reason) => {
    try {
      logger.error(`[冬雪莲] 未处理的异步异常（已忽略）：${reason?.stack || reason}`);
    } catch {
      // 忽略日志写入异常
    }
  };
  const onUncaughtException = (err) => {
    try {
      logger.error(`[冬雪莲] 未捕获异常，守护进程退出：${err?.stack || err}`);
    } catch {
      // 忽略日志写入异常
    }
    // 故意保留 .watch.pid 以便外层阻塞守候进程识别非正常退出并自动拉起
    process.exit(1);
  };
  if (isDaemon) {
    process.on('unhandledRejection', onUnhandledRejection);
    process.on('uncaughtException', onUncaughtException);
  }

  await new Promise((resolveLoop) => {
    let finishing = false;
    const shutdown = () => {
      if (finishing) return;
      finishing = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      process.off('unhandledRejection', onUnhandledRejection);
      process.off('uncaughtException', onUncaughtException);
      void controller.stop().finally(() => {
        logger.log('[冬雪莲] 监听模式已退出。');
        resolveLoop();
      });
    };

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });
}

/**
 * CLI 统一入口执行器：负责 Node 版本检查、参数解析、帮助输出与错误兜底。
 * @param {'inject'|'watch'|'remove'|'install'|'uninstall'|'status'} commandName
 * @param {(options: { port?: number, avatar: boolean, shift: boolean, i18n: boolean, i18nOverride?: string, daemon: boolean, ifNotRunning: boolean, help: boolean }) => Promise<any>} action
 * @param {string[]} [argv]
 */
export async function runCli(commandName, action, argv = process.argv.slice(2)) {
  const isDaemonArg = argv.includes('--daemon');
  const reportFatal = (msg) => {
    if (isDaemonArg) {
      createDaemonLogger(join(DEFAULT_ROOT, 'watch.log')).error(msg);
    } else {
      console.error(msg);
    }
  };

  const major = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (Number.isNaN(major) || major < 22) {
    reportFatal(`[冬雪莲] 需要 Node.js >= 22.0.0（当前版本：v${process.versions.node}）。`);
    process.exitCode = 1;
    return;
  }

  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    reportFatal(`[冬雪莲] 参数错误：${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (parsed.help) {
    console.log(formatUsage(commandName));
    return;
  }

  try {
    await action(parsed);
  } catch (err) {
    reportFatal(`[冬雪莲] 执行失败：${err.message}`);
    process.exitCode = 1;
  }
}
