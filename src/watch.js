import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  openSync,
  writeSync,
  existsSync,
  lstatSync,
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
const THEME_PRESENT_EXPRESSION =
  "typeof window.__dxlCleanup === 'function' && !!document.getElementById('dxl-antigravity-theme')?.getAttribute('data-dxl-css-sig')";
const I18N_ONLY_PRESENT_EXPRESSION =
  "typeof window.__dxlCleanup === 'function' && window.__dxlMode === 'i18n-only'";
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

export function computePayloadFingerprint({
  resolvedRoot,
  avatar,
  shift,
  i18n,
  i18nOnly = false,
  snow = true,
  i18nOverride,
}) {
  const effectiveI18nOnly = Boolean(i18nOnly);
  const effectiveI18n = effectiveI18nOnly ? true : Boolean(i18n);
  const overridePath =
    typeof i18nOverride === 'string' && i18nOverride.trim()
      ? resolve(process.cwd(), i18nOverride.trim())
      : '';
  const files = {};
  for (const rel of PAYLOAD_FINGERPRINT_FILES) {
    files[rel] = statFingerprint(join(resolvedRoot, rel));
  }
  if (effectiveI18n) {
    files[DEFAULT_I18N_PATH] = statFingerprint(join(resolvedRoot, DEFAULT_I18N_PATH));
    files[DEFAULT_OVERRIDE_PATH] = statFingerprint(join(resolvedRoot, DEFAULT_OVERRIDE_PATH));
    if (overridePath) {
      files[`override:${overridePath}`] = statFingerprint(overridePath);
    }
  }
  return JSON.stringify({
    cacheFormatVersion: 5,
    resolvedRoot,
    avatar: effectiveI18nOnly ? false : Boolean(avatar),
    shift: effectiveI18nOnly ? false : Boolean(shift),
    i18n: effectiveI18n,
    i18nOnly: effectiveI18nOnly,
    snow: effectiveI18nOnly ? false : Boolean(snow),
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

function validDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function verifiedScript(script, digest) {
  return typeof script === 'string' && script.length > 0 && validDigest(digest) &&
    createHash('sha256').update(script).digest('hex') === digest.toLowerCase();
}

function readOptionalFastScript(cacheFile, cached) {
  if (!cached.fastScriptFile || !validDigest(cached.fastScriptSha256)) return '';
  const script = readFileSync(join(dirname(cacheFile), basename(cached.fastScriptFile)), 'utf8');
  return verifiedScript(script, cached.fastScriptSha256) ? script : '';
}

/**
 * 仅校验指纹并读取轻量化首屏骨架缓存（不读取完整大脚本），供两阶段启动抢先上色。
 * @param {object} params
 * @returns {{ fingerprint: string, fastScript: string, version: string|null }}
 */
export function readHotFastPayloadCache({
  resolvedRoot,
  avatar,
  shift,
  i18n,
  i18nOnly = false,
  snow = true,
  i18nOverride,
  cacheFile,
}) {
  const fingerprint = computePayloadFingerprint({
    resolvedRoot,
    avatar,
    shift,
    i18n,
    i18nOnly,
    snow,
    i18nOverride,
  });
  if (i18nOnly || !cacheFile || !existsSync(cacheFile)) {
    return { fingerprint, fastScript: '', version: null };
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (cached?.fingerprint !== fingerprint || typeof cached.version !== 'string' || !validDigest(cached.scriptSha256)) {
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
export function readHotPayloadCache({
  resolvedRoot,
  avatar,
  shift,
  i18n,
  i18nOnly = false,
  snow = true,
  i18nOverride,
  cacheFile,
  precomputedFingerprint,
}) {
  const fingerprint =
    precomputedFingerprint ??
    computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, i18nOnly, snow, i18nOverride });
  if (!cacheFile || !existsSync(cacheFile)) {
    return { fingerprint, payload: null };
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!cached || cached.fingerprint !== fingerprint || typeof cached.version !== 'string') {
      return { fingerprint, payload: null };
    }
    if (!validDigest(cached.scriptSha256)) return { fingerprint, payload: null };
    const script = cached.scriptFile
      ? readFileSync(join(dirname(cacheFile), basename(cached.scriptFile)), 'utf8')
      : cached.script;
    if (!verifiedScript(script, cached.scriptSha256)) return { fingerprint, payload: null };
    const fastScript = readOptionalFastScript(cacheFile, cached);
    if (!fastScript && ('fastScriptFile' in cached || 'fastScriptSha256' in cached)) {
      return { fingerprint, payload: null };
    }
    return { fingerprint, payload: { css: '', script, fastScript, version: cached.version, fromCache: true } };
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
  { pageLabel = '', logger, deferNewDocument = false, escapedScript, scheduleRegister, canRegister } = {},
) {
  const escaped = escapedScript ?? JSON.stringify(script);
  const evalResult = await (session.evaluateRaw ? session.evaluateRaw(escaped) : session.evaluate(script));
  if (evalResult?.injected === false || evalResult?.skipped) {
    return { evalResult, skipped: true, scriptId: null, registerPromise: null };
  }
  warnIfConflicts(evalResult, pageLabel, logger);
  const register = async () => {
    if (canRegister && !canRegister()) return null;
    return session.sendRaw
      ? session.sendRaw('Page.addScriptToEvaluateOnNewDocument', '{"source":' + escaped + '}')
      : session.send('Page.addScriptToEvaluateOnNewDocument', { source: script });
  };
  if (deferNewDocument) {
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

  const registered = await register();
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

export function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`运行目录不得为符号链接：${dir}`);
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

export function restrictPrivateFile(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error(`私有文件必须为普通文件：${file}`);
  if (process.platform !== 'win32') chmodSync(file, 0o600);
}

function readPid(pidFile) {
  try {
    if (!pidFile || !lstatSync(pidFile, { throwIfNoEntry: false })?.isFile()) return null;
    const raw = readFileSync(pidFile, 'utf8').trim();
    return /^[1-9]\d*$/.test(raw) && Number(raw) <= 0x7fffffff ? Number(raw) : null;
  } catch {
    return null;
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
    if (readPid(pidFile) === ownerPid) {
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
    return err?.code !== 'ESRCH';
  }
}

/**
 * 只识别入口脚本，避免把其他服务的参数、-e 代码或 Electron 子进程当成本项目。
 * Linux 直接使用 /proc 中保留参数边界的 argv。
 */
export function isOurElectronNodeCommandLine(cmdLine, scriptPath) {
  const argv = Array.isArray(cmdLine) ? cmdLine : (cmdLine?.match(/(?:[^\s"]+|"[^"]*")+/g) || [])
    .map((arg) => arg.replace(/^"([^"]*)"$/, '$1'));
  const [exe, ...args] = argv;
  if (!exe || args.some((arg) => /^--(?:type=|remote-debugging-port)/i.test(arg))) return false;
  let i = 0;
  while (/^--(?:max-(?:semi|old)-space-size=\d+|import=.+)$/.test(args[i])) i++;
  const entry = args[i];
  if (!entry) return false;
  const normalize = (path) => process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
  if (scriptPath && normalize(entry) === normalize(scriptPath)) {
    return /\/(?:bin\/watch\.js|sidecars\/theme\/main\.mjs)$/.test(normalize(entry));
  }
  const path = entry.replaceAll('\\', '/');
  if (path === 'main.mjs' || path === './main.mjs') {
    // PID 操作需要项目专属标识，旧版 SDK 和堆参数只用于兼容旧版命令行探测。
    if (scriptPath) return basename(scriptPath) === 'main.mjs' && args[i + 1] === '--dxl-sidecar';
    return args[i + 1] === '--dxl-sidecar' ||
      (args.slice(0, i).some((arg) => arg.endsWith('sidecar_sdk/register_loader.js')) &&
        args.includes('--max-semi-space-size=1') && args.includes('--max-old-space-size=24'));
  }
  if (scriptPath) return false;
  return /\/antigravity-theme-dongxuelian\/sidecars?\/(?:theme\/)?main\.mjs$/i.test(path) ||
    (/\/bin\/watch\.js$/i.test(path) &&
      (normalize(entry) === normalize(join(DEFAULT_ROOT, 'bin', 'watch.js')) ||
        (/[/\\]antigravity(?:\.exe)?$/i.test(exe) && args[i + 1] === '--daemon')));
}

/** @returns {'node'|'other'|'dead'|'unknown'} */
export function getNodeProcessStatus(pid, scriptPath) {
  if (!isProcessAlive(pid)) return 'dead';
  try {
    let name, command;
    if (process.platform === 'win32') {
      // 同一次 CIM 查询读取映像和命令行；显式 UTF-8 避免中文安装路径被本机代码页破坏。
      const output = execFileSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' +
        `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop | ` +
        'Select-Object Name,CommandLine | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
      const info = JSON.parse(output.trim());
      name = info.Name;
      command = info.CommandLine;
    } else if (process.platform === 'linux') {
      name = readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    } else {
      const ps = (field) => execFileSync('ps', ['-ww', '-p', String(pid), '-o', field + '='],
        { encoding: 'utf8', timeout: 2000 }).trim();
      const comm = ps('comm');
      name = basename(comm);
      command = ps('args');
      // ps 以空格拼接 argv，恢复带空格的已知路径。
      if (command.startsWith(comm + ' ')) command = '"' + comm + '"' + command.slice(comm.length);
      if (scriptPath && scriptPath.includes(' ')) {
        command = (command + ' ').replace(' ' + scriptPath + ' ', () => ' "' + scriptPath + '" ').trimEnd();
      }
    }
    if (!name || !command || !command.length) return 'unknown';
    if (!/^(?:node(?:js)?|electron|antigravity)(?:\.exe)?$/i.test(name)) return 'other';
    return isOurElectronNodeCommandLine(command, scriptPath) ? 'node' : 'other';
  } catch {
    return isProcessAlive(pid) ? 'unknown' : 'dead';
  }
}

export function isNodeProcessPid(pid, { assumeOnUnknown = false, scriptPath } = {}) {
  const status = getNodeProcessStatus(pid, scriptPath);
  return status === 'node' || (status === 'unknown' && assumeOnUnknown);
}

function watcherEntry(pidFile) {
  return resolve(dirname(pidFile), 'bin', 'watch.js');
}

export function readLiveWatcherPid(pidFile, { assumeOnUnknown = false, scriptPath } = {}) {
  const pid = readPid(pidFile);
  if (!pid) return null;
  const status = getNodeProcessStatus(pid, scriptPath || watcherEntry(pidFile));
  if (status === 'dead') unlinkPidFileIfOwned(pidFile, pid);
  return status === 'node' || (status === 'unknown' && assumeOnUnknown) ? pid : null;
}

export function tryStopWatcherByPidFile(pidFile, logger, scriptPath) {
  const pid = readPid(pidFile);
  if (!pid) return { signaled: false, pid: null, unverifiedAlive: false };
  const status = getNodeProcessStatus(pid, scriptPath || watcherEntry(pidFile));
  if (status === 'dead') {
    unlinkPidFileIfOwned(pidFile, pid);
    return { signaled: false, pid, unverifiedAlive: false };
  }
  if (status !== 'node' || pid === process.pid || readPid(pidFile) !== pid) {
    logger?.warn?.(`[冬雪莲] 无法确认 ${pidFile} 的进程归属，跳过停止操作。`);
    return { signaled: false, pid, unverifiedAlive: true };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    cleanupExitedPidFile(pidFile, pid);
    logger?.warn?.(`[冬雪莲] 停止监听进程 (PID ${pid}) 失败：${err.message}`);
    return { signaled: false, pid, unverifiedAlive: isProcessAlive(pid) };
  }
  logger?.log?.(`[冬雪莲] 已向监听进程 (PID ${pid}) 发送停止信号。`);
  return { signaled: true, pid, unverifiedAlive: false };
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
  restrictPrivateFile(logFile);
  rotateLogIfNeeded(logFile, maxBytes);
  const writeLine = (level, args) => {
    const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const text = args.map((item) => (typeof item === 'string' ? item : String(item))).join(' ');
    try {
      // 守护进程常驻期间也要轮转（日志写入频率很低，逐行 stat 的开销可忽略）
      rotateLogIfNeeded(logFile, maxBytes);
      appendFileSync(logFile, `[${ts}] [${level}] ${text}\n`, { mode: 0o600 });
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
    avatar: rawAvatar = true,
    shift: rawShift = true,
    i18n: rawI18n = false,
    i18nOnly: rawI18nOnly = false,
    snow: rawSnow = true,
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
  const i18nOnly = Boolean(rawI18nOnly);
  const avatar = i18nOnly ? false : Boolean(rawAvatar);
  const shift = i18nOnly ? false : Boolean(rawShift);
  const i18n = i18nOnly ? true : Boolean(rawI18n);
  const snow = i18nOnly ? false : Boolean(rawSnow);
  const presentExpression = i18nOnly ? I18N_ONLY_PRESENT_EXPRESSION : THEME_PRESENT_EXPRESSION;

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
        i18nOnly,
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
      i18nOnly,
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
  const pendingPages = new Map();
  const candidateTargets = new Map();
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
    restrictPrivateFile(pidFile);
    writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
  } catch (err) {
    logger.warn(`[冬雪莲] 写入 PID 文件失败（${pidFile}）：${err.message}`);
  } finally {
    onPidWritten?.();
  }

  const unregister = async (entry) => {
    if (!entry.scriptId || entry.session.closed) return;
    const identifier = entry.scriptId;
    await entry.session.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
    entry.scriptId = null;
  };

  const detach = async (pageId, entry) => {
    if (attached.get(pageId) !== entry) return;
    attached.delete(pageId);
    // 导航可能早于预注册响应，拿到 identifier 后再关闭该会话。
    await entry.registerPromise?.catch(() => {});
    await unregister(entry).catch((err) => {
      logger.warn(`[冬雪莲] 撤销页面预注册失败（${pageId}）：${err.message}`);
    });
    await entry.session.close().catch(() => {});
  };

  // 热重载和注册失败补试均须重新确认当前文档，不能沿用上一次的宿主判定。
  const refreshPage = async (pageId, entry, payload) => {
    const active = () => !stopped && attached.get(pageId) === entry && !entry.session.closed;
    while (entry.registerPromise) await entry.registerPromise;
    if (!active()) return false;
    entry.registerPromise = (async () => {
      await unregister(entry);
      if (!active()) return false;
      const { skipped, scriptId } = await injectPageSession(entry.session, payload.script, {
        escapedScript: payload.escapedScript, canRegister: active,
      });
      entry.scriptId = scriptId;
      entry.docScriptFailed = !scriptId;
      return !skipped;
    })().finally(() => { entry.registerPromise = null; });
    if (!await entry.registerPromise) await detach(pageId, entry);
    return active();
  };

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
    payload.escapedScript = JSON.stringify(payload.script);
    await mapWithConcurrency(Array.from(attached.entries()), 4, async ([pageId, entry]) => {
      if (stopped) {
        return;
      }
      try {
        if (!await refreshPage(pageId, entry, payload)) return;
        entry.payloadVersion = payloadVersion;
        updated += 1;
      } catch (err) {
        logger.warn(`[冬雪莲] 热更新页面 ${pageId} 失败：${err.message}`);
        await detach(pageId, entry);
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

  // targetId 和预注册 identifier 都不能证明当前文档已注入。挂载期间的导航也要在下一轮复核。
  const checkDocument = (entry) => {
    entry.needsCheck = true;
    void syncNow();
  };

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
      const onTargetUpdate = (detail, created = false) => {
        if (stopped) return;
        const info = detail?.targetInfo;
        if (!info?.targetId) return;
        const existing = attached.get(info.targetId);
        if (info.type !== 'page' || !isAntigravityAppUrl(info.url)) {
          candidateTargets.delete(info.targetId);
          pendingPages.delete(info.targetId);
          if (existing) return detach(info.targetId, existing);
          return;
        }
        const previous = candidateTargets.get(info.targetId);
        candidateTargets.set(info.targetId, info);
        // 连接和关闭调试会话本身也会触发状态变化，避免在被拒绝的开发页上循环挂载。
        if (!existing && previous?.url === info.url && previous.attached !== info.attached) return;
        const pending = pendingPages.get(info.targetId);
        if (created && pending) return;
        if (existing || pending) checkDocument(existing || pending);
        else {
          pageRetryAttempt = 0;
          void syncNow();
        }
      };
      session.on('Target.targetCreated', (detail) => onTargetUpdate(detail, true));
      session.on('Target.targetInfoChanged', onTargetUpdate);
      session.on('Target.targetDestroyed', (detail) => {
        const targetId = detail?.targetId;
        candidateTargets.delete(targetId);
        pendingPages.delete(targetId);
        const entry = targetId ? attached.get(targetId) : null;
        if (entry) {
          attached.delete(targetId);
          void entry.session.close().catch(() => {});
        }
      });
      session.on('close', () => {
        candidateTargets.clear();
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
      const checks = [];
      for (const [pageId, entry] of attached.entries()) {
        if (entry.session.closed) continue;
        if (entry.docScriptFailed) needDocRetry.push([pageId, entry]);
        else if (entry.needsCheck) checks.push([pageId, entry]);
        entry.needsCheck = false;
      }
      await mapWithConcurrency(checks, 4, async ([pageId, entry]) => {
        const present = await entry.session.evaluate(presentExpression).catch(() => false);
        if (!present && attached.get(pageId) === entry) needDocRetry.push([pageId, entry]);
      });
      const unattached = pages.filter((page) => !attached.has(page.id));
      // 导航通知有时先于 /json/list 更新，等候选地址真正出现后再用已校验的 WS 地址挂载。
      let hadPageFailure = Array.from(candidateTargets.keys()).some(
        (id) => !attached.has(id) && !pages.some((page) => page.id === id),
      );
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
            i18nOnly,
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
          if (stopped || attached.has(page.id) || pendingPages.has(page.id)) {
            return;
          }
          const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
          const entry = {
            session,
            scriptId: null,
            registerPromise: null,
            docScriptFailed: false,
            needsCheck: false,
            title: page.title || '',
            payloadVersion: versionAtInject,
          };
          pendingPages.set(page.id, entry);
          const current = () => !stopped && !session.closed &&
            (pendingPages.get(page.id) === entry || attached.get(page.id) === entry);
          let fastAppliedOnPage = false;
          const rollbackFastIfOwned = async () => {
            if (!fastAppliedOnPage) return;
            fastAppliedOnPage = false;
            await session.evaluate(ROLLBACK_FAST_EXPRESSION).catch(() => {});
          };
          try {
            await session.connect();
            if (!current()) {
              if (!stopped) hadPageFailure = true;
              await session.close().catch(() => {});
              return;
            }
            session.on('close', () => {
              const removed = attached.get(page.id) === entry && attached.delete(page.id);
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
              if (fastRes?.injected === false) {
                if (fastRes.skipped === 'non-antigravity-host') hadPageFailure = true;
                await session.close().catch(() => {});
                return;
              }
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
            // 同 URL reload 未必有 Target 事件。先订阅再注入，覆盖异步预注册尚未完成的窗口。
            const onLoad = () => {
              if (current()) checkDocument(entry);
            };
            session.on('Page.domContentEventFired', onLoad);
            session.on('Page.loadEventFired', onLoad);
            void session.send('Page.enable').catch((err) => {
              if (current()) logger.warn(`[冬雪莲] 监听页面加载失败（${page.id}）：${err.message}`);
            });
            const full = await getFullPayload();
            if (!current()) {
              if (!stopped && session.closed) hadPageFailure = true;
              await rollbackFastIfOwned();
              await session.close().catch(() => {});
              return;
            }
            const { skipped, evalResult, registerPromise } = await injectPageSession(session, full.script, {
              pageLabel: page.title || page.id,
              logger,
              deferNewDocument: true,
              escapedScript: full.escapedScript,
              scheduleRegister,
              canRegister: current,
            });
            if (skipped || !pendingPages.has(page.id)) {
              if (evalResult?.skipped === 'non-antigravity-host') hadPageFailure = true;
              await rollbackFastIfOwned();
              await session.close().catch(() => {});
              return;
            }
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
            if (registerPromise) {
              entry.registerPromise = registerPromise.then((id) => {
                entry.scriptId = id;
                entry.docScriptFailed = !id && !stopped && !session.closed;
                entry.registerPromise = null;
                if (entry.docScriptFailed) {
                  void refreshPage(page.id, entry, full).catch(() => {
                    logger.warn(`[冬雪莲] 页面新文档预注册失败（${page.title || page.id}），刷新后将由监听重新补注。`);
                  });
                }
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
            pendingPages.delete(page.id);
          }
        });
        if (!stopped && needDocRetry.length > 0) {
          const fullForRetry = await getFullPayload().catch(() => null);
          if (fullForRetry) {
            await mapWithConcurrency(needDocRetry, 4, async ([pageId, entry]) => {
              if (stopped || attached.get(pageId) !== entry || entry.session.closed) return;
              try {
                if (await refreshPage(pageId, entry, fullForRetry)) {
                  logger.log(`[冬雪莲] 已恢复页面主题：${entry.title || pageId}`);
                } else {
                  hadPageFailure = true;
                }
              } catch (err) {
                logger.warn(`[冬雪莲] 恢复页面主题失败（${pageId}）：${err.message}`);
                await detach(pageId, entry);
                hadPageFailure = true;
              }
            });
          }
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
  if (watchCoreAssets && !i18nOnly) {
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
              unregister(entry),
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
    i18n: false,
    i18nOnly: false,
    snow: true,
    i18nOverride: undefined,
    daemon: false,
    ifNotRunning: false,
    help: false,
  };
  let seenNoI18n = false;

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
    if (arg === '--i18n') {
      options.i18n = true;
      seenNoI18n = false;
      continue;
    }
    if (arg === '--i18n-only') {
      options.i18nOnly = true;
      options.i18n = true;
      options.avatar = false;
      options.shift = false;
      options.snow = false;
      continue;
    }
    if (arg === '--no-i18n') {
      options.i18n = false;
      seenNoI18n = true;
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

  if (options.i18nOnly) {
    if (seenNoI18n) {
      throw new Error('--i18n-only 不能与 --no-i18n 同时使用');
    }
    options.i18n = true;
    options.avatar = false;
    options.shift = false;
    options.snow = false;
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
    '  --i18n                    开启离线简体中文汉化（默认关闭，Antigravity 2.43+ 已内置官方中文）',
    '  --i18n-only               仅开启离线简体中文汉化，不注入旧版主题/头像/雪花/偏移（仅支持 inject/watch/install-theme，可与原生主题共存）',
    '  --no-i18n                 显式关闭离线简体中文汉化（若已汉化则自动还原原文）',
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
    const fd = openSync(lockFile, 'wx', 0o600);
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
          const status = getNodeProcessStatus(lockPid, watcherEntry(pidFile));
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
      const livePid = readLiveWatcherPid(pidFile, { assumeOnUnknown: true });
      if (livePid && livePid !== process.pid) {
        logger.log(`[冬雪莲] 监听进程已在运行 (PID ${livePid})，跳过重复启动。`);
        return;
      }
      if (!releasePidLock) {
        logger.warn(`[冬雪莲] 获取守护进程锁超时（${pidFile}.lock），跳过重复启动。`);
        return;
      }
    }

    if (options.payloadCacheFile === undefined) ensurePrivateDir(join(resolvedRoot, '.runtime'));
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

  if (parsed.i18nOnly && !['inject', 'watch', 'install'].includes(commandName)) {
    reportFatal(`[冬雪莲] 参数错误：--i18n-only 仅支持 inject、watch 与 install-theme，暂不支持 ${commandName}。`);
    process.exitCode = 1;
    return;
  }

  try {
    await action(parsed);
  } catch (err) {
    reportFatal(`[冬雪莲] 执行失败：${err.message}`);
    process.exitCode = 1;
  }
}
