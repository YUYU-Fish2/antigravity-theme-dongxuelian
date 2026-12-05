import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFastCss, buildThemeCss, loadThemeAssets } from './assets.js';
import {
  CdpSession,
  REMOVE_EXPRESSION,
  buildFastPaintScript,
  buildInjectScript,
  getPortFilePath,
  listPages,
  readPort,
} from './cdp.js';
import { loadI18nDictionary } from './i18n.js';
import {
  cleanupExitedPidFile,
  createDaemonLogger,
  getNodeProcessStatus,
  getPayloadCacheFastPath,
  getPayloadCacheScriptPath,
  injectPageSession,
  mapWithConcurrency,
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
  getPayloadCacheFastPath,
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

export { formatUsage, parseCliArgs, runCli, watchLoop } from './watch.js';

const DEFAULT_ROOT = resolvePath();

function resolvePath() {
  return dirname(dirname(fileURLToPath(import.meta.url)));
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
  snow = true,
  i18nOverride,
  cacheFile,
  precomputedFingerprint,
} = {}) {
  const resolvedRoot = resolveRootPath(rootDir);
  let fingerprint = precomputedFingerprint;
  if (cacheFile && fingerprint === undefined) {
    const cached = readHotPayloadCache({ resolvedRoot, avatar, shift, i18n, snow, i18nOverride, cacheFile });
    fingerprint = cached.fingerprint;
    if (cached.payload) {
      return cached.payload;
    }
  }

  const assets = loadThemeAssets(resolvedRoot, { includeAvatar: Boolean(avatar) });
  const css = buildThemeCss({ rootDir: resolvedRoot, assets });
  const fastCss = buildFastCss({ rootDir: resolvedRoot });
  const version = readPackageVersion(resolvedRoot);
  const i18nDict = i18n ? loadI18nDictionary({ rootDir: resolvedRoot, overridePath: i18nOverride }).dict : null;
  const script = buildInjectScript(css, {
    avatarDataUri: avatar ? assets.avatar.dataUri : '',
    avatar,
    shift,
    i18n,
    i18nDict,
    snow,
    version,
  });
  const fastScript = fastCss ? buildFastPaintScript(fastCss, { shift, snow, version }) : '';

  if (cacheFile) {
    try {
      mkdirSync(dirname(cacheFile), { recursive: true });
      const scriptCacheFile = getPayloadCacheScriptPath(cacheFile);
      const scriptTmp = `${scriptCacheFile}.${process.pid}.tmp`;
      writeFileSync(scriptTmp, script, 'utf8');
      renameSync(scriptTmp, scriptCacheFile);

      let fastMeta = {};
      if (fastScript) {
        const fastCacheFile = getPayloadCacheFastPath(cacheFile);
        const fastTmp = `${fastCacheFile}.${process.pid}.tmp`;
        writeFileSync(fastTmp, fastScript, 'utf8');
        renameSync(fastTmp, fastCacheFile);
        fastMeta = {
          fastScriptSha256: createHash('sha256').update(fastScript).digest('hex'),
          fastScriptFile: basename(fastCacheFile),
        };
      }

      const scriptSha256 = createHash('sha256').update(script).digest('hex');
      const metaTmp = `${cacheFile}.${process.pid}.tmp`;
      writeFileSync(
        metaTmp,
        JSON.stringify({
          fingerprint,
          version,
          scriptSha256,
          scriptFile: basename(scriptCacheFile),
          ...fastMeta,
        }),
        'utf8',
      );
      renameSync(metaTmp, cacheFile);
    } catch {
      // 写入缓存失败不影响正常注入流程
    }
  }

  return { css, fastCss, script, fastScript, version, fromCache: false };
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
    snow = true,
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

  const { script, version } = prepareRuntimePayload({ rootDir, avatar, shift, i18n, snow, i18nOverride });
  const escapedScript = JSON.stringify(script);
  const orderedResults = [];
  const orderedFailures = [];

  await mapWithConcurrency(pages, 4, async (page, index) => {
    const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
    try {
      await session.connect();
      const { evalResult, scriptId } = await injectPageSession(session, script, {
        pageLabel: page.title || page.id,
        logger,
        escapedScript,
      });
      orderedResults[index] = {
        id: page.id,
        title: page.title || '',
        url: page.url || '',
        scriptId,
        evalResult,
      };
    } catch (err) {
      // 单个页面失败不影响其余窗口
      orderedFailures[index] = { id: page.id, title: page.title || '', error: err.message };
      logger.warn(`[冬雪莲] 注入页面失败（${page.title || page.id}）：${err.message}`);
    } finally {
      await session.close().catch(() => {});
    }
  });
  const results = orderedResults.filter(Boolean);
  const failures = orderedFailures.filter(Boolean);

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
  let watcherStillRunning = false;
  if (stoppedWatcher && watcherPid) {
    const deadline = Date.now() + 1200;
    while (isProcessAlive(watcherPid) && Date.now() < deadline) {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 40));
    }
    watcherStillRunning = isProcessAlive(watcherPid);
    if (watcherStillRunning) {
      logger.warn(`[冬雪莲] 警告：监听守护进程 (PID ${watcherPid}) 在 1200ms 内尚未退出。`);
    }
    cleanupExitedPidFile(pidFile, watcherPid);
  }

  let effectivePort = port;
  if (effectivePort === undefined) {
    try {
      const statePath = join(resolvedRoot, '.runtime', 'install-state.json');
      if (existsSync(statePath)) {
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        const savedPortNum = Number(state?.options?.port);
        if (Number.isInteger(savedPortNum) && savedPortNum >= 1 && savedPortNum <= 65535) {
          effectivePort = savedPortNum;
        }
      }
    } catch {
      // 忽略状态文件读取异常，继续回退到 DevToolsActivePort
    }
  }

  let targetPort;
  let pages;
  try {
    targetPort = readPort(portFile, { port: effectivePort });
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

  const orderedResults = [];
  const orderedFailures = [];
  await mapWithConcurrency(pages, 4, async (page, index) => {
    const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
    try {
      await session.connect();
      const summary = await session.evaluate(REMOVE_EXPRESSION);
      orderedResults[index] = {
        id: page.id,
        title: page.title || '',
        summary,
      };
    } catch (err) {
      // 单个页面清理失败时继续处理其余页面
      orderedFailures[index] = { id: page.id, title: page.title || '', error: err.message };
      logger.warn(`[冬雪莲] 清理页面失败（${page.title || page.id}）：${err.message}`);
    } finally {
      await session.close().catch(() => {});
    }
  });
  const results = orderedResults.filter(Boolean);
  const failures = orderedFailures.filter(Boolean);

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
