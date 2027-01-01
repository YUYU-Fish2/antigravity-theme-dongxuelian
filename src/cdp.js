import { createI18nController, restoreI18nDom } from './i18n.js';
import { createSnowController } from './snow.js';
import { isAntigravityAppUrl } from './cdp-client.js';

export {
  CdpSession,
  fetchBrowserWsUrl,
  getPortFilePath,
  isAntigravityAppUrl,
  listPages,
  readBrowserEndpoint,
  readPort,
  validatePort,
} from './cdp-client.js';

/**
 * 在编译期安全剥离注入 CSS 的注释与冗余空白，保留字符串字面量、`calc(...)` 空格与后代选择器空格。
 * @param {string} css
 * @returns {string}
 */
export function compactInjectCss(css) {
  const parts = [];
  let i = 0;
  let runStart = 0;
  let pendingSpace = false;
  let lastChar = '';
  const len = css.length;

  const flushRun = (end) => {
    if (end > runStart) {
      const chunk = css.slice(runStart, end);
      parts.push(chunk);
      lastChar = chunk[chunk.length - 1];
    }
    runStart = end;
  };

  const emitSpaceIfNeeded = () => {
    if (pendingSpace) {
      if (lastChar && lastChar !== '{' && lastChar !== '}' && lastChar !== ';' && lastChar !== ',') {
        parts.push(' ');
        lastChar = ' ';
      }
      pendingSpace = false;
    }
  };

  while (i < len) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      flushRun(i);
      const closeIdx = css.indexOf('*/', i + 2);
      i = closeIdx === -1 ? len : closeIdx + 2;
      runStart = i;
      pendingSpace = parts.length > 0;
      continue;
    }
    if (ch === '"' || ch === "'") {
      flushRun(i);
      emitSpaceIfNeeded();
      // 借助原生 indexOf 快速跨越长 Base64 Data URI 字面量，避免逐字符扫描
      let end = i + 1;
      while (end < len) {
        const qIdx = css.indexOf(ch, end);
        if (qIdx === -1) {
          end = len;
          break;
        }
        let backslashes = 0;
        let k = qIdx - 1;
        while (k >= end && css[k] === '\\') {
          backslashes += 1;
          k -= 1;
        }
        end = qIdx + 1;
        if ((backslashes & 1) === 0) {
          break;
        }
      }
      const strChunk = css.slice(i, end);
      parts.push(strChunk);
      lastChar = strChunk[strChunk.length - 1];
      i = end;
      runStart = i;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      flushRun(i);
      pendingSpace = parts.length > 0;
      while (i < len) {
        const c = css[i];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n' || c === '\f') {
          i += 1;
        } else {
          break;
        }
      }
      runStart = i;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === ';' || ch === ',') {
      flushRun(i);
      pendingSpace = false;
      if (ch === '}' && lastChar === ';' && parts.length > 0) {
        const tail = parts[parts.length - 1];
        if (tail.length === 1) {
          parts.pop();
        } else {
          parts[parts.length - 1] = tail.slice(0, -1);
        }
        const prev = parts.length > 0 ? parts[parts.length - 1] : '';
        lastChar = prev ? prev[prev.length - 1] : '';
      }
      parts.push(ch);
      lastChar = ch;
      i += 1;
      runStart = i;
      continue;
    }
    if (pendingSpace) {
      emitSpaceIfNeeded();
      runStart = i;
    }
    i += 1;
  }
  flushRun(len);
  return parts.join('');
}

/**
 * 剥离注入函数源码中的前导缩进、空行与独立 `//` 注释行，保留换行避免 ASI 与行尾注释冲突。
 * @param {string} source
 * @returns {string}
 */
export function compactInjectJs(source) {
  const lines = String(source).split(/\r?\n/);
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    kept.push(trimmed);
  }
  return kept.join('\n');
}

/**
 * 在浏览器页面上下文中清理冬雪莲主题 DOM 标记、样式与汉化痕迹（零外部闭包依赖）。
 * @param {string} styleId
 * @param {Function} restoreDomFn
 */
function cleanupDxlDom(styleId, restoreDomFn) {
  if (window.__dxlEnterTimer) {
    try {
      clearTimeout(window.__dxlEnterTimer);
    } catch {
      // 忽略清理计时器异常
    }
    delete window.__dxlEnterTimer;
  }
  document.getElementById(styleId)?.remove();
  for (const key of ['theme', 'shift', 'snow', 'entering', 'entered', 'art-ready', 'art-fade']) {
    document.documentElement?.removeAttribute('data-dxl-' + key);
  }
  for (const el of document.querySelectorAll('[data-dxl-stage]')) {
    el.removeAttribute('data-dxl-stage');
  }
  for (const el of document.querySelectorAll('[data-dxl-reading-track]')) {
    el.removeAttribute('data-dxl-reading-track');
  }
  for (const el of document.querySelectorAll('[data-dxl-avatar]')) {
    el.remove();
  }
  for (const el of document.querySelectorAll('canvas[data-dxl-snow]')) {
    if (el !== document.documentElement) el.remove();
  }
  if (document.body && typeof restoreDomFn === 'function') {
    restoreDomFn(document.body);
  }
}

/**
 * 构建注入 Antigravity 页面的幂等运行时脚本。
 * 同时兼容 `Runtime.evaluate`（已加载 DOM）与 `Page.addScriptToEvaluateOnNewDocument`（document-start）。
 * @param {string} css
 * @param {object} [options]
 * @param {string} [options.avatarDataUri]
 * @param {boolean} [options.avatar]
 * @param {boolean} [options.shift]
 * @param {boolean} [options.i18n]
 * @param {Record<string, string>|null} [options.i18nDict]
 * @param {string} [options.version]
 * @returns {string}
 */
export function buildInjectScript(
  css,
  {
    enableTheme = true,
    i18nOnly = false,
    avatarDataUri = '',
    avatar = true,
    shift = true,
    i18n = false,
    i18nDict = null,
    snow = true,
    version = '0.1.0',
  } = {},
) {
  const themeEnabled = Boolean(enableTheme) && !Boolean(i18nOnly);
  const enableI18n = Boolean(i18n || i18nOnly);
  if (themeEnabled && (typeof css !== 'string' || !css.trim())) {
    throw new Error('CSS 内容不能为空');
  }
  if (!themeEnabled && !enableI18n) {
    throw new Error('关闭主题注入时必须启用 i18n');
  }
  const enableSnow = themeEnabled && Boolean(snow);
  const config = {
    styleId: 'dxl-antigravity-theme',
    enableTheme: themeEnabled,
    cssText: themeEnabled ? compactInjectCss(css) : '',
    avatarUri: themeEnabled && avatar && avatarDataUri ? avatarDataUri : '',
    enableAvatar: Boolean(themeEnabled && avatar && avatarDataUri),
    enableShift: Boolean(themeEnabled && shift),
    enableI18n,
    enableSnow,
    i18nDict: enableI18n && i18nDict && typeof i18nDict === 'object' ? i18nDict : {},
    version: String(version || '0.1.0'),
  };

  const prefix = INJECT_PREFIX;
  const i18nHeader = enableI18n ? INJECT_I18N_DECL : 'const createI18nController = null;';
  const snowHeader = enableSnow ? INJECT_SNOW_DECL : 'const createSnowController = null;';
  return `${prefix}\nconst CFG = ${JSON.stringify(config)};\n${i18nHeader}\n${snowHeader}\n${INJECT_SUFFIX_BODY}`;
}

// 三条页面路径共用同一判定。只有卸载可凭旧主题痕迹放宽宿主特征检查。
function hostSkipReason(isCandidate) {
  try {
    if (window.top && window.top !== window) return 'subframe';
  } catch {
    return 'subframe';
  }
  if (!isCandidate(location.href)) return 'foreign-url';
  if (location.protocol === 'vscode-file:' ||
      window.electronNative || window.electronUpdater || window.agyComputerPreview) return;
  const body = document.body;
  if (body && (
    ['theme-standalone', 'theme-light', 'theme-dark'].some(c => body.classList.contains(c)) ||
    document.querySelector('[data-testid="app-logo-menu-trigger"],[data-testid="app-icon-new-conversation-button"],[data-testid="sidebar-navigation-items"],[data-main-content-body],.bg-sidebar')
  )) return;
  return 'non-antigravity-host';
}

const HOST_CHECK = compactInjectJs(`const skipped = (${hostSkipReason})(${isAntigravityAppUrl});`);
const INJECT_PREFIX = compactInjectJs(`(function inject(attempt = 0) {
  ${HOST_CHECK}
  // preload 和前端的宿主标识可能晚于 body 甚至 DOMContentLoaded。每次都重新校验 URL 和宿主。
  if (skipped === 'non-antigravity-host') {
    if (!attempt && document.readyState === 'loading') {
      return new Promise(done => document.addEventListener('DOMContentLoaded', done, { once: true })).then(() => inject(1));
    }
    if (!attempt && document.readyState === 'interactive') attempt = 1;
    if (attempt && attempt <= 4) {
      return new Promise(done => setTimeout(done, 40 * 3 ** (attempt - 1))).then(() => inject(attempt + 1));
    }
  }
  if (skipped) return { injected: false, skipped };`);

/**
 * 构建首屏极速骨架注入脚本（仅含纯 CSS 色彩令牌与底色规则，不含 Base64 大图与汉化），
 * 供两阶段启动在完整载荷就绪前先以最小体积上色并触发一次性柔滑入场过渡。
 * @param {string} fastCss
 * @param {object} [options]
 * @param {boolean} [options.shift]
 * @param {string} [options.version]
 * @returns {string}
 */
export function buildFastPaintScript(fastCss, { shift = true, snow = true, version = '0.1.0' } = {}) {
  if (typeof fastCss !== 'string' || !fastCss.trim()) {
    return '';
  }
  const config = {
    styleId: 'dxl-antigravity-theme',
    cssText: compactInjectCss(fastCss),
    enableShift: Boolean(shift),
    enableSnow: Boolean(snow),
    version: String(version || '0.1.0'),
  };
  return `${INJECT_PREFIX}\nconst FCFG = ${JSON.stringify(config)};\n${FAST_PAINT_SUFFIX}`;
}

const FAST_PAINT_SUFFIX = compactInjectJs(`const existing = document.getElementById(FCFG.styleId);
  if (existing && existing.getAttribute('data-dxl-css-sig')) {
    return { fastPainted: false, skipped: 'already-full' };
  }
  const html = document.documentElement;
  if (html) {
    html.setAttribute('data-dxl-theme', FCFG.version);
    if (FCFG.enableShift) {
      html.removeAttribute('data-dxl-shift');
    } else {
      html.setAttribute('data-dxl-shift', 'off');
    }
    if (FCFG.enableSnow) {
      html.removeAttribute('data-dxl-snow');
    } else {
      html.setAttribute('data-dxl-snow', 'off');
    }
    const reduced =
      typeof window === 'object' &&
      window &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!reduced && !html.hasAttribute('data-dxl-entered')) {
      html.setAttribute('data-dxl-entered', 'true');
      html.setAttribute('data-dxl-entering', 'true');
      if (typeof setTimeout === 'function') {
        if (window.__dxlEnterTimer) {
          try { clearTimeout(window.__dxlEnterTimer); } catch {}
        }
        window.__dxlEnterTimer = setTimeout(() => {
          delete window.__dxlEnterTimer;
          if (document.documentElement) {
            document.documentElement.removeAttribute('data-dxl-entering');
          }
        }, 240);
      }
    }
  }
  const parent = document.head || document.documentElement;
  if (parent) {
    let styleEl = existing;
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = FCFG.styleId;
      styleEl.setAttribute('data-dxl-fast', 'true');
      styleEl.textContent = FCFG.cssText;
      parent.appendChild(styleEl);
    } else if (styleEl.textContent !== FCFG.cssText) {
      styleEl.setAttribute('data-dxl-fast', 'true');
      styleEl.textContent = FCFG.cssText;
    }
  }
  return { fastPainted: true, version: FCFG.version };
})();`);

const INJECT_SUFFIX_BODY = compactInjectJs(`const cleanupDxlDom = ${compactInjectJs(cleanupDxlDom.toString())};
  const restoreI18nDom = ${compactInjectJs(restoreI18nDom.toString())};

  if (CFG.enableTheme && typeof window.__dxlCleanup === 'function') {
    try {
      window.__dxlCleanup({ preserveEntered: true });
    } catch {
      // 忽略旧清理句柄异常
    }
  } else if (!CFG.enableTheme && window.__dxlMode === 'i18n-only' && typeof window.__dxlCleanup === 'function') {
    try {
      window.__dxlCleanup();
    } catch {
      // 忽略旧纯汉化清理句柄异常
    }
  }

  let observer = null;
  let observedTarget = null;
  let rootObserver = null;
  let i18nCtrl = CFG.enableI18n ? createI18nController(CFG.i18nDict, CFG.version, restoreI18nDom) : null;
  let snowCtrl = CFG.enableTheme && CFG.enableSnow && typeof createSnowController === 'function' ? createSnowController() : null;
  let restoredI18nBody = null;
  let i18nYielded = false;
  CFG.i18nDict = null;
  let cssHash = 2166136261;
  for (let i = 0; i < CFG.cssText.length; i++) {
    cssHash ^= CFG.cssText.charCodeAt(i);
    cssHash = Math.imul(cssHash, 16777619);
  }
  const cssSig = CFG.version + ':' + CFG.cssText.length + ':' + (cssHash >>> 0).toString(16);
  const readingUriMatch = CFG.cssText.match(/--dxl-reading-image\\s*:\\s*url\\((["']?)(data:image\\/[^"')]+)\\1\\)/);
  let readingUri = readingUriMatch ? readingUriMatch[2] : '';
  let cachedStage = null;
  let cachedAvatar = null;
  let rafId = 0;
  let rafPending = false;
  let mutating = false;
  let domListenerAttached = false;
  let enterTimer = 0;
  let artRevealGen = 0;
  let artDecodeInFlight = false;
  let artFallbackTimer = 0;
  let artFadeTimer = 0;
  let avatarRevealGen = 0;
  let avatarFallbackTimer = 0;
  let avatarFadeTimer = 0;

  const isLightTheme = () => Boolean(document.body && document.body.classList.contains('theme-light'));
  const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const isOfficialChineseActive = () => {
    const lang = String(
      document.documentElement?.getAttribute?.('lang') || document.documentElement?.lang || '',
    )
      .trim()
      .toLowerCase();
    return lang === 'zh' || lang.startsWith('zh-');
  };

  const clearEntranceTimer = () => {
    if (enterTimer) {
      clearTimeout(enterTimer);
      enterTimer = 0;
    }
    if (window.__dxlEnterTimer) {
      clearTimeout(window.__dxlEnterTimer);
      delete window.__dxlEnterTimer;
    }
  };

  const clearArtTimers = () => {
    if (artFallbackTimer) {
      clearTimeout(artFallbackTimer);
      artFallbackTimer = 0;
    }
    if (artFadeTimer) {
      clearTimeout(artFadeTimer);
      artFadeTimer = 0;
    }
  };

  const clearAvatarTimers = () => {
    if (avatarFallbackTimer) {
      clearTimeout(avatarFallbackTimer);
      avatarFallbackTimer = 0;
    }
    if (avatarFadeTimer) {
      clearTimeout(avatarFadeTimer);
      avatarFadeTimer = 0;
    }
  };

  const ensureEntranceTransition = () => {
    const html = document.documentElement;
    if (!html || prefersReducedMotion()) return;
    const enteringNow = html.getAttribute('data-dxl-entering') === 'true';
    const alreadyEntered = html.getAttribute('data-dxl-entered') === 'true';
    if (alreadyEntered && !enteringNow) return;
    html.setAttribute('data-dxl-entered', 'true');
    if (!enteringNow) {
      html.setAttribute('data-dxl-entering', 'true');
    }
    if (typeof setTimeout === 'function' && !enterTimer) {
      clearEntranceTimer();
      enterTimer = setTimeout(() => {
        enterTimer = 0;
        if (document.documentElement) {
          document.documentElement.removeAttribute('data-dxl-entering');
        }
      }, 240);
    }
  };

  const ensureReadingArtReveal = () => {
    const html = document.documentElement;
    if (!html) return;
    if (!isLightTheme()) {
      artRevealGen += 1;
      artDecodeInFlight = false;
      clearArtTimers();
      html.removeAttribute('data-dxl-art-ready');
      html.removeAttribute('data-dxl-art-fade');
      return;
    }
    if (html.getAttribute('data-dxl-art-ready') === 'true' || artDecodeInFlight) {
      return;
    }
    const ImageCtor = window.Image;
    if (!readingUri || !ImageCtor || prefersReducedMotion()) {
      html.removeAttribute('data-dxl-art-fade');
      html.setAttribute('data-dxl-art-ready', 'true');
      return;
    }
    html.setAttribute('data-dxl-art-ready', 'false');
    artDecodeInFlight = true;
    const gen = ++artRevealGen;
    let settled = false;
    const reveal = () => {
      if (settled || gen !== artRevealGen) return;
      settled = true;
      artDecodeInFlight = false;
      readingUri = '';
      clearArtTimers();
      const rootEl = document.documentElement;
      if (!rootEl) return;
      if (!isLightTheme()) {
        rootEl.removeAttribute('data-dxl-art-ready');
        rootEl.removeAttribute('data-dxl-art-fade');
        return;
      }
      rootEl.setAttribute('data-dxl-art-fade', 'true');
      rootEl.setAttribute('data-dxl-art-ready', 'true');
      if (typeof setTimeout === 'function') {
        artFadeTimer = setTimeout(() => {
          artFadeTimer = 0;
          if (gen === artRevealGen && document.documentElement) {
            document.documentElement.removeAttribute('data-dxl-art-fade');
          }
        }, 260);
      }
    };
    if (typeof setTimeout === 'function') {
      artFallbackTimer = setTimeout(reveal, 300);
    }
    try {
      const img = new ImageCtor();
      img.src = readingUri;
      if (typeof img.decode === 'function') {
        img.decode().then(reveal, reveal);
      } else {
        img.onload = reveal;
        img.onerror = reveal;
      }
    } catch {
      reveal();
    }
  };

  const ensureStyle = () => {
    const parent = document.head || document.documentElement;
    if (!parent) return;
    let styleEl = document.getElementById(CFG.styleId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = CFG.styleId;
      styleEl.textContent = CFG.cssText;
      styleEl.setAttribute('data-dxl-css-sig', cssSig);
      parent.appendChild(styleEl);
      return;
    }
    if (document.head && styleEl.parentElement !== document.head) {
      document.head.appendChild(styleEl);
    }
    if (styleEl.getAttribute('data-dxl-css-sig') !== cssSig) {
      if (styleEl.textContent !== CFG.cssText) {
        styleEl.textContent = CFG.cssText;
      }
      styleEl.removeAttribute('data-dxl-fast');
      styleEl.setAttribute('data-dxl-css-sig', cssSig);
    }
  };

  const syncHtmlAttributes = () => {
    const html = document.documentElement;
    if (!html) return;
    html.setAttribute('data-dxl-theme', CFG.version);
    if (CFG.enableShift) {
      html.removeAttribute('data-dxl-shift');
    } else {
      html.setAttribute('data-dxl-shift', 'off');
    }
    if (CFG.enableSnow) {
      html.removeAttribute('data-dxl-snow');
    } else {
      html.setAttribute('data-dxl-snow', 'off');
    }
  };

  const isExcludedRegion = (el) => {
    if (!el || el === document.body || el === document.documentElement) return true;
    if (el.id === 'root') return true;
    return Boolean(
      el.closest('.bg-sidebar') ||
      el.closest('[role="dialog"]') ||
      el.closest('[aria-modal="true"]') ||
      el.closest('[data-testid="conversation-row-sidebar"]') ||
      el.closest('[data-testid="aux-pane-floating-composer-host"]') ||
      el.closest('[data-side-panel-focus-scope="true"]')
    );
  };

  const hasConversationContent = (el) => Boolean(
    el &&
    (el.querySelector('#antigravity\\\\.agentSidePanelInputBox') ||
      el.querySelector('[data-testid="conversation-view"]') ||
      el.querySelector('[data-testid="home-greeting"]') ||
      el.querySelector('.agy-home') ||
      el.querySelector('[data-testid="send-button"]') ||
      el.querySelector('[data-testid="user-input-step"]') ||
      el.querySelector('[data-testid="agent-response"]') ||
      el.querySelector('[data-testid="planner-response-text"]'))
  );

  const findConversationStage = () => {
    const mainBody = document.querySelector('[data-main-content-body="true"]');
    if (mainBody && !isExcludedRegion(mainBody) && hasConversationContent(mainBody)) {
      const innerContainer = mainBody.querySelector(':scope > .flex-1.min-h-0');
      if (innerContainer && !isExcludedRegion(innerContainer) && hasConversationContent(innerContainer)) {
        return innerContainer;
      }
      return mainBody;
    }

    const overviewHost =
      document.querySelector('[data-testid="overview-panel-host"]') ||
      document.querySelector('.agy-home');
    if (overviewHost && !isExcludedRegion(overviewHost) && hasConversationContent(overviewHost)) {
      return overviewHost;
    }

    const candidates = document.querySelectorAll('.outline-none[style*="container-type"] > div:first-child');
    for (const candidate of candidates) {
      const cls = typeof candidate.className === 'string' ? candidate.className : '';
      if (!cls.includes('mx-auto') && !isExcludedRegion(candidate) && hasConversationContent(candidate)) {
        return candidate;
      }
    }

    const anchor =
      document.getElementById('antigravity.agentSidePanelInputBox') ||
      document.querySelector('[data-testid="home-greeting"]') ||
      document.querySelector('[data-testid="planner-response-text"]') ||
      document.querySelector('[data-testid="user-input-step"]') ||
      document.querySelector('[data-testid="send-button"]');

    if (!anchor) return null;

    let current = anchor.parentElement;
    let best = null;
    while (current && current !== document.body && current !== document.documentElement) {
      if (current.id === 'root') break;
      if (!isExcludedRegion(current) && !current.querySelector('.bg-sidebar')) {
        const styleAttr = current.getAttribute('style') || '';
        const cls = typeof current.className === 'string' ? current.className : '';
        if (
          !cls.includes('mx-auto') &&
          (styleAttr.includes('container-type') ||
            cls.includes('overflow-y-auto') ||
            cls.includes('flex-col'))
        ) {
          best = current;
          if (current.parentElement?.classList?.contains('outline-none')) {
            return current;
          }
        }
      }
      current = current.parentElement;
    }
    return best;
  };

  const syncConversationMarkers = () => {
    const active = isLightTheme();
    const targetStage = active ? findConversationStage() : null;
    cachedStage = targetStage;

    for (const el of document.querySelectorAll('[data-dxl-stage]')) {
      if (el !== targetStage) {
        el.removeAttribute('data-dxl-stage');
      }
    }

    const desiredTracks = new Set();
    if (targetStage) {
      if (targetStage.getAttribute('data-dxl-stage') !== 'conversation') {
        targetStage.setAttribute('data-dxl-stage', 'conversation');
      }
      const trackHooks = targetStage.querySelectorAll(
        '[data-testid="user-input-step"], [data-testid="agent-response"], [data-testid="planner-response-text"], [data-testid="home-greeting"], #antigravity\\\\.agentSidePanelInputBox'
      );
      for (const hook of trackHooks) {
        let node = hook;
        while (node && node !== targetStage) {
          const parent = node.parentElement;
          const cls = typeof node.className === 'string' ? node.className : '';
          const parentCls = typeof parent?.className === 'string' ? parent.className : '';
          const isTrackContainer =
            cls.includes('mx-auto') ||
            cls.includes('max-w-') ||
            (node === hook && hook.getAttribute('data-testid') === 'home-greeting') ||
            (parentCls.includes('items-center') && !cls.includes('flex-1 min-h-0') && !cls.includes('overflow-y-auto')) ||
            parent === targetStage;
          if (!isExcludedRegion(node) && isTrackContainer) {
            desiredTracks.add(node);
            break;
          }
          node = parent;
        }
      }
    }

    for (const el of document.querySelectorAll('[data-dxl-reading-track]')) {
      if (!desiredTracks.has(el)) {
        el.removeAttribute('data-dxl-reading-track');
      }
    }
    for (const track of desiredTracks) {
      if (track !== targetStage && track.getAttribute('data-dxl-reading-track') !== 'true') {
        track.setAttribute('data-dxl-reading-track', 'true');
      }
    }
  };

  const AVATAR_HOST_SELS = '[data-testid="app-logo-menu-trigger"],[data-testid="app-icon-new-conversation-button"]';
  const syncSidebarAvatar = () => {
    const showAvatar = CFG.enableAvatar && isLightTheme();
    let headerHost = null;
    if (showAvatar) {
      for (const selector of AVATAR_HOST_SELS.split(',')) {
        headerHost = Array.from(document.querySelectorAll(selector)).find(
          node => !node.closest('[role="dialog"], [aria-modal="true"]'),
        );
        if (headerHost) break;
      }
    }
    if (showAvatar && !headerHost) {
      const sidebar =
        document.querySelector('[data-testid="sidebar-split"] .bg-sidebar.flex-col') ||
        document.querySelector('.bg-sidebar.flex-col') ||
        document.querySelector('.bg-sidebar');
      if (sidebar) {
        headerHost =
          sidebar.querySelector('[data-testid="sidebar-header"]') ||
          Array.from(sidebar.children).find(node => !node.hasAttribute('data-dxl-avatar')) ||
          sidebar;
      }
    }
    for (const node of document.querySelectorAll('[data-dxl-avatar]')) {
      if (node !== cachedAvatar) node.remove();
    }
    if (!headerHost) {
      if (cachedAvatar) cachedAvatar.remove();
      cachedAvatar = null;
      avatarRevealGen += 1;
      clearAvatarTimers();
      return;
    }
    if (cachedAvatar) {
      if (headerHost.firstElementChild !== cachedAvatar) headerHost.prepend(cachedAvatar);
      if (!avatarFallbackTimer && cachedAvatar.getAttribute('data-dxl-avatar-ready') === 'false') {
        cachedAvatar.setAttribute('data-dxl-avatar-ready', 'true');
      }
      return;
    }

    const badge = document.createElement('span');
    badge.setAttribute('data-dxl-avatar', 'true');
    badge.setAttribute('title', '冬雪莲主题（浅色模式）');

    const img = document.createElement('img');
    img.src = CFG.avatarUri;
    img.alt = '冬雪莲头像';
    img.width = 24;
    img.height = 24;
    img.draggable = false;

    badge.appendChild(img);
    headerHost.prepend(badge);
    cachedAvatar = badge;
    if (typeof img.decode === 'function' && !prefersReducedMotion()) {
      clearAvatarTimers();
      const gen = ++avatarRevealGen;
      let avatarSettled = false;
      badge.setAttribute('data-dxl-avatar-ready', 'false');
      const revealAvatar = () => {
        if (avatarSettled || gen !== avatarRevealGen) return;
        avatarSettled = true;
        clearAvatarTimers();
        if (!badge.isConnected) {
          badge.setAttribute('data-dxl-avatar-ready', 'true');
          return;
        }
        badge.setAttribute('data-dxl-avatar-fade', 'true');
        badge.setAttribute('data-dxl-avatar-ready', 'true');
        if (typeof setTimeout === 'function') {
          avatarFadeTimer = setTimeout(() => {
            avatarFadeTimer = 0;
            if (gen === avatarRevealGen && badge.isConnected) {
              badge.removeAttribute('data-dxl-avatar-fade');
            }
          }, 220);
        }
      };
      if (typeof setTimeout === 'function') {
        avatarFallbackTimer = setTimeout(revealAvatar, 220);
      }
      try {
        img.decode().then(revealAvatar, revealAvatar);
      } catch {
        revealAvatar();
      }
    }
  };

  const syncSnow = () => {
    if (snowCtrl) {
      snowCtrl.sync({ stageEl: cachedStage });
    } else {
      for (const el of document.querySelectorAll('canvas[data-dxl-snow]')) {
        if (el !== document.documentElement) el.remove();
      }
    }
  };

  const relinquishI18nMarks = (root) => {
    if (!root || typeof document === 'undefined') return;
    const origTextMap =
      typeof window !== 'undefined' && window.__dxlOrigTextMap instanceof WeakMap
        ? window.__dxlOrigTextMap
        : null;
    try {
      if (origTextMap && typeof document.createTreeWalker === 'function') {
        const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
        const walker = document.createTreeWalker(root, showText);
        while (walker.nextNode()) {
          origTextMap.delete(walker.currentNode);
        }
      }
      const attrNames = ['title', 'placeholder', 'aria-label'];
      const selector = attrNames
        .flatMap((attr) => ['[data-dxl-orig-' + attr + ']', '[data-dxl-orig-' + attr + '-last]'])
        .join(', ');
      if (typeof root.querySelectorAll === 'function') {
        for (const el of root.querySelectorAll(selector)) {
          for (const attr of attrNames) {
            el.removeAttribute('data-dxl-orig-' + attr);
            el.removeAttribute('data-dxl-orig-' + attr + '-last');
            delete el['__dxl_attr_ver_' + attr];
          }
        }
      }
    } catch {
      // 忽略释放离线汉化所有权标记时的异常
    }
  };

  const yieldI18nToOfficial = () => {
    if (!i18nCtrl || i18nYielded) return;
    // 官方中文接管时立即停止离线扫描与观察器，并释放所有权标记，绝不将官方译文还原回英文
    i18nCtrl.stop({ restore: false });
    if (document.body) relinquishI18nMarks(document.body);
    i18nYielded = true;
  };

  const syncI18n = () => {
    if (i18nCtrl) {
      if (!CFG.enableTheme && isOfficialChineseActive()) {
        yieldI18nToOfficial();
        return;
      }
      i18nYielded = false;
      i18nCtrl.ensureStarted();
    } else if (document.body && restoredI18nBody !== document.body) {
      restoredI18nBody = document.body;
      restoreI18nDom(document.body);
    }
  };

  const applyAll = () => {
    if (mutating) return;
    mutating = true;
    try {
      if (CFG.enableTheme) {
        ensureEntranceTransition();
        ensureStyle();
        syncHtmlAttributes();
        ensureReadingArtReveal();
        syncConversationMarkers();
        syncSnow();
        syncSidebarAvatar();
      }
      syncI18n();
    } finally {
      mutating = false;
    }
  };

  const scheduleApply = () => {
    if (rafPending) return;
    rafPending = true;
    const raf = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame
      : (cb) => setTimeout(cb, 16);
    const id = raf(() => {
      rafPending = false;
      rafId = 0;
      applyAll();
    });
    if (rafPending) {
      rafId = id;
    }
  };

  const shouldScheduleForMutations = (mutations) => {
    if (!Array.isArray(mutations) || mutations.length === 0) return true;
    let stableTheme = null;
    const isStableTheme = () => {
      if (stableTheme === null) {
        stableTheme = Boolean(
          isLightTheme() &&
            cachedStage &&
            cachedStage.isConnected &&
            (!CFG.enableAvatar || (cachedAvatar && cachedAvatar.isConnected)) &&
            (!snowCtrl || snowCtrl.isHealthy()),
        );
      }
      return stableTheme;
    };
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (!m) continue;
      if (m.type === 'attributes') {
        const t = m.target, a = m.attributeName;
        if (
          t === document.body ||
          a === 'data-browser-hole' ||
          a === 'data-has-browser-hole' ||
          a === 'data-has-drawer-browser-hole' ||
          a === 'contenteditable' ||
          (CFG.enableAvatar &&
            t?.nodeType === 1 &&
            ((a === 'data-testid' && (cachedAvatar?.parentElement === t || t.matches?.(AVATAR_HOST_SELS))) ||
              ((a === 'role' || a === 'aria-modal') && (t.contains?.(cachedAvatar) || t.querySelector?.(AVATAR_HOST_SELS)))))
        ) {
          return true;
        }
        continue;
      }
      if (m.type === 'childList') {
        if (
          m.target &&
          m.target.nodeType === 1 &&
          m.target.closest &&
          m.target.closest('[data-dxl-reading-track="true"]') &&
          isStableTheme()
        ) {
          continue;
        }
        return true;
      }
      return true;
    }
    return false;
  };

  const restoreAddedNodesIfI18nOff = (mutations) => {
    if (i18nCtrl || !Array.isArray(mutations)) return;
    for (let i = 0; i < mutations.length; i++) {
      const m = mutations[i];
      if (!m || m.type !== 'childList' || !m.addedNodes || m.addedNodes.length === 0) continue;
      for (let j = 0; j < m.addedNodes.length; j++) {
        const node = m.addedNodes[j];
        if (!node) continue;
        if (node.nodeType === 1) {
          restoreI18nDom(node);
        } else if (node.nodeType === 3 && node.parentElement) {
          restoreI18nDom(node.parentElement);
        }
      }
    }
  };

  const ensureObserver = () => {
    const target = document.body || document.documentElement;
    if (!target || typeof MutationObserver !== 'function') return;
    if (CFG.enableTheme) {
      if (observer && observedTarget !== target) {
        observer.disconnect();
        observer = null;
        observedTarget = null;
      }
      if (!observer) {
        observer = new MutationObserver((mutations) => {
          if (mutating) return;
          restoreAddedNodesIfI18nOff(mutations);
          if (shouldScheduleForMutations(mutations)) {
            scheduleApply();
          }
        });
        observer.observe(target, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['class', 'data-testid', 'role', 'aria-modal', 'data-browser-hole', 'data-has-browser-hole', 'data-has-drawer-browser-hole', 'contenteditable'],
        });
        observedTarget = target;
      }
    }
    if (!rootObserver && document.documentElement) {
      rootObserver = new MutationObserver((mutations) => {
        if (mutating) return;
        const langChanged =
          !CFG.enableTheme &&
          Array.isArray(mutations) &&
          mutations.some((m) => m && m.type === 'attributes' && m.attributeName === 'lang');
        let needSchedule = false;
        if (document.body && document.body !== observedTarget) {
          if (CFG.enableTheme) ensureObserver();
          else observedTarget = document.body;
          needSchedule = true;
        }
        if (langChanged) {
          if (isOfficialChineseActive()) {
            // 同步立即停译，避免等到下一帧 RAF 才让出
            if (rafPending && rafId) {
              const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
              cancel(rafId);
              rafPending = false;
              rafId = 0;
            }
            yieldI18nToOfficial();
          } else {
            needSchedule = true;
          }
        }
        if (needSchedule) {
          scheduleApply();
        }
      });
      rootObserver.observe(document.documentElement, {
        childList: true,
        attributes: !CFG.enableTheme,
        attributeFilter: !CFG.enableTheme ? ['lang'] : undefined,
      });
      if (!CFG.enableTheme) observedTarget = document.body || null;
    }
  };

  const cleanup = (opts) => {
    const keepEntered = Boolean(
      opts &&
      opts.preserveEntered &&
      document.documentElement &&
      document.documentElement.getAttribute('data-dxl-entered') === 'true',
    );
    if (rafPending && rafId) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancel(rafId);
    }
    rafPending = false;
    rafId = 0;
    artRevealGen += 1;
    artDecodeInFlight = false;
    avatarRevealGen += 1;
    clearEntranceTimer();
    clearArtTimers();
    clearAvatarTimers();
    cachedStage = null;
    if (cachedAvatar) cachedAvatar.remove();
    cachedAvatar = null;
    restoredI18nBody = null;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    observedTarget = null;
    if (rootObserver) {
      rootObserver.disconnect();
      rootObserver = null;
    }
    if (domListenerAttached) {
      document.removeEventListener('DOMContentLoaded', onDomReady);
      domListenerAttached = false;
    }
    if (snowCtrl) {
      snowCtrl.destroy();
      snowCtrl = null;
    }
    if (i18nCtrl) {
      i18nCtrl.stop({ restore: false });
      i18nCtrl = null;
    }
    const wasYielded = i18nYielded;
    i18nYielded = false;
    if (CFG.enableTheme) {
      cleanupDxlDom(CFG.styleId, restoreI18nDom);
      if (keepEntered && document.documentElement) {
        document.documentElement.setAttribute('data-dxl-entered', 'true');
      }
    } else if (document.body && !wasYielded) {
      // 纯汉化模式清理绝不触碰主题样式/属性/舞台/头像/雪花，仅还原自身离线翻译
      restoreI18nDom(document.body);
    }
    if (window.__dxlCleanup === cleanup) {
      delete window.__dxlCleanup;
      delete window.__dxlMode;
    }
  };

  const onDomReady = () => {
    applyAll();
    ensureObserver();
  };

  window.__dxlCleanup = cleanup;
  window.__dxlMode = CFG.enableTheme ? 'theme' : 'i18n-only';
  applyAll();
  ensureObserver();
  if (document.readyState === 'loading') {
    domListenerAttached = true;
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  }

  const conflicts = [];
  if (CFG.enableTheme && document.getElementById('ag-custom-fonts')) {
    conflicts.push('chuanban-antigravity-theme-patch');
  }

  return {
    injected: true,
    mode: CFG.enableTheme ? 'theme' : 'i18n-only',
    version: CFG.version,
    lightMode: isLightTheme(),
    hasStage: Boolean(document.querySelector('[data-dxl-stage="conversation"]')),
    hasAvatar: Boolean(document.querySelector('[data-dxl-avatar="true"]')),
    hasSnow: Boolean(CFG.enableTheme && CFG.enableSnow && document.querySelector('canvas[data-dxl-snow="stage"]')),
    hasI18n: CFG.enableI18n,
    i18nYielded,
    conflicts,
  };
})();`);

const INJECT_I18N_DECL = compactInjectJs(`const createI18nController = ${compactInjectJs(createI18nController.toString())};`);
const INJECT_SNOW_DECL = compactInjectJs(`const createSnowController = ${compactInjectJs(createSnowController.toString())};`);

/**
 * 卸载脚本表达式：清理样式节点、观察器、舞台属性、侧边栏头像、微雪霜晶与界面汉化痕迹。
 */
export const REMOVE_EXPRESSION = compactInjectJs(`(() => {
  ${HOST_CHECK}
  const hasTraces = () => {
    if (window.__dxlCleanup || document.getElementById('dxl-antigravity-theme')) return true;
    if (!document.documentElement) return false;
    const walker = document.createTreeWalker(document.documentElement, 1);
    do {
      if (walker.currentNode.getAttributeNames().some(name => name.startsWith('data-dxl-'))) return true;
    } while (walker.nextNode());
    return false;
  };
  if (skipped && (skipped !== 'non-antigravity-host' || !hasTraces())) return { removed: false, skipped };
  const cleanupDxlDom = ${compactInjectJs(cleanupDxlDom.toString())};
  const restoreI18nDom = ${compactInjectJs(restoreI18nDom.toString())};
  const isI18nOnly = window.__dxlMode === 'i18n-only';
  const removedI18nAttrs = document.querySelectorAll(
    '[data-dxl-orig-title], [data-dxl-orig-placeholder], [data-dxl-orig-aria-label]',
  ).length;
  if (isI18nOnly) {
    if (typeof window.__dxlCleanup === 'function') {
      try {
        window.__dxlCleanup();
      } catch {
        // 忽略清理回调中的异常并继续兜底清扫
      }
    }
    if (document.body) restoreI18nDom(document.body);
    delete window.__dxlCleanup;
    delete window.__dxlMode;
    return {
      removed: true,
      mode: 'i18n-only',
      removedStyle: 0,
      removedStage: 0,
      removedTrack: 0,
      removedAvatar: 0,
      removedSnow: 0,
      removedI18nAttrs,
    };
  }
  const removedStyle = document.getElementById('dxl-antigravity-theme') ? 1 : 0;
  const removedStage = document.querySelectorAll('[data-dxl-stage]').length;
  const removedTrack = document.querySelectorAll('[data-dxl-reading-track]').length;
  const removedAvatar = document.querySelectorAll('[data-dxl-avatar]').length;
  const removedSnow = document.querySelectorAll('canvas[data-dxl-snow]').length;

  if (typeof window.__dxlCleanup === 'function') {
    try {
      window.__dxlCleanup();
    } catch {
      // 忽略清理回调中的异常并继续兜底清扫
    }
  }
  cleanupDxlDom('dxl-antigravity-theme', restoreI18nDom);
  delete window.__dxlCleanup;
  delete window.__dxlMode;
  return {
    removed: true,
    removedStyle,
    removedStage,
    removedTrack,
    removedAvatar,
    removedSnow,
    removedI18nAttrs,
  };
})();`);
