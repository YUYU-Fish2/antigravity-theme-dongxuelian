import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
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
} from './cdp-client.js';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_I18N_PATH = 'assets/i18n/zh-CN.json';
const DEFAULT_OVERRIDE_PATH = 'user/i18n.override.json';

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
  'src/i18n.js',
  'src/assets.js',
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

export function computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, i18nOverride }) {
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
    resolvedRoot,
    avatar: Boolean(avatar),
    shift: Boolean(shift),
    i18n: Boolean(i18n),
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
 * 单次校验热缓存指纹并读取已编译脚本文本；未命中或损坏时返回 `{ fingerprint, payload: null }` 供上层直接复用于写入。
 * @param {object} params
 * @returns {{ fingerprint: string, payload: { css: string, script: string, version: string, fromCache: true } | null }}
 */
export function readHotPayloadCache({ resolvedRoot, avatar, shift, i18n, i18nOverride, cacheFile }) {
  const fingerprint = computePayloadFingerprint({ resolvedRoot, avatar, shift, i18n, i18nOverride });
  if (!cacheFile || !existsSync(cacheFile)) {
    return { fingerprint, payload: null };
  }
  try {
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8'));
    if (!cached || cached.fingerprint !== fingerprint || typeof cached.version !== 'string') {
      return { fingerprint, payload: null };
    }
    if (typeof cached.scriptFile === 'string' && cached.scriptFile) {
      const scriptPath = join(dirname(cacheFile), basename(cached.scriptFile));
      if (existsSync(scriptPath)) {
        const script = readFileSync(scriptPath, 'utf8');
        if (script) {
          return { fingerprint, payload: { css: '', script, version: cached.version, fromCache: true } };
        }
      }
    } else if (typeof cached.script === 'string') {
      return { fingerprint, payload: { css: '', script: cached.script, version: cached.version, fromCache: true } };
    }
  } catch {
    // 缓存损坏时回退重新编译
  }
  return { fingerprint, payload: null };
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
  { pageLabel = '', logger, deferNewDocument = false } = {},
) {
  if (deferNewDocument) {
    const evalResult = await session.evaluate(script);
    warnIfConflicts(evalResult, pageLabel, logger);
    const registerPromise = session
      .send('Page.addScriptToEvaluateOnNewDocument', { source: script })
      .then((registered) => registered?.identifier ?? null)
      .catch(() => null);
    return {
      evalResult,
      scriptId: null,
      registerPromise,
    };
  }

  // 单次 CLI 注入结束后立即关闭连接，需等待两项命令均完成后再返回
  const [evalResult, registered] = await Promise.all([
    session.evaluate(script),
    session.send('Page.addScriptToEvaluateOnNewDocument', {
      source: script,
    }),
  ]);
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
      return out.toLowerCase().includes('"node.exe"') ? 'node' : 'other';
    }
    if (process.platform === 'linux' && existsSync(`/proc/${pid}/comm`)) {
      const comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim().toLowerCase();
      return comm.startsWith('node') ? 'node' : 'other';
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    return basename(out.trim()).toLowerCase().startsWith('node') ? 'node' : 'other';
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
    unlinkQuietly(pidFile);
    return null;
  }
  if (status === 'unknown' && !assumeOnUnknown) {
    return null;
  }
  return parsedPid;
}

export function tryStopWatcherByPidFile(pidFile, logger) {
  // 发送终止信号前必须确认是 Node 进程：无法确认时宁可不杀，避免误伤复用 PID 的其他程序
  const pid = readLiveWatcherPid(pidFile, { assumeOnUnknown: false });
  if (!pid) {
    if (existsSync(pidFile)) {
      logger?.warn?.('[冬雪莲] 无法确认 .watch.pid 记录的进程身份，已跳过停止操作。');
    }
    return { signaled: false, pid: null };
  }
  let signaled = false;
  // 主动停止前先清理 PID 文件，通知外层 VBScript 守候进程正常退出而不是触发崩溃复活
  unlinkQuietly(pidFile);
  try {
    if (pid !== process.pid) {
      process.kill(pid, 'SIGTERM');
      signaled = true;
      logger?.log?.(`[冬雪莲] 已向监听进程 (PID ${pid}) 发送停止信号。`);
    }
  } catch (err) {
    if (err?.code === 'ESRCH') {
      unlinkQuietly(pidFile);
    }
  }
  return { signaled, pid };
}

export function cleanupExitedPidFile(pidFile, pid) {
  if (!pidFile || !pid || !existsSync(pidFile)) {
    return;
  }
  if (!isProcessAlive(pid)) {
    unlinkQuietly(pidFile);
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

  const compilePayload = async () => {
    // 命中双文件热缓存时直接读取编译产物，跳过加载 i18n/assets/cdp 构建器，降低冷启动耗时与堆占用
    if (payloadCacheFile) {
      const { payload } = readHotPayloadCache({
        resolvedRoot,
        avatar,
        shift,
        i18n,
        i18nOverride,
        cacheFile: payloadCacheFile,
      });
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
      i18nOverride,
      cacheFile: payloadCacheFile,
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
    for (const [pageId, entry] of Array.from(attached.entries())) {
      if (stopped) {
        break;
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
        const registered = await entry.session.send('Page.addScriptToEvaluateOnNewDocument', {
          source: payload.script,
        });
        entry.scriptId = registered?.identifier ?? null;
        await entry.session.evaluate(payload.script);
        entry.payloadVersion = payloadVersion;
        updated += 1;
      } catch (err) {
        logger.warn(`[冬雪莲] 热更新页面 ${pageId} 失败：${err.message}`);
        attached.delete(pageId);
        await entry.session.close().catch(() => {});
      }
    }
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
        if (info?.type === 'page' && isAntigravityAppUrl(info.url) && !attached.has(info.targetId)) {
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
        // 已建立长连接后断开（例如客户端瞬间重启），安排一次单次重连探测，不使用周期轮询
        if (discoveryReady && !stopped) {
          clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!stopped) void syncNow();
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

      const unattached = pages.filter((page) => !attached.has(page.id));
      if (!stopped && unattached.length > 0) {
        let payload = initialPayload;
        initialPayload = null;
        if (!payload) {
          try {
            payload = await compilePayload();
          } catch (err) {
            logger.warn(`[冬雪莲] 运行时载荷编译失败：${err.message}`);
            return needsCatchUp;
          }
        }
        const versionAtInject = payloadVersion;
        const pendingPageIds = new Set();
        await Promise.all(
          unattached.map(async (page) => {
            if (stopped || attached.has(page.id) || pendingPageIds.has(page.id)) {
              return;
            }
            pendingPageIds.add(page.id);
            const session = new CdpSession(page.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs });
            try {
              await session.connect();
              if (stopped) {
                await session.close().catch(() => {});
                return;
              }
              const { scriptId, registerPromise } = await injectPageSession(session, payload.script, {
                pageLabel: page.title || page.id,
                logger,
                deferNewDocument: true,
              });
              if (stopped) {
                await session.close().catch(() => {});
                return;
              }
              session.on('close', () => {
                attached.delete(page.id);
              });
              const entry = {
                session,
                scriptId,
                registerPromise: null,
                title: page.title || '',
                payloadVersion: versionAtInject,
              };
              if (registerPromise) {
                entry.registerPromise = registerPromise.then((id) => {
                  entry.scriptId = id;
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
              await session.close().catch(() => {});
              logger.warn(`[冬雪莲] 注入页面失败（${page.id}）：${err.message}`);
            } finally {
              pendingPageIds.delete(page.id);
            }
          }),
        );
      }
      if (!stopped) {
        await ensureBrowserDiscovery(targetPort, browserWsPath).catch(() => {});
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

    const attach = () => {
      if (stopped || disposed) return;
      const anchor = findAnchor();
      if (!anchor) return;
      if (activeWatcher && activeWatchDir === anchor.watchDir) {
        return;
      }
      closeActive();
      try {
        const watcher = watch(anchor.watchDir, (_eventType, filename) => {
          if (stopped || disposed || activeWatcher !== watcher) return;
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
          logger.warn(`[冬雪莲] 文件监听异常（${anchor.watchDir}）：${err.message}`);
          waitingForDir = true;
          closeActive();
          scheduleAttach(80);
        });
        watcher.on?.('close', () => {
          if (stopped || disposed || activeWatcher !== watcher) return;
          activeWatcher = null;
          activeWatchDir = null;
          waitingForDir = true;
          scheduleAttach(80);
        });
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
        scheduleAttach(150);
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
    for (const entry of attached.values()) {
      await entry.session.close().catch(() => {});
    }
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
