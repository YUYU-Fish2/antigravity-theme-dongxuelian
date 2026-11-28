import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildThemeCss, loadThemeAssets } from './assets.js';
import {
  CdpSession,
  REMOVE_EXPRESSION,
  buildInjectScript,
  getPortFilePath,
  listPages,
  readPort,
  validatePort,
} from './cdp.js';
import { loadI18nDictionary } from './i18n.js';
import {
  cleanupExitedPidFile,
  createDaemonLogger,
  getNodeProcessStatus,
  getPayloadCacheScriptPath,
  injectPageSession,
  isNodeProcessPid,
  isProcessAlive,
  readHotPayloadCache,
  readLiveWatcherPid,
  readPackageVersion,
  resolveRootPath,
  rotateLogIfNeeded,
  startWatch,
  tryStopWatcherByPidFile,
  unlinkPidFileIfOwned,
  unlinkQuietly,
} from './watch.js';

export {
  cleanupExitedPidFile,
  createDaemonLogger,
  getNodeProcessStatus,
  getPayloadCacheScriptPath,
  isNodeProcessPid,
  isProcessAlive,
  readLiveWatcherPid,
  readPackageVersion,
  resolveRootPath,
  rotateLogIfNeeded,
  startWatch,
  tryStopWatcherByPidFile,
  unlinkPidFileIfOwned,
  unlinkQuietly,
};

const DEFAULT_ROOT = resolvePath();

function resolvePath() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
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
    '  --i18n-override <路径>    指定额外的用户覆盖词典 JSON 文件',
    '  --app-asar <路径>         手动指定 Antigravity resources/app.asar 路径（用于 patch-app/unpatch-app）',
    '  --daemon                  以无交互后台日志模式运行监听（主要用于自启守护）',
    '  --if-not-running          仅在当前无运行中监听进程时启动（避免重复守护）',
    '  -h, --help                显示此帮助信息',
  ].join('\n');
}

/**
 * 构建当前配置对应的 CSS 与完整注入脚本（传入 `cacheFile` 时自动复用预编译指纹缓存）。
 * @param {object} [options]
 * @param {string} [options.rootDir]
 * @param {boolean} [options.avatar]
 * @param {boolean} [options.shift]
 * @param {boolean} [options.i18n]
 * @param {string} [options.i18nOverride]
 * @param {string} [options.cacheFile]
 * @returns {{ css: string, script: string, version: string, fromCache: boolean }}
 */
export function prepareRuntimePayload({
  rootDir = DEFAULT_ROOT,
  avatar = true,
  shift = true,
  i18n = true,
  i18nOverride,
  cacheFile,
} = {}) {
  const resolvedRoot = resolveRootPath(rootDir);
  let fingerprint = '';
  if (cacheFile) {
    const cached = readHotPayloadCache({ resolvedRoot, avatar, shift, i18n, i18nOverride, cacheFile });
    fingerprint = cached.fingerprint;
    if (cached.payload) {
      return cached.payload;
    }
  }

  const assets = loadThemeAssets(resolvedRoot);
  const css = buildThemeCss({ rootDir: resolvedRoot, assets });
  const version = readPackageVersion(resolvedRoot);
  const i18nDict = i18n ? loadI18nDictionary({ rootDir: resolvedRoot, overridePath: i18nOverride }).dict : null;
  const script = buildInjectScript(css, {
    avatarDataUri: avatar ? assets.avatar.dataUri : '',
    avatar,
    shift,
    i18n,
    i18nDict,
    version,
  });

  if (cacheFile) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      const scriptCacheFile = getPayloadCacheScriptPath(cacheFile);
      const scriptTmp = `${scriptCacheFile}.${process.pid}.tmp`;
      writeFileSync(scriptTmp, script, 'utf8');
      renameSync(scriptTmp, scriptCacheFile);

      const metaTmp = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(
        metaTmp,
        JSON.stringify({ fingerprint, version, scriptFile: basename(scriptCacheFile) }),
        'utf8',
      );
      renameSync(metaTmp, cacheFile);
    } catch {
      // 写入缓存失败不影响正常注入流程
    }
  }

  return { css, script, version, fromCache: false };
}

/**
 * 单次连接所有已打开的 Antigravity 页面并注入冬雪莲主题。
 * @param {object} [options]
 * @returns {Promise<{ port: number, injectedCount: number, results: Array<any> }>}
 */
export async function injectOnce(options = {}) {
  const {
    rootDir = DEFAULT_ROOT,
    port,
    portFile = getPortFilePath(),
    avatar = true,
    shift = true,
    i18n = true,
    i18nOverride,
    fetchImpl,
    WebSocketImpl,
    timeoutMs = 5000,
    logger = console,
  } = options;

  const targetPort = readPort(portFile, { port });
  const pages = await listPages(targetPort, { fetchImpl, timeoutMs });
  if (pages.length === 0) {
    logger.warn(`[冬雪莲] 在端口 ${targetPort} 未发现可注入的 Antigravity 页面窗口。`);
    return { port: targetPort, injectedCount: 0, results: [], failures: [] };
  }

  const { script, version } = prepareRuntimePayload({ rootDir, avatar, shift, i18n, i18nOverride });
  const results = [];
  const failures = [];

  for (const page of pages) {
    const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
    try {
      await session.connect();
      const { evalResult, scriptId } = await injectPageSession(session, script, {
        pageLabel: page.title || page.id,
        logger,
        deferNewDocument: false,
      });
      results.push({
        id: page.id,
        title: page.title || '',
        url: page.url || '',
        scriptId,
        evalResult,
      });
    } catch (err) {
      // 单个页面失败不影响其余窗口
      failures.push({ id: page.id, title: page.title || '', error: err.message });
      logger.warn(`[冬雪莲] 注入页面失败（${page.title || page.id}）：${err.message}`);
    } finally {
      await session.close().catch(() => {});
    }
  }

  if (results.length === 0) {
    throw new Error(`全部 ${failures.length} 个页面注入失败：${failures.map((f) => f.error).join('；')}`);
  }
  logger.log(
    `[冬雪莲 v${version}] 已向 ${results.length} 个 Antigravity 页面注入主题（端口 ${targetPort}）${failures.length ? `，${failures.length} 个页面失败` : ''}。`,
  );
  return { port: targetPort, injectedCount: results.length, results, failures };
}

/**
 * 停止可能运行中的监听进程，并从已打开的页面中移除全部注入样式、属性与头像。
 * 若 Antigravity 未运行，则优雅退出而不报错。
 * @param {object} [options]
 * @returns {Promise<{ running: boolean, port: number|null, stoppedWatcher: boolean, removedCount: number, results: Array<any> }>}
 */
export async function removeOnce(options = {}) {
  const resolvedRoot = resolveRootPath(options.rootDir);
  const {
    port,
    portFile = getPortFilePath(),
    pidFile = join(resolvedRoot, '.watch.pid'),
    fetchImpl,
    WebSocketImpl,
    timeoutMs = 5000,
    logger = console,
  } = options;

  const { signaled: stoppedWatcher, pid: watcherPid } = tryStopWatcherByPidFile(pidFile, logger);
  if (stoppedWatcher) {
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
    cleanupExitedPidFile(pidFile, watcherPid);
  }

  let targetPort;
  let pages;
  try {
    targetPort = readPort(portFile, { port });
    pages = await listPages(targetPort, { fetchImpl, timeoutMs });
  } catch (err) {
    logger.log(`[冬雪莲] 未检测到运行中的 Antigravity CDP 实例（${err.message}），无需移除。`);
    return {
      running: false,
      port: targetPort ?? null,
      stoppedWatcher,
      removedCount: 0,
      results: [],
    };
  }

  const results = [];
  const failures = [];
  for (const page of pages) {
    const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
    try {
      await session.connect();
      const summary = await session.evaluate(REMOVE_EXPRESSION);
      results.push({
        id: page.id,
        title: page.title || '',
        summary,
      });
    } catch (err) {
      // 单个页面清理失败时继续处理其余页面
      failures.push({ id: page.id, title: page.title || '', error: err.message });
      logger.warn(`[冬雪莲] 清理页面失败（${page.title || page.id}）：${err.message}`);
    } finally {
      await session.close().catch(() => {});
    }
  }

  logger.log(
    `[冬雪莲] 已从 ${results.length} 个 Antigravity 页面移除主题样式与 DOM 标记${failures.length ? `（${failures.length} 个页面失败，可重启客户端彻底还原）` : ''}。`,
  );
  if (!options.skipAutostartHint && existsSync(join(resolvedRoot, '.runtime', 'install-state.json'))) {
    logger.log('[冬雪莲] 提示：当前仍启用开机/登录自启，如需彻底取消请执行 npm run uninstall-theme（或双击 uninstall.bat）。');
  }
  return {
    running: true,
    port: targetPort,
    stoppedWatcher,
    removedCount: results.length,
    results,
    failures,
  };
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
