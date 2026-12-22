import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function resolveRootDir(rootDir) {
  if (rootDir instanceof URL) {
    return fileURLToPath(rootDir);
  }
  return rootDir ? String(rootDir) : DEFAULT_ROOT;
}

export const DEFAULT_I18N_RELATIVE_PATH = 'assets/i18n/zh-CN.json';
export const DEFAULT_OVERRIDE_RELATIVE_PATH = 'user/i18n.override.json';

function readJsonFile(filePath, label) {
  let rawText;
  try {
    rawText = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    throw new Error(`读取${label}失败（${filePath}）：${err.message}`);
  }
  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new Error(`解析${label} JSON 失败（${filePath}）：${err.message}`);
  }
}

/**
 * 规范化汉化词典或用户覆盖 JSON，支持顶层扁平映射与 `{ exact: {...} }` 写法。
 * 自动跳过以 `_` 开头的注释字段，仅保留字符串词条。
 * @param {unknown} raw
 * @param {string} [label]
 * @returns {Record<string, string>}
 */
export function normalizeOverrideDict(raw, label = '汉化覆盖词典') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label}必须是 JSON 对象`);
  }
  const hasExact = Object.prototype.hasOwnProperty.call(raw, 'exact');
  let source = raw;
  if (hasExact) {
    if (!raw.exact || typeof raw.exact !== 'object' || Array.isArray(raw.exact)) {
      throw new Error(`${label}中的 exact 字段必须是 JSON 对象`);
    }
    source = raw.exact;
  }
  const clean = Object.create(null);
  for (const [key, val] of Object.entries(source)) {
    if (key.startsWith('_')) continue;
    if (typeof val === 'string') {
      clean[key] = val;
    }
  }
  return clean;
}

/**
 * 加载内置基础简体中文词典并按顺序合并默认用户覆盖（`user/i18n.override.json`）及命令行指定覆盖文件。
 * @param {object} [options]
 * @param {string|URL} [options.rootDir]
 * @param {string} [options.overridePath]
 * @returns {{ dict: Record<string, string>, baseCount: number, overrideCount: number, totalCount: number, overrideFiles: string[] }}
 */
export function loadI18nDictionary({ rootDir = DEFAULT_ROOT, overridePath } = {}) {
  const rootPath = resolveRootDir(rootDir);
  const basePath = join(rootPath, DEFAULT_I18N_RELATIVE_PATH);
  if (!existsSync(basePath)) {
    throw new Error(`未找到内置汉化基础词典：${basePath}`);
  }
  const baseParsed = readJsonFile(basePath, '内置汉化词典');
  const merged = normalizeOverrideDict(baseParsed, '内置汉化词典');
  const baseCount = Object.keys(merged).length;
  if (baseCount === 0) {
    throw new Error(`内置汉化词典不含任何有效字符串词条：${basePath}`);
  }

  const overrideFiles = [];
  let overrideCount = 0;
  const applyOverrideFile = (candidatePath, mustExist, label) => {
    if (!candidatePath) return;
    if (!existsSync(candidatePath)) {
      if (mustExist) {
        throw new Error(`未找到${label}：${candidatePath}`);
      }
      return;
    }
    const parsed = readJsonFile(candidatePath, label);
    const entries = normalizeOverrideDict(parsed, label);
    const count = Object.keys(entries).length;
    Object.assign(merged, entries);
    overrideCount += count;
    overrideFiles.push(candidatePath);
  };

  const defaultOverridePath = join(rootPath, DEFAULT_OVERRIDE_RELATIVE_PATH);
  applyOverrideFile(defaultOverridePath, false, '默认汉化覆盖词典');

  if (typeof overridePath === 'string' && overridePath.trim()) {
    const resolvedOverride = resolve(process.cwd(), overridePath.trim());
    const isSameFile =
      process.platform === 'win32'
        ? resolvedOverride.toLowerCase() === defaultOverridePath.toLowerCase()
        : resolvedOverride === defaultOverridePath;
    if (!isSameFile) {
      applyOverrideFile(resolvedOverride, true, '指定汉化覆盖词典');
    } else if (!existsSync(resolvedOverride)) {
      throw new Error(`未找到指定汉化覆盖词典：${resolvedOverride}`);
    }
  }

  return {
    dict: merged,
    baseCount,
    overrideCount,
    totalCount: Object.keys(merged).length,
    overrideFiles,
  };
}

/**
 * 在页面 DOM 中将已汉化的文本节点与属性安全还原为原始英文，并清理所有 `data-dxl-orig-*` 痕迹。
 * 设计为零外部闭包依赖的独立函数，可同时用于运行时控制器停用与 `REMOVE_EXPRESSION` 卸载兜底。
 * @param {Element} [root]
 * @returns {{ restoredText: number, restoredAttrs: number }}
 */
export function restoreI18nDom(root = typeof document !== 'undefined' ? document.body : null) {
  let restoredText = 0;
  let restoredAttrs = 0;
  if (!root || typeof document === 'undefined') {
    return { restoredText, restoredAttrs };
  }

  const origTextMap =
    typeof window !== 'undefined' && window.__dxlOrigTextMap instanceof WeakMap
      ? window.__dxlOrigTextMap
      : null;

  try {
    if (origTextMap && typeof document.createTreeWalker === 'function') {
      const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
      const walker = document.createTreeWalker(root, showText);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const rec = origTextMap.get(node);
        if (rec) {
          if (node.nodeValue === rec.lastVal) {
            node.nodeValue = rec.origRaw;
            restoredText += 1;
          }
          origTextMap.delete(node);
        }
      }
    }

    const attrNames = ['title', 'placeholder', 'aria-label'];
    const selector = attrNames
      .flatMap((attr) => [`[data-dxl-orig-${attr}]`, `[data-dxl-orig-${attr}-last]`])
      .join(', ');
    const attrEls = [];
    if (root.nodeType === 1 && root.matches && root.matches(selector)) {
      attrEls.push(root);
    }
    if (root.querySelectorAll) {
      const descendants = root.querySelectorAll(selector);
      for (let i = 0; i < descendants.length; i++) {
        attrEls.push(descendants[i]);
      }
    }
    for (let i = 0; i < attrEls.length; i++) {
      const el = attrEls[i];
      for (let j = 0; j < attrNames.length; j++) {
        const attr = attrNames[j];
        const origAttr = `data-dxl-orig-${attr}`;
        const lastAttr = `${origAttr}-last`;
        if (el.hasAttribute(origAttr) || el.hasAttribute(lastAttr)) {
          const savedOrig = el.getAttribute(origAttr);
          const savedLast = el.getAttribute(lastAttr);
          const cur = el.getAttribute(attr);
          if (savedOrig !== null && (savedLast === null || cur === savedLast)) {
            el.setAttribute(attr, savedOrig);
            restoredAttrs += 1;
          }
          el.removeAttribute(origAttr);
          el.removeAttribute(lastAttr);
          delete el[`__dxl_attr_ver_${attr}`];
        }
      }
    }
  } catch {
    // 忽略还原过程中的偶发只读节点或断连 DOM 异常
  }

  return { restoredText, restoredAttrs };
}

/**
 * 浏览器端 UI 汉化运行时控制器工厂（独立自包含，便于通过 `.toString()` 序列化注入）。
 * @param {Record<string, string>} dict
 * @param {string} version
 * @param {Function} restoreDomFn
 */
export function createI18nController(dict, version, restoreDomFn) {
  const VERSION = String(version || '0.1.0');
  const RE_CURLY_APOS = /[\u2018\u2019]/g;
  const DICT_OWN = Object.create(null);
  const DICT_APOS = new Map();
  const DICT_CI = new Map();

  if (dict && typeof dict === 'object') {
    for (const k in dict) {
      if (!Object.prototype.hasOwnProperty.call(dict, k)) continue;
      const v = dict[k];
      if (typeof v !== 'string') continue;
      DICT_OWN[k] = v;
      const kNorm =
        k.indexOf('\u2019') !== -1 || k.indexOf('\u2018') !== -1
          ? k.replace(RE_CURLY_APOS, "'")
          : k;
      if (
        kNorm !== k &&
        !(Object.prototype.hasOwnProperty.call(dict, kNorm) && typeof dict[kNorm] === 'string') &&
        !DICT_APOS.has(kNorm)
      ) {
        DICT_APOS.set(kNorm, v);
      }
      const lk = kNorm.toLowerCase();
      if (
        lk !== kNorm &&
        !(Object.prototype.hasOwnProperty.call(dict, lk) && typeof dict[lk] === 'string') &&
        !DICT_CI.has(lk)
      ) {
        DICT_CI.set(lk, v);
      }
    }
    // 消费完立即置空，避免在渲染进程闭包长期保留双份词典引用
    dict = null;
  }

  const dictLookup = (s) => {
    if (!s) return undefined;
    const exact = DICT_OWN[s];
    if (typeof exact === 'string') return exact;
    const sNorm =
      s.indexOf('\u2019') !== -1 || s.indexOf('\u2018') !== -1
        ? s.replace(RE_CURLY_APOS, "'")
        : s;
    if (sNorm !== s) {
      const exactNorm = DICT_OWN[sNorm];
      if (typeof exactNorm === 'string') return exactNorm;
    }
    const aposAlias = DICT_APOS.get(sNorm);
    if (typeof aposAlias === 'string') return aposAlias;
    const c0 = sNorm.charCodeAt(0);
    if (c0 < 65 || c0 > 90) return undefined;
    const lk = sNorm.toLowerCase();
    const ciOwn = DICT_OWN[lk];
    if (typeof ciOwn === 'string') return ciOwn;
    return DICT_CI.get(lk);
  };

  if (!(window.__dxlOrigTextMap instanceof WeakMap)) {
    window.__dxlOrigTextMap = new WeakMap();
  }
  const origTextMap = window.__dxlOrigTextMap;
  const checkedAttrCache = new WeakMap();
  // 未命中翻译的文本节点增量负向缓存，避免整页重扫时对未变化文本重复执行字典与上百条正则匹配
  const missTextCache = new WeakMap();

  // 保护用户输入、Markdown AI 正文、代码块、终端、编辑器、文件树文件名、分支名、语音转写与批注正文及第三方监测插件不被汉化改写
  const CONTAINER_EXCLUDE_SELECTOR =
    'code, pre, kbd, samp, style, script, noscript, [data-markdown-root], .md-divider-spacing, [data-testid="user-message-content"], .agy-user-bubble, .monaco-editor, .monaco-diff-editor, .xterm, [class*="onyx-key"], .prose, .markdown, [class*="chat-message"], [class*="group/file-title"], [data-testid^="conversation-row-"] a[href^="/c/"], [data-testid^="conversation-row-"] span.truncate, a[data-testid="breadcrumb-segment"][href^="/c/"], .msg-body, #raw, [data-testid="swarm-raw"], #swarm-title, #ag-live-metrics-pill, #ag-live-metrics-tooltip, [data-ag-pulse-bar], [id^="ag-pulse-"], [data-testid="file-tree-node-icon"] + *, [data-testid="file-title-name"], [data-testid="entity-pill"], [data-testid="branch-option"], [data-testid="branch-pill-label"], [data-testid="branch-repo-label"], [data-testid="live-transcript"], [data-testid="voice-user-message"], [data-testid="live-user-turn"], [data-testid="transcript-line-text"], [data-testid="voice-transcript-summary-lead"], [data-testid="voice-transcript-summary-point"], [data-testid="side-question-followup-user"], [data-testid="side-question-tab-header-name"], [data-testid="subagent-tab-header-title"], [data-testid="coordinator-card-title"], [data-testid="coordinator-card-latest-line"], [data-testid="coordinator-hover-card-title"], [data-testid="coordinator-hover-card-description"], [data-testid="sidebar-agent-hover-card-title"], [data-testid="sidebar-agent-hover-card-description"], [data-testid="automation-name"], [data-testid="automation-error"], [data-testid="automation-last-run-error"], [data-testid="comment-card-text"], [data-testid="pill-comment-anchor-text"], [data-testid="lsp-hover-body"], [data-testid="lsp-hover-signature"], [data-testid="lsp-reference-item"], [data-testid="lsp-hover-tag-name"], [data-testid="webview-download-filename"], [data-testid="background-task-command"], [data-testid="automation-instructions-markdown"], [data-testid="trigger-cel-catalog"] code, [data-testid="trigger-cel-functions"], [data-testid="browser-url-display"], [data-testid="url-security-origin"], [data-testid="url-security-host"], [data-testid="browser-autocomplete-option"], [data-testid="external-link-confirm-uri"], [data-testid="webview-prompt-origin"], [data-testid="webview-prompt-message"], [data-testid="browser-site-data-site"] .truncate, [data-testid="builtin-browser-download-dir-value"], [data-testid="browser-cert-error-code"], [data-testid="terminal-surface"] .xterm, [data-testid="terminal-tab-surface"] .xterm, [data-testid="bottom-terminal-panel-active-shell"], [data-testid^="terminal-cwd-"], [data-testid="setup-script-output"], [data-testid="sidecar-logs-content"] pre, [data-testid^="csv-data-row-"], [data-testid^="csv-header-"], [data-testid="pdf-text-layer"], [data-testid="markdown-frontmatter"], [data-testid="planner-response-debug-error"], [data-testid="ssh-host-project-item"], [data-testid="ssh-config-file-name"], [data-testid="project-selector-item"] .truncate, [data-testid="project-selector-github-repo-item"], [data-testid^="github-repo-option-"], [data-testid^="gcp-project-combobox-option-"], [data-testid="jj-worktree-selector-label"], [data-testid="jj-previous-worktree-option"], [data-testid="permission-trigger-command"] .font-mono, [data-testid="declared-permissions-arg"] label, [data-testid="mcp-config-variable"] label, [data-testid="mcp-server-row"] .font-medium, [data-testid="swarm-member-chip"], [data-testid="swarm-member-workspace"], [data-testid="swarm-member-activity"], [data-testid="swarm-running-activity"], [data-testid="agent-message-bubble"], [data-testid="teammate-message-content"], [data-testid="session-speaker-label"], [data-testid="chat-mention-chip"], [data-testid^="chat-mention-option-"] .truncate, [data-testid="session-ref-title"], [data-testid="session-ref-snippet"], [data-testid="session-ref-pill"] .max-w-52.truncate, [data-testid="session-ref-hover-popover"] .border-b > .truncate, [data-testid="session-ref-hover-messages"], [data-testid="session-ref-hover-unavailable"], [data-testid="agent-remote-session-search-result"], [data-testid="agent-remote-session-search-error"] > span.truncate, [data-testid="agent-remote-session-search-older-error"], [data-testid="credential-dotenv-textarea"], [data-testid="credential-host-chips"], [data-testid="chat-credential-card-hosts"], [data-testid^="credential-row-"] .font-medium, [data-testid="chat-credential-card"] .font-medium, [data-testid="delete-credential-modal"] strong, [data-testid="credential-modal-error"], [data-testid="credentials-error-banner"] > div > span + span, [data-testid="feed-card-body"] h3, [data-testid="feed-details"] header h2, [data-testid="feed-details"] header .truncate, [data-testid="feed-card-latest-reply"], [data-testid="feed-card-now-doing"], [data-testid="sidebar-agents-show-item"] .truncate, [data-testid="media-link-preview-tile"] .truncate, [data-testid="plugin-detail-blocked"], [data-testid="session-card-delivery-error"] > span, [data-testid="step-plan-item"], [data-testid="session-live-thinking-body"], [data-testid="ask-question-header-text"], [data-testid="ask-question-option-text"], [data-testid="context-provider-hover-card-title"], [data-testid="context-provider-hover-card-description"], [data-testid="context-provider-hover-card-link"], [data-testid="running-group-title"], [data-testid="doc-row-title"], [data-testid="voice-picker-name"], [data-testid="plugin-detail-footer-author"], [data-testid="session-reaction-reactor-row"], [data-testid="workspace-trust-folder"], [data-testid="live-browser-tab-address"], [data-testid="live-browser-tab"] .truncate, [data-testid="automation-command-text"]';
  const TEXT_EXCLUDE_SELECTOR =
    `textarea, input, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [data-testid="conversation-navigator-turn"], ${CONTAINER_EXCLUDE_SELECTOR}`;

  // 客户端权限编辑器在 onBlur 中硬编码校验 aria-label === "Cancel"，必须保持原文
  const SKIP_ARIA_LABEL_VALUES = new Set(['Cancel']);

  const RE_HAS_ALPHA = /[a-zA-Z]/;
  const RE_EFFORT_WITH_CTX = /^(Extra\s+High|Low|Medium|High|Extra|XHigh|Max)\s*·\s*(\d+(?:\.\d+)?[KM]\b[^\r\n]{0,24})$/i;
  const RE_REL_TIME = /^(\d+)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|w|mo|y|yr|yrs)\s+ago$/i;
  const REL_UNIT_MAP = {
    s: '秒',
    sec: '秒',
    secs: '秒',
    m: '分钟',
    min: '分钟',
    mins: '分钟',
    h: '小时',
    hr: '小时',
    hrs: '小时',
    d: '天',
    w: '周',
    mo: '个月',
    y: '年',
    yr: '年',
    yrs: '年',
  };
  const UNIT_MAP_SHORT = { s: '秒', m: '分钟', h: '小时', d: '天', w: '周', mo: '个月', y: '年', yr: '年' };
  const NAMED_PERIOD_MAP = { weekly: '每周', daily: '每日', monthly: '每月' };
  const LIMIT_TYPE_MAP = { weekly: '每周', '5-hour': '5 小时', 'five-hour': '5 小时', daily: '每日' };
  const MONTH_SHORT_MAP = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    oct: 10,
    nov: 11,
    dec: 12,
  };
  const MONTH_FULL_MAP = {
    january: 1,
    february: 2,
    march: 3,
    april: 4,
    may: 5,
    june: 6,
    july: 7,
    august: 8,
    september: 9,
    october: 10,
    november: 11,
    december: 12,
  };
  const EFFORT_MAP = {
    low: '低',
    medium: '中',
    high: '高',
    extra: '超高',
    'extra high': '超高',
    xhigh: '超高',
    max: '最高',
  };

  const DIGIT_TEMPLATE_RULES = [
    [
      /^(\d+)\/(\d+)\s+steps(?:\s*·\s*(\d+)\s+failed)?(?:\s*·\s*(\d+)\s+skipped)?$/i,
      (_, done, total, failed, skipped) => {
        const parts = [`${done}/${total} 步`];
        if (failed) parts.push(`${failed} 项失败`);
        if (skipped) parts.push(`${skipped} 项已跳过`);
        return parts.join(' · ');
      },
    ],
    [/^(\d+)\s+of\s+(\d+)\s+steps?\s+done$/i, '已完成 $1 / $2 步'],
    [
      /^(\d+)\s+rules?\s+exceeded\s+the\s+rules\s+budget\s+and\s+(?:was|were)\s+demoted\s+from\s+full\s+inline\s+content\s+to\s+a\s+file-path\s+pointer\.$/i,
      '$1 条规则超出规则预算，已从完整内联内容降级为文件路径指针。',
    ],
    [
      /^(\d+)\s+items?\s+in\s+(.+?)\s+exceeded\s+the\s+customization\s+budget\s+and\s+(?:was|were)\s+excluded\s+from\s+context\.$/i,
      '$2 中的 $1 项超出自定义预算，已从上下文中排除。',
    ],
    [
      /^(\d+)\s+tools?\s+in\s+this\s+MCP\s+server\s+\(([\d,]+)\s+tokens\)\s+exceeded\s+the\s+customization\s+budget\s+and\s+(?:was|were)\s+excluded\s+from\s+context\.$/i,
      '此 MCP 服务器中的 $1 个工具（$2 tokens）超出自定义预算，已从上下文中排除。',
    ],
    [
      /^(\d+)\s+agents?\s+(?:is|are)\s+working\s+quietly\s+in\s+the\s+background\.\s*Anything\s+that\s+needs\s+your\s+input\s+will\s+show\s+up\s+here\.$/i,
      '$1 个 Agent 正在后台静默运行。需要您输入的内容将显示在这里。',
    ],
    [/^(\d+(?:\.\d+)?)%\s*left$/i, '$1% 剩余'],
    [/^(\d+(?:\.\d+)?)%\s+of\s+the\s+context\s+window\s+used$/i, '上下文窗口已使用 $1%'],
    [/^(\d+)\s+banked\s+resets?\s+available$/i, '$1 次预存重置可用'],
    [/^(\d+)\s+banked\s+resets?$/i, '$1 次预存重置'],
    [/^(\d+)\s+updates?$/i, '$1 条进展'],
    [/^(\d+)\s+files?\s+changed$/i, '$1 个文件变更'],
    [/^(\d+)\s+tools?\s+excluded$/i, '$1 个工具已排除'],
    [/^(\d+)\s+tools?\s+enabled$/i, '已启用 $1 个工具'],
    [/^(\d+)\s+tools?\s+disabled$/i, '已禁用 $1 个工具'],
    [/^(\d+)\s+tools?$/i, '$1 个工具'],
    [/^(\d+)\s+demoted$/i, '$1 项已降级'],
    [/^(\d+)\s+excluded$/i, '$1 项已排除'],
    [/^(\d+)\s+active\s+conversations?$/i, '$1 个进行中的对话'],
    [/^(\d+)\s+archived\s+conversations?$/i, '$1 个已归档对话'],
    [/^(\d+)\s+pinned(?:\s+tabs?)?$/i, '$1 个已固定标签页'],
    [/^(\d+)\s+models?\s+selected$/i, '已选择 $1 个模型'],
    [/^(\d+)\s+browser\s+steps?$/i, '$1 个浏览器步骤'],
    [/^(\d+)\s+attachments?$/i, '$1 个附件'],
    [/^(\d+)\s+comments?$/i, '$1 条评论'],
    [/^(\d+)\s+installed$/i, '已安装 $1 项'],
    [/^(\d+)\s+accounts?$/i, '$1 个账号'],
    [/^(\d+)\s+apps?$/i, '$1 个应用'],
    [/^(\d+)\s+conflicts?$/i, '$1 处冲突'],
    [/^(\d+)\s+images?$/i, '$1 张图片'],
    [/^(\d+)\s+items?\s+selected$/i, '已选择 $1 项'],
    [/^(\d+)\s+plugins?$/i, '$1 个插件'],
    [/^(\d+)\s+questions?$/i, '$1 个问题'],
    [/^(\d+)\s+references?$/i, '$1 个引用'],
    [/^(\d+)\s+subagents?$/i, '$1 个子 Agent'],
    [/^(\d+)\s+text\s+resources?$/i, '$1 项文本资源'],
    [/^(\d+(?:,\d{3})*)\s+tokens?$/i, '$1 个 Token'],
    [/^(\d+)\s+projects?$/i, '$1 个项目'],
    [/^(\d+)\s+calls?\s*·\s*([\d.]+\s*MB)$/i, '$1 次通话 · $2'],
    [/^(\d+)\s+of\s+(\d+)\s+tasks?\s+done$/i, '已完成 $1 / $2 项任务'],
    [/^(\d+)\s+posts?$/i, '$1 条发言'],
    [/^(\d+)\s+members?$/i, '$1 名成员'],
    [/^(\d+)\s+MCP servers?\s+failed to start$/i, '$1 个 MCP 服务器启动失败'],
    [/^(\d+)\s+seconds?$/i, '$1 秒'],
    [/^(\d+)\s+Drafts?$/i, '$1 个草稿'],
    [/^(\d+)\s+cookies?$/i, '$1 个 Cookie'],
    [/^(\d+)\s+repl(?:y|ies)$/i, '$1 条回复'],
    [/^(\d+)\s+results?$/i, '$1 条结果'],
    [/^(\d+)\s+hidden\s+hosts?$/i, '$1 个已隐藏主机'],
    [/^(\d+)\s+tasks?\s+running$/i, '$1 个任务运行中'],
    [/^(\d+)\s+days?$/i, '$1 天'],
    [/^(\d+)\s*\/\s*(\d+)\s+rows$/i, '$1 / $2 行'],
    [/^(\d+)\s+rows$/i, '$1 行'],
    [/^(\d+)\s+lines?\s+added,\s*(\d+)\s+lines?\s+removed$/i, '新增 $1 行，删除 $2 行'],
    [/^(\d+)\s+lines?\s+added$/i, '新增 $1 行'],
    [/^(\d+)\s+lines?\s+removed$/i, '删除 $1 行'],
    [/^(\d+)mo$/, '$1 个月前'],
    [/^(\d+)\s+needing\s+your\s+input$/i, '$1 项需要您输入'],
    [/^(\d+)\s+waiting\s+on\s+you$/i, '$1 项正在等待您处理'],
    [/^(\d+)\s+more$/i, '另外 $1 项'],
    [/^(\d+(?:\.\d+)?)x\s+playback\s+speed$/i, '$1 倍播放速度'],
  ];

  const RE_WINDOW_LIMIT_COMBINED = /^(\d+)\s*([smhd])\s+limit,\s*resets in\s+(.+)$/i;
  const RE_WINDOW_LIMIT = /^(\d+)\s*([smhd])\s+limit$/i;
  const RE_MEDIA_ATTACHMENTS = /^(\d+)\s+(image|audio|video)\s+attachments?$/i;
  const RE_PLUS_ATTACHMENTS = /^\+(\d+)\s+attachments?$/i;
  const RE_PLUS_MORE = /^\+(\d+)\s+more(\s*\(Show all\))?$/i;
  const RE_NAMED_LIMIT_RESETS = /^(Weekly|Daily|Monthly)\s+limit,\s*resets in\s+(.+)$/i;
  const RE_RESETS_IN = /^Resets in\s+(.+)$/i;
  const RE_SEARCH_GOOGLE = /^Search Google for "(.+)"$/;
  const RE_UPDATED_AT =
    /^Updated\s+(?:((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}|\d{1,2}月\d{1,2}日),\s*)?((?:上午|下午)?\s*\d{1,2}:\d{2}(?:\s*[AP]M)?)$/;
  const RE_SEE_ALL = /^See all\s*\((\d+)\)$/i;
  const RE_SHOW_BREAKDOWNS = /^Show\s+(\d+)\s+breakdowns?$/i;
  const RE_SHOW_MORE_SUBAGENTS = /^Show\s+(\d+)\s+more\s+subagents?$/i;
  const RE_SHOW_EARLIER_STEPS = /^Show\s+(\d+)\s+earlier\s+steps?$/i;
  const RE_SORT_FILTER_ACTIVE = /^Sort and filter conversations\s*\((\d+)\s+active\)$/i;
  const RE_STILL_THINKING_SEC = /^Still thinking,\s*(\d+)\s*seconds?$/i;
  const RE_MARKED_READ = /^Marked\s+(\d+)\s+conversations?\s+as\s+read$/i;
  const RE_ZIPPING_FOLDER = /^Zipping\s+(.+?)(?:…|\.\.\.)$/i;
  const RE_PERM_DELETE = /^Permanently delete\s+(.*)\s+including\s+(\d+)\s+active\s+conversations?\.?$/i;
  const RE_WORKED_FOR_UPDATES = /^Worked for\s+([<0-9smhd\s]+?)\s*·\s*(\d+)\s+updates?$/i;
  const RE_WORKED_FOR = /^Worked for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
  const RE_WAITING_CMD_SEC = /^Waiting for command completion\s*\(up to\s+(\d+)\s+seconds?\)$/i;
  const RE_HOME_HEY_NAME = /^Hey\s+([^\r\n]{1,40}?),\s+what should we build today\?$/i;
  const RE_HOME_WELCOME_NAME = /^Welcome back,\s*([^\r\n]{1,40}?)\.\s+Where should we pick up\?$/i;
  const RE_HOME_GOOD_SEE_NAME = /^Good to see you,\s*([^\r\n]{1,40}?)\.\s+What['\u2019]s next\?$/i;
  const RE_WORK_LOCALLY_ON = /^Work locally on\s+([^\r\n]{1,80})$/;
  const RE_WORK_IN_TARGET = /^Work in\s+(?!a New Worktree$)([^\r\n]{1,80})$/;
  const RE_WORKTREE_FROM = /^Worktree from\s+([^\r\n,]{1,80}?)(?:,\s*and reuse\s+([^\r\n]{1,80}))?$/;
  const RE_AUTO_FIG_WORKSPACE =
    /^Automatically create a new\s+(Fig|Piper|JJ)\s+workspace when the conversation starts(?:,\s*Worktree from\s+([^\r\n,]{1,80}?))?(?:,\s*and reuse\s+([^\r\n]{1,80}))?$/;
  const RE_THOUGHT_FOR = /^Thought for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
  const RE_THINKING_FOR = /^Thinking for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
  const RE_USING_BROWSER_SEC = /^Using browser\s*\((\d+)s\)$/i;
  const RE_USING_BROWSER_DETAIL_SEC = /^Using browser\s*·\s*([^\r\n]+?)\s*\((\d+)s\)$/i;
  const RE_USING_BROWSER_DETAIL = /^Using browser\s*·\s*([^\r\n]+)$/i;
  const RE_WORKING_SEC = /^Working\s*·\s*(\d+)s$/i;
  const RE_WAITING_APPROVAL_TO = /^Waiting\s+for\s+approval\s+to\s+([^:\r\n]{1,60}?)(?::\s*(.+))?$/i;
  const APPROVAL_ACTION_MAP = {
    access: '访问',
    read: '读取',
    write: '写入',
    run: '运行',
    'run (unsandboxed)': '运行（沙箱外）',
    use: '使用',
    'download from': '从以下来源下载',
    'grant administrator access for': '授予管理员权限',
  };
  const RE_RUNNING_FOR = /^Running\s+for\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i;
  const RE_KEY_QUEUES_AFTER = /^(\S+)\s+Queues after the turn$/i;
  const RE_KEY_SENDS_IMMEDIATELY = /^(\S+)\s+Sends immediately$/i;
  const RE_KEY_EMPTY_NEXT_QUEUE = /^(\S+)\s+On empty prompt,\s*sends next in queue$/i;
  const RE_EPHEMERAL_SUMMARY =
    /^(Explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|Ran\s+(?:\d+\s+)?commands?|Edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?)(?:,\s*(explored(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?|ran\s+(?:\d+\s+)?commands?|edited(?:\s+(?:\d+\s+)?(?:files?|artifacts?)(?:\s+and\s+(?:\d+\s+)?(?:files?|artifacts?))?)?))*$/i;
  const EPHEMERAL_CLAUSE_MAP = {
    explored: '已探索',
    'explored file': '已探索文件',
    'explored files': '已探索文件',
    'explored artifact': '已探索 Artifact',
    'explored artifacts': '已探索 Artifact',
    'explored file and artifact': '已探索文件与 Artifact',
    'explored files and artifact': '已探索文件与 Artifact',
    'explored file and artifacts': '已探索文件与 Artifact',
    'explored files and artifacts': '已探索文件与 Artifact',
    'ran command': '已运行命令',
    'ran commands': '已运行命令',
    edited: '已编辑',
    'edited file': '已编辑文件',
    'edited files': '已编辑文件',
    'edited artifact': '已编辑 Artifact',
    'edited artifacts': '已编辑 Artifact',
    'edited file and artifact': '已编辑文件与 Artifact',
    'edited files and artifact': '已编辑文件与 Artifact',
    'edited file and artifacts': '已编辑文件与 Artifact',
    'edited files and artifacts': '已编辑文件与 Artifact',
  };
  const RE_EPHEMERAL_COUNT_CLAUSE = /^(explored|edited|ran)\s+(\d+)\s+(files?|artifacts?|commands?)$/i;
  const RE_EPHEMERAL_DUAL_COUNT_CLAUSE =
    /^(explored|edited)\s+(\d+)\s+(files?)\s+and\s+(\d+)\s+(artifacts?)$/i;
  const RE_EPHEMERAL_ACTIVE = /^(Editing|Reading|Listing|Searching)\s+(.+)$/;
  const EPHEMERAL_VERB_MAP = { Editing: '正在编辑', Reading: '正在读取', Listing: '正在列出', Searching: '正在搜索' };
  const EPHEMERAL_NOUN_MAP = {
    file: '文件',
    files: '文件',
    artifact: 'Artifact',
    artifacts: 'Artifact',
    'file and artifact': '文件与 Artifact',
    'files and artifact': '文件与 Artifact',
    'file and artifacts': '文件与 Artifact',
    'files and artifacts': '文件与 Artifact',
  };
  const RE_RUNNING_CMD = /^Running\s+(?!commands?\b|processes\b|for\b|\(Dev\b)(.+)$/;
  const RE_DELETED_RECORDINGS = /^Deleted\s+(\d+)\s+recordings?\s*\(([\d.]+\s*MB)\)$/i;
  const RE_DELETE_RECORDINGS_CONFIRM =
    /^This deletes\s+(\d+)\s+call recordings?\s*\(([\d.]+\s*MB)\)\s+from your machine\.\s*You can't undo this\.$/i;
  const RE_USED_LIMIT = /^You have used (some|all|most) of your (weekly|5-hour|five-hour|daily) limit,?\s*it will fully refresh in (.*)\.?$/i;
  const RE_NOT_USED_LIMIT = /^You have not used any of your (weekly|5-hour|five-hour|daily) limit\.?$/i;
  const RE_ORCHESTRATOR_MODEL = /^Orchestrator\s*\(([^)]+)\)$/i;
  const RE_MODEL_OFFLOAD_DESC =
    /^([A-Za-z0-9 .+-]+?)\s+that may offload routine steps to\s+([A-Za-z0-9 .+-]+?)\.\s*Same\s+([A-Za-z0-9 .+-]+?)-level quality,\s*fewer tokens used\.?$/i;
  const RE_MODEL_REMOVED_ON = /^(.+?)\s+will be removed from Antigravity on\s+(.+?)\.?$/i;
  const RE_MODEL_PERIOD_LIMIT =
    /^(Gemini\b[\w .+-]*|Claude\b[\w .+-]*|GPT\b[\w .+-]*|Orchestrator\b[\w .+()-]*)\s+(Weekly|Daily|Monthly)\s+Limit$/i;
  const RE_QUOTA_RESET_SWITCH =
    /^Your quota for\s+(.+?)\s+will reset on\s+(.+?)\.\s*Switch to another available model to continue\.?$/i;
  const RE_QUOTA_REACHED_SWITCH =
    /^Your quota for\s+(.+?)\s+has been reached\.\s*Switch to another available model to continue\.?$/i;
  const RE_NEED_CREDITS_MODEL =
    /^You need\s+(?:at least\s+(\d+)|more)\s+AI Credits to send messages\.\s*To continue using\s+(.+?)\s+now,\s*purchase more AI Credits\.(?:\s*Your plan's baseline quota will refresh on\s+(.+?)\.)?(?:\s*To continue using this model now,\s*enable AI Credit overages\.)?$/i;
  const RE_BASELINE_QUOTA_REFRESH = /^Your plan's baseline quota will refresh on\s+(.+?)\.?$/i;
  const RE_UP_NEXT_COUNT = /^Up next\s*·\s*(\d+)$/i;
  const RE_USES_LOCAL_CLONE = /^Uses your local clone,\s+([^\r\n]{1,100})$/;

  const RE_ARIA_BRANCH = /^Branch, current:\s*(.*)$/i;
  const RE_ARIA_PROJECT = /^Select project(?:, current)?:\s*(.*)$/i;
  const RE_ARIA_LOCATION = /^(?:Where the agent runs, current|Select location(?:, current)?):\s*(.*)$/i;
  const RE_ARIA_VERSION = /^Version\s+(\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?(?:\s*·\s*[^\r\n]{1,32})?)$/i;
  const RE_ARIA_MODEL = /^(?:Select model|Model(?:\s+selector)?)(?:,\s*current)?:\s*(.*)$/i;
  const RE_ARIA_PERM_SEL =
    /^(?:(?:Permission mode|Agent permissions preset)\s+selector(?:,\s*current)?|(?:Permission mode|Agent permissions preset),\s*current):\s*(.*)$/i;
  const RE_ARIA_PERM_FIXED =
    /^(?:Permission mode|Agent permissions preset):\s*(.+?)(?:\s*,\s*(.+?)|\s+\((cannot be changed[^)]*)\))?$/i;
  const RE_ARIA_TURN = /^(?:Conversation turn\s+(\d+)\s+by\s+(User|Agent|Assistant)|Turn\s+(\d+)\s+of\s+(\d+))$/i;
  const RE_ARIA_GOTO_TURN = /^Go to turn\s+(\d+)\s+of\s+(\d+)$/i;
  const RE_ARIA_LOAD_OLDER = /^(?:Load\s+(\d+)\s+older\s+turns?.*|(Load|No more) older messages,\s*showing\s+(\d+)\s+of\s+(\d+))$/i;
  const RE_EFFORT_SUFFIX =
    /^(.*?)\s*(?:\((Extra\s+High|Low|Medium|High|Extra|XHigh|Max)(?:\s+thinking)?\)|\b(Extra\s+High|Low|Medium|High|Extra|XHigh|Max))(?:\s*·\s*(.+))?\s*$/i;

  const formatEnglishDateZh = (dateStr) => {
    const s = String(dateStr || '').trim().replace(/\.$/, '');
    const m = s.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})$/);
    if (m) {
      const mon = MONTH_FULL_MAP[m[1].toLowerCase()] || MONTH_SHORT_MAP[m[1].slice(0, 3).toLowerCase()];
      if (mon) return `${m[3]} 年 ${mon} 月 ${m[2]} 日`;
    }
    return `${s} `;
  };

  const formatCompactDurationZh = (str) => {
    const s = String(str || '').trim();
    if (s === '<1m' || s === '< 1m') return '不到 1 分钟';
    return s
      .replace(/(\d+)\s*d\b/gi, '$1 天')
      .replace(/(\d+)\s*h\b/gi, '$1 小时')
      .replace(/(\d+)\s*m\b/gi, '$1 分钟')
      .replace(/(\d+)\s*s\b/gi, '$1 秒')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const formatUpdatedAtZh = (datePart, timePart) => {
    if (!datePart) return `更新于 ${timePart.trim()}`;
    const mEnDate = datePart.trim().match(/^([A-Za-z]{3})\s+(\d{1,2})$/);
    if (mEnDate) {
      const mNum = MONTH_SHORT_MAP[mEnDate[1].toLowerCase()];
      if (mNum) return `更新于 ${mNum}月${mEnDate[2]}日 ${timePart.trim()}`;
    }
    return `更新于 ${datePart.trim()} ${timePart.trim()}`;
  };

  const translateEphemeralClause = (clause) => {
    const low = clause.trim().toLowerCase();
    if (EPHEMERAL_CLAUSE_MAP[low]) return EPHEMERAL_CLAUSE_MAP[low];
    const vMap = { explored: '已探索', edited: '已编辑', ran: '已运行' };
    const mDual = low.match(RE_EPHEMERAL_DUAL_COUNT_CLAUSE);
    if (mDual) {
      return `${vMap[mDual[1]]} ${mDual[2]} 个文件与 ${mDual[4]} 个 Artifact`;
    }
    const mCount = low.match(RE_EPHEMERAL_COUNT_CLAUSE);
    if (mCount) {
      const nMap = {
        file: '个文件',
        files: '个文件',
        artifact: '个 Artifact',
        artifacts: '个 Artifact',
        command: '条命令',
        commands: '条命令',
      };
      return `${vMap[mCount[1]]} ${mCount[2]} ${nMap[mCount[3]]}`;
    }
    return clause.trim();
  };

  const formatActiveEphemeral = (match) => {
    const noun = EPHEMERAL_NOUN_MAP[match[2].toLowerCase()];
    const verbZh = EPHEMERAL_VERB_MAP[match[1]];
    if (!noun) return `${verbZh} ${match[2]}`;
    return /^[A-Za-z0-9]/.test(noun) ? `${verbZh} ${noun}` : `${verbZh}${noun}`;
  };

  const isEditableAttrValue = (val) => {
    if (val === null || val === undefined) return false;
    const low = String(val).toLowerCase();
    return low === '' || low === 'true' || low === 'plaintext-only';
  };

  const isEditableHost = (el) => {
    if (!el || el.nodeType !== 1) return false;
    return Boolean(el.getAttribute && isEditableAttrValue(el.getAttribute('contenteditable')));
  };

  const isElementEditable = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.isContentEditable === true) return true;
    return isEditableHost(el);
  };

  const hasEditableAncestor = (el) => {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (isElementEditable(cur)) return true;
      const ce = cur.getAttribute && cur.getAttribute('contenteditable');
      if (ce !== null && String(ce).toLowerCase() === 'false') return false;
    }
    return false;
  };

  // 属性翻译例外仅限表单控件与显式可编辑宿主本身，不包含仅继承 isContentEditable 的普通后代节点
  const isFormAttrTarget = (el) =>
    Boolean(
      el &&
        (el.tagName === 'INPUT' ||
          el.tagName === 'TEXTAREA' ||
          isEditableHost(el) ||
          (el.getAttribute && el.getAttribute('data-testid') === 'conversation-navigator-turn')),
    );

  const isExcludedElement = (el, batchCache) => {
    if (!el || el.nodeType !== 1) return true;
    if (batchCache && batchCache.has(el)) return batchCache.get(el);
    const hit = Boolean((el.closest && el.closest(TEXT_EXCLUDE_SELECTOR)) || hasEditableAncestor(el));
    if (batchCache) batchCache.set(el, hit);
    return hit;
  };

  const canTranslateElementAttrs = (el, batchCache) => {
    if (!el || el.nodeType !== 1) return false;
    if (isFormAttrTarget(el)) {
      if (el.closest && el.closest(CONTAINER_EXCLUDE_SELECTOR)) {
        return false;
      }
      return true;
    }
    return !isExcludedElement(el, batchCache);
  };

  const isInHeaderOrBreadcrumb = (el) =>
    Boolean(el && el.closest && el.closest('header, [data-testid="breadcrumb-segment"]'));

  const replaceTrimmed = (raw, trimmed, next) => (raw === trimmed ? next : raw.replace(trimmed, () => next));

  const hasTopLevelPipe = (src) => {
    let depth = 0;
    let inClass = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (inClass) {
        if (ch === ']') inClass = false;
        continue;
      }
      if (ch === '[') inClass = true;
      else if (ch === '(') depth += 1;
      else if (ch === ')' && depth > 0) depth -= 1;
      else if (ch === '|' && depth === 0) return true;
    }
    return false;
  };

  const buildRuleIndex = (rules) => {
    const byChar = Object.create(null);
    const wildcard = [];
    for (let i = 0; i < rules.length; i++) {
      const item = [i, rules[i][0], rules[i][1]];
      const src = rules[i][0].source;
      const m = !hasTopLevelPipe(src) ? src.match(/^\^([A-Za-z])(?![?*]|\\b|\{0,)/) : null;
      if (m) {
        const key = m[1].toUpperCase();
        if (!byChar[key]) byChar[key] = [];
        byChar[key].push(item);
      } else {
        wildcard.push(item);
      }
    }
    const merged = Object.create(null);
    for (const key in byChar) {
      merged[key] = byChar[key].concat(wildcard).sort((a, b) => a[0] - b[0]);
    }
    return { merged, wildcard };
  };

  const matchRuleList = (trimmed, rulesOrIndex) => {
    if (Array.isArray(rulesOrIndex)) {
      for (let i = 0; i < rulesOrIndex.length; i++) {
        const [re, tpl] = rulesOrIndex[i];
        if (re.test(trimmed)) return trimmed.replace(re, tpl);
      }
      return null;
    }
    const first = trimmed.charAt(0).toUpperCase();
    const list = rulesOrIndex.merged[first] || rulesOrIndex.wildcard;
    for (let i = 0; i < list.length; i++) {
      const re = list[i][1];
      if (re.test(trimmed)) return trimmed.replace(re, list[i][2]);
    }
    return null;
  };

  const formatNamedLimitResets = (trimmed) => {
    const mNamed = trimmed.match(RE_NAMED_LIMIT_RESETS);
    if (!mNamed) return null;
    const pZh = NAMED_PERIOD_MAP[mNamed[1].toLowerCase()] || mNamed[1];
    return `${pZh}限额，${formatCompactDurationZh(mNamed[2])}后重置`;
  };

  const ENTITY_PLURAL_MAP = {
    plugins: '插件',
    skills: '技能',
    rules: '规则',
    automations: '自动化任务',
    credentials: '凭据',
    conversations: '对话',
    projects: '项目',
    workspaces: '工作区',
    branches: '分支',
    hosts: '主机',
    models: '模型',
    tools: '工具',
    agents: 'Agent',
    files: '文件',
    folders: '文件夹',
    results: '结果',
    messages: '消息',
    bundles: '合集包',
    servers: '服务器',
    items: '项目',
  };

  const mapEntityPlural = (noun) => ENTITY_PLURAL_MAP[String(noun || '').trim().toLowerCase()] || noun.trim();

  const S_PREFIX_RULES = [
    [RE_SEE_ALL, '查看全部 ($1)'],
    [RE_SHOW_BREAKDOWNS, '展开明细 ($1 项)'],
    [RE_SHOW_MORE_SUBAGENTS, '显示另外 $1 个子 Agent'],
    [RE_SHOW_EARLIER_STEPS, '展开前 $1 个步骤'],
    [RE_SORT_FILTER_ACTIVE, '排序与筛选对话（已启用 $1 项）'],
    [RE_STILL_THINKING_SEC, '仍在思考（$1 秒）'],
    [RE_SEARCH_GOOGLE, (_, q) => `使用 Google 搜索“${q}”`],
    [/^See\s+(\d+)\s+more\s+([^\r\n]{1,40})$/i, (_, n, noun) => `再查看 ${n} 项${mapEntityPlural(noun)}`],
    [/^See\s+(\d+)\s+more$/i, '再查看 $1 项'],
    [/^See\s+more\s+in\s+([^\r\n]{1,80})$/i, '查看更多（$1）'],
    [/^See\s+less\s+in\s+([^\r\n]{1,80})$/i, '收起（$1）'],
    [/^Show\s+submitted\s*\((\d+)\)$/i, '查看已提交 ($1)'],
    [/^Show\s+more\s*\((\d+)\)$/i, '查看更多 ($1)'],
    [/^Show\s+(\d+)\s+more\.\.\.$/i, '再显示 $1 项…'],
    [/^Show\s+(\d+)\s+more$/i, '显示其余 $1 项'],
    [/^Show\s+all\s*\((\d+)\s+hidden\)$/i, '显示全部（已隐藏 $1 项）'],
    [/^Show\s+all\s*\((\d+)\)$/i, '显示全部 ($1)'],
    [/^Show\s+in\s+Sidebar\s*\((\d+)\/(\d+)\)$/i, '在侧边栏中显示 ($1/$2)'],
    [/^Screenshot\s+for\s+([^\r\n]{1,120})$/i, '$1 的截图'],
    [/^Scroll\s+to\s+Bottom\s*\((\d+)\s+unread\)$/i, '滚动至底部（$1 条未读）'],
    [/^Search\s+for\s+"([^"\r\n]*)"\s+in\s+the\s+Marketplace$/i, '在插件市场中搜索“$1”'],
    [/^Step\s+(\d+)\s+of\s+(\d+)$/i, '第 $1 / $2 步'],
    [/^Source\s+(\d+)$/i, '来源 $1'],
    [/^Start\s+Best-of-(\d+)$/i, '启动 Best-of-$1'],
    [/^Select\s+([A-Za-z0-9 .-]{1,40})\s+Theme$/i, '选择 $1 主题'],
    [/^Select\s+model\s+with\s+(.+)$/i, '按 $1 选择模型'],
    [/^Sign\s+in\s+from\s+the\s+(.+?)\s+panel\.$/i, '请从 $1 面板登录。'],
    [/^Sign\s+in\s+to\s+(.+)$/i, '登录 $1'],
    [/^Skip\s+\(([^)\r\n]+)\),\s*Skip\s+All\s+\(([^)\r\n]+)\)$/i, '跳过 ($1)，全部跳过 ($2)'],
    [/^Submit\s+\(([^)\r\n]+)\)$/i, '提交 ($1)'],
    [/^SSH\s+Config\s+\(([^)\r\n]+)\)$/i, 'SSH 配置 ($1)'],
    [/^Save\s+rule\s+to\s+always\s+allow\s+(.+?)\?$/i, '是否保存规则以始终允许 $1？'],
    [/^Shortcut\s+(.+?)\s+for\s+(.+)$/i, '$2 的快捷键 $1'],
    [/^Started\s+"(.+)"\.$/, '已启动“$1”。'],
    [/^System\s+default\s*\((.+)\)$/i, '系统默认 ($1)'],
  ];

  const CONV_ACTION_MAP = {
    archive: '归档',
    unarchive: '取消归档',
    pin: '置顶',
    unpin: '取消置顶',
    delete: '删除',
    rename: '重命名',
    fork: '分叉',
  };

  const NO_X_YET_NOUN_MAP = {
    items: '项目',
    results: '结果',
    notifications: '通知',
    updates: '动态',
    deliverables: '交付物',
    automations: '自动化任务',
    credentials: '凭据',
    secrets: '密钥',
    variables: '变量',
    feeds: '动态',
    threads: '线程',
    messages: '消息',
    agents: 'Agent',
  };

  // 新版 UI 高频通用动态模板规则（精确句式/前缀锚定，避免误伤常规英语正文）
  const GENERAL_DYNAMIC_RULES = [
    [/^·\s*\+(\d+)\s+more$/i, '· +$1 更多'],
    [/^Available\s+AI\s+Credits:\s*(.+)$/i, '可用 AI 点数：$1'],
    [/^Agent\s+ID:\s*([A-Za-z0-9_-]{1,80})$/i, 'Agent ID：$1'],
    [/^Allowed\s+in\s+([^\r\n]{1,120})$/i, '已在 $1 中允许'],
    [/^All\s+(\d+)\s+will\s+be\s+revoked\.\s+The\s+plugin\s+will\s+ask\s+before\s+doing\s+this\s+again\.$/i, '全部 $1 项权限将被撤销。此后该插件执行相关操作前将重新询问您。'],
    [/^All\s+changes\s+since\s+(.+)$/i, '自 $1 以来的全部更改'],
    [/^An\s+automation\s+with\s+the\s+ID\s+[“"]([^”"\r\n]{1,120})[”"]\s+already\s+exists\.$/i, '已存在 ID 为“$1”的自动化任务。'],
    [/^Answered:\s*[“"]([^”"\r\n]+)[”"]$/i, '已回答：“$1”'],
    [/^Add\s+(environment\s+variable|network\s+secret):\s*([^\r\n]{1,100})$/i, (_, kind, name) => `添加${/environment/i.test(kind) ? '环境变量' : '网络密钥'}：${name}`],
    [/^Add\s*\((\d+)\)$/i, '添加 ($1)'],
    [/^Automation\s+error:\s*([^\r\n]+)$/i, '自动化错误：$1'],
    [/^Automation\s+(\d+)$/i, '自动化任务 $1'],
    [/^Auth\s+code\s+for\s+(.+)$/i, '$1 的授权码'],
    [/^Add\s+bundle\s+(.+)$/i, '添加合集包 $1'],
    [/^App\s+view\s+for\s+(.+)$/i, '$1 的应用视图'],
    [/^Agent\s+finished:\s*(.+)$/i, 'Agent 已完成：$1'],
    [/^(?!Allow\s+(?:(?:this|that|these|those|it|them|access|all|any|none)\b|.*?\bto\b\s+.*?\?$))Allow\s+([^\r\n.!?]{1,48})\?$/i, '是否允许 $1？'],
    [/^A\s+file\s+already\s+exists\s+at\s+(.+)\.$/, '$1 处已存在同名文件。'],
    [/^Blocked\s+navigation\s+to\s+"(.+)"$/, '已拦截前往“$1”的导航'],
    [/^Blocked\s+popup\s+to\s+"(.+)"$/, '已拦截前往“$1”的弹窗'],
    [/^Blocked\s+external\s+popup\s+navigation\s+to\s+"(.+)"$/, '已拦截外部弹窗跳转至“$1”'],
    [/^Blocked\s+popup\s+navigation\s+to\s+unapproved\s+domain:\s*(.+)$/, '已拦截前往未授权域名的弹窗：$1'],
    [/^Blocked\s+cross-origin\s+subframe\s+"(.+)"$/, '已拦截跨源子框架“$1”'],
    [/^Browser\s+task:\s*"([^"\r\n]*)"$/i, '浏览器任务：“$1”'],
    [/^Build\s+with\s+(.+?)\s+Plugins$/i, '使用 $1 插件构建'],
    [/^Can['’]t\s+create\s+this\s+path\s*(?:\u2014|--|-)\s*[“"](.+?)[”"]\s+is\s+a\s+file,\s+not\s+a\s+folder\.$/, '无法创建此路径——“$1”是文件而非文件夹。'],
    [/^Cannot\s+add\s+folder:\s*"(.+?)"\s+is\s+not\s+a\s+valid\s+folder\s+location\.$/, '无法添加目录：“$1”不是有效的文件夹位置。'],
    [/^Comment\s*\((\d+)\)$/i, '评论 ($1)'],
    [/^Connected\s+to\s+(.+)$/, '已连接至 $1'],
    [/^Connecting\s+to\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在连接至 $1…'],
    [/^Coordinator\s*·\s*(\d+)\s+of\s+(\d+)\s+done(.*)$/i, '协调器 · 已完成 $1 / $2$3'],
    [/^Could\s+not\s+load\s+the\s+app\s+view:\s*([^\r\n]+)$/i, '无法加载应用视图：$1'],
    [/^Couldn['’]t\s+connect\s+to\s+(.+)$/, '无法连接至 $1'],
    [/^Couldn['’]t\s+load\s+plugin\s+configuration:\s*([^\r\n]+)$/i, '无法加载插件配置：$1'],
    [/^Couldn['’]t\s+save\s+base\s+branch:\s*([^\r\n]+)$/i, '无法保存基准分支：$1'],
    [/^Couldn['’]t\s+start\s+the\s+coordinator:\s*([^\r\n]+)$/i, '无法启动协调器：$1'],
    [/^Couldn['’]t\s+switch\s+accounts:\s*([^\r\n]+)$/i, '无法切换账号：$1'],
    [
      /^Couldn['’]t\s+(\w+)\s+conversation$/i,
      (_, verb) => {
        const zh = CONV_ACTION_MAP[verb.toLowerCase()];
        return zh ? `无法${zh}对话` : `无法对对话执行 ${verb} 操作`;
      },
    ],
    [/^Checked\s+out\s+in\s+([^\r\n]{1,120})$/i, '已在 $1 中检出'],
    [/^Connect\s+GitHub:\s*(.+)$/, '连接 GitHub：$1'],
    [/^Create\s+plugin,\s*([^\r\n]{1,120})$/i, '创建插件，$1'],
    [/^Created\s+automation\s+"(.+)"\.$/, '已创建自动化任务“$1”。'],
    [/^Credentials\s+expire\s+in\s+([^\r\n]+?)\.\s*Refresh\s+credentials\s+to\s+keep\s+this\s+automation\s+running\.?$/i, '凭据将在 $1 后过期。请刷新凭据以保持此自动化任务运行。'],
    [/^Customize\s+your\s+experience\s+across\s+the\s+agent,\s+plugins,\s+and\s+product\s+from\s+the\s+settings\s+and\s+marketplace\.\s+We\s+won['’]t\s+show\s+you\s+ads\s+or\s+let\s+advertisers\s+influence\s+what\s+([^\r\n]{1,40}?)\s+says\.$/i, '您可在设置与插件市场中自定义 Agent、插件及产品的体验。我们不会向您展示广告，也不会让广告主影响 $1 的输出。'],
    [/^Configure\s+([A-Z][\w .:-]{0,60})$/, '配置 $1'],
    [/^Deleted\s+"(.+)"\.$/, '已删除“$1”。'],
    [/^Detached\s+at\s+(.+)$/, '游离于 $1'],
    [/^Dismissed:\s*(.+)$/i, '已忽略：$1'],
    [/^Duplicate\s+(.+?)\s+name$/i, '$1名称重复'],
    [/^Enabled\s+"(.+)"\.$/, '已启用“$1”。'],
    [/^Enlarged\s+media:\s*(.+)$/i, '放大媒体：$1'],
    [
      /^Environment\s+variable\s+"([^"\r\n]+)"\s+is\s+already\s+used\s+by\s+([^\r\n]+?)\s+in\s+this\s+scope\.\s*Choose\s+a\s+different\s+(key|name)\s+or\s+(replace|delete)\s+the\s+existing\s+credential\.$/i,
      (_, env, owner, kind, action) => {
        const ownerZh = owner
          .trim()
          .replace(/^another\s+credential$/i, '另一个凭据')
          .replace(/^a\s+network\s+secret/i, '网络密钥')
          .replace(/^an\s+environment\s+variable/i, '环境变量');
        const kindZh = kind.toLowerCase() === 'key' ? '键名' : '名称';
        const actZh = action.toLowerCase() === 'replace' ? '替换' : '删除';
        return `环境变量“${env}”在此作用域已被 ${ownerZh} 使用。请更换其他${kindZh}或${actZh}现有凭据。`;
      },
    ],
    [
      /^Environment\s+variable\s+"([^"\r\n]+)"\s+is\s+reserved\s+by\s+the\s+system\s+and\s+cannot\s+be\s+used\.\s*Choose\s+a\s+different\s+(key|name)\.$/i,
      (_, env, kind) =>
        `环境变量“${env}”为系统保留名称，无法使用。请更换其他${kind.toLowerCase() === 'key' ? '键名' : '名称'}。`,
    ],
    [/^Error\s+ID:\s*([A-Za-z0-9_-]{1,80})$/i, '错误 ID：$1'],
    [/^Error\s+signing\s+in\s+to\s+MCP\s+server:\s*(.+)$/i, '登录 MCP 服务器出错：$1'],
    [/^Error\s+starting\s+sign-in:\s*(.+)$/i, '启动登录出错：$1'],
    [/^Error\s+deleting\s+MCP\s+server:\s*(.+)$/i, '删除 MCP 服务器出错：$1'],
    [/^Error\s+disconnecting\s+MCP\s+server:\s*(.+)$/i, '断开 MCP 服务器出错：$1'],
    [/^Error\s+installing\s+MCP\s+server:\s*(.+)$/i, '安装 MCP 服务器出错：$1'],
    [/^Error\s+refreshing\s+MCP\s+servers:\s*(.+)$/i, '刷新 MCP 服务器出错：$1'],
    [/^Error\s+restarting\s+MCP\s+server:\s*(.+)$/i, '重启 MCP 服务器出错：$1'],
    [/^Error\s+toggling\s+MCP\s+server:\s*(.+)$/i, '切换 MCP 服务器状态出错：$1'],
    [/^Error\s+toggling\s+tool:\s*(.+)$/i, '切换工具状态出错：$1'],
    [/^Error\s+submitting\s+auth\s+code:\s*(.+)$/i, '提交授权码出错：$1'],
    [/^Error:\s*(.+)$/, '错误：$1'],
    [/^Everyone\s+in\s+#([a-z0-9_-]+)$/i, '#$1 中的全体成员'],
    [/^Exporting\s+(\d+)%$/i, '正在导出 $1%'],
    [/^Exporting\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在导出 $1…'],
    [/^Exported\s+([^\r\n(]+?)\s*\(([^)\r\n]+)\)$/i, '已导出 $1 ($2)'],
    [/^Fold\s+lines\s+(\d+)-(\d+)$/i, '折叠第 $1–$2 行'],
    [/^Failed\s+to\s+update\s+"(.+)"$/, '更新“$1”失败'],
    [/^Failed\s+to\s+delete\s+"(.+)"$/, '删除“$1”失败'],
    [/^Failed\s+to\s+start\s+"(.+)"\.$/, '启动“$1”失败。'],
    [/^Failed\s+to\s+save\s+"(.+)"$/, '保存“$1”失败'],
    [/^Failed\s+to\s+load\s+annotations\s+for\s+page\s+(\d+):\s*(.+)$/i, '加载第 $1 页批注失败：$2'],
    [/^Failed\s+to\s+load\s+page\s+(\d+):\s*(.+)$/i, '加载第 $1 页失败：$2'],
    [/^Failed\s+to\s+remove\s+plugin:\s*(.+)$/i, '移除插件失败：$1'],
    [/^Failed\s+to\s+toggle\s+plugin:\s*(.+)$/i, '切换插件状态失败：$1'],
    [/^Failed\s+to\s+save\s+configuration:\s*(.+)$/i, '保存配置失败：$1'],
    [/^Failed\s+to\s+write\s+MCP\s+config:\s*(.+)$/i, '写入 MCP 配置失败：$1'],
    [/^Failed\s+to\s+remove\s+agent:\s*(.+)$/i, '移除 Agent 失败：$1'],
    [/^Failed\s+to\s+update\s+agent:\s*(.+)$/i, '更新 Agent 失败：$1'],
    [/^Failed\s+to\s+send\s+interaction:\s*(.+)$/i, '发送交互失败：$1'],
    [/^Failed\s+to\s+send\s+response:\s*(.+)$/i, '发送回复失败：$1'],
    [/^Failed\s+to\s+save\s+project\s+settings:\s*(.+)$/, '保存项目设置失败：$1'],
    [/^Failed\s+to\s+save\s+project\s+permissions:\s*(.+)$/, '保存项目权限失败：$1'],
    [/^Failed\s+to\s+save\s+project\s+Google3\s+configuration:\s*(.+)$/, '保存项目 Google3 配置失败：$1'],
    [/^Failed\s+to\s+save\s+cloud\s+permission\s+settings:\s*(.+)$/, '保存云端权限设置失败：$1'],
    [/^Failed\s+to\s+save\s+settings:\s*(.+)$/, '保存设置失败：$1'],
    [/^Failed\s+to\s+save\s+project:\s*(.+)$/, '保存项目失败：$1'],
    [/^Failed\s+to\s+create\s+project:\s*(.+)$/, '创建项目失败：$1'],
    [/^Failed\s+to\s+unarchive\s+project:\s*(.+)$/, '取消归档项目失败：$1'],
    [/^Failed\s+to\s+select\s+workspace:\s*(.+)$/, '切换工作区失败：$1'],
    [/^Failed\s+to\s+delete\s+recordings:\s*(.+)$/, '删除录音失败：$1'],
    [/^Failed\s+to\s+resolve\s+folder:\s*(.+)$/, '解析文件夹失败：$1'],
    [/^Failed\s+to\s+create\s+(.+)$/, '创建 $1 失败'],
    [
      /^Failed\s+to\s+archive\s+(.+)$/,
      (_, target) => (target.toLowerCase() === 'conversation' ? '归档对话失败' : `归档 ${target} 失败`),
    ],
    [
      /^Failed\s+to\s+delete\s+([^:]+):\s*(.+)$/,
      (_, target, reason) =>
        target.trim().toLowerCase() === 'conversation' ? `删除对话失败：${reason}` : `删除 ${target} 失败：${reason}`,
    ],
    [
      /^Failed\s+to\s+delete\s+(.+)$/,
      (_, target) => (target.toLowerCase() === 'conversation' ? '删除对话失败' : `删除 ${target} 失败`),
    ],
    [
      /^Failed\s+to\s+(\w+)\s+conversation$/i,
      (_, verb) => {
        const zh = CONV_ACTION_MAP[verb.toLowerCase()];
        return zh ? `${zh}对话失败` : `对对话执行 ${verb} 操作失败`;
      },
    ],
    [/^Forked\s+from\s+([^\r\n]{1,120})$/i, '分叉自 $1'],
    [/^Generation\s+Steps\s*\((\d+)\)$/i, '生成步骤 ($1)'],
    [/^GIF\s+ready\s*\(([^)\r\n]+)\)\s*—\s*right-click\s+image\s+to\s+save\.$/i, 'GIF 已就绪 ($1) — 右键点击图片即可保存。'],
    [/^Go\s+to\s+#(\d+)\s*\(([^)\r\n]+)\)$/i, '跳转至 #$1 ($2)'],
    [/^Go\s+to\s+#(\d+)$/i, '跳转至 #$1'],
    [/^Help\s+us\s+improve\s+(.+)\.$/, '帮助我们改进 $1。'],
    [/^Hid\s+([^\r\n]{1,80}?)\s+from\s+sidebar$/i, '已从侧边栏隐藏 $1'],
    [/^Hide\s+non-admin\s*\((\d+)\)$/i, '隐藏非管理员 ($1)'],
    [/^Install\s+folder\s+"(.+?)"\s+is\s+already\s+in\s+use$/, '安装目录“$1”已被占用'],
    [/^Invoked\s+subagent:\s*(.+)$/i, '已调用子 Agent：$1'],
    [/^Keep:\s*(.+)$/, '保留：$1'],
    [/^Listed\s+directory\s+(.+)$/i, '已列出目录 $1'],
    [/^Live\s+preview\s+unavailable\s*·\s*(.+)$/i, '实时预览不可用 · $1'],
    [/^Loading\s+earlier\s+posts(?:…|\.\.\.)\s*\((\d+)\s+older\)$/i, '正在加载更早的发言…（还有 $1 条）'],
    [/^Looks\s+good\s+on\s+([^\r\n]{1,120}?)\s*(?:\u2014|--|-)\s*go\s+ahead\s+and\s+proceed\.$/i, '关于 $1 的方案没问题 —— 请继续执行。'],
    [/^Low\s+contrast\s+ratio\s+\(([\d.]+:1)\)\.\s*Text\s+may\s+be\s+hard\s+to\s+read\.$/, '对比度过低 ($1)，文字可能难以辨认。'],
    [/^Manage\s+(.+?)\s+app\s+settings\.$/, '管理 $1 应用设置。'],
    [/^MCP\s+server\s+(.+?)\s+requires\s+authentication$/i, 'MCP 服务器 $1 需要身份认证'],
    [/^More\s+actions\s+for\s+(.+)$/i, '$1 的更多操作'],
    [/^Move\s+this\s+conversation\s+to\s+"([^"\r\n]+)"\?$/i, '是否将此对话移动至“$1”？'],
    [/^Move\s+to\s+Group:\s*(.+)$/i, '移至分组：$1'],
    [/^Message\s+from\s+(.+)$/i, '来自 $1 的消息'],
    [/^Microphone\s+blocked\.\s+Allow\s+in\s+(.+)\.$/, '麦克风已禁用。请在 $1 中允许访问。'],
    [/^Microphone\s+access\s+for\s+(.+?)\s+was\s+denied\.\s*Quit\s+and\s+reopen\s+the\s+app\s+to\s+be\s+asked\s+again\.$/, '$1 的麦克风权限已被拒绝。退出并重新打开应用即可重新询问授权。'],
    [/^No\s+matching\s+languages\s+for\s+"([^"\r\n]*)"$/i, '没有匹配“$1”的语言'],
    [/^No\s+connectors\s+match\s+[“"]([^”"\r\n]*)[”"]$/i, '没有连接器匹配“$1”'],
    [/^No\s+MCP\s+servers\s+found\s+for\s+"([^"\r\n]*)"$/i, '未找到匹配“$1”的 MCP 服务器'],
    [/^No\s+plugins\s+found\s+for\s+"([^"\r\n]*)"\.?$/i, '未找到匹配“$1”的插件。'],
    [/^No\s+settings\s+match\s+[“"]([^”"\r\n]*)[”"]$/i, '没有设置匹配“$1”'],
    [/^No\s+settings\s+match\s+([^\r\n]{1,100})$/i, '没有设置匹配 $1'],
    [
      /^No\s+([A-Za-z][A-Za-z0-9 _-]{0,30})\s+yet$/i,
      (_, noun) => {
        const nounZh = NO_X_YET_NOUN_MAP[noun.trim().toLowerCase()] || noun.trim();
        return /^[A-Za-z0-9]/.test(nounZh) ? `暂无 ${nounZh}` : `暂无${nounZh}`;
      },
    ],
    [/^No\s+server\s+is\s+listening\s+on\s+port\s+(\d+)\s+inside\s+the\s+remote\s+workspace\.\s*Start\s+it,\s+or\s+ask\s+the\s+agent\s+to,\s+then\s+retry\.$/i, '远程工作区的端口 $1 上没有正在监听的服务。请启动服务（或让 Agent 启动）后重试。'],
    [/^Nothing\s+is\s+running\s+on\s+port\s+(\d+)$/i, '端口 $1 上没有正在运行的服务'],
    [/^Open\s+Subagent:\s*(.+)$/i, '打开子 Agent：$1'],
    [/^Open\s+(.+?)\s+skill$/i, '打开 $1 技能'],
    [/^Open\s+the\s+(.+?)\s+plugin$/i, '打开 $1 插件'],
    [/^Open\s+in\s+([A-Z][\w .:-]{0,60})$/, '在 $1 中打开'],
    [/^Opened\s+browser:\s*(.+)$/i, '已打开浏览器：$1'],
    [/^Permission:\s*([^\r\n]{1,80})$/i, '权限：$1'],
    [/^Playback\s+speed\s+([\d.]+)x$/i, '播放速度 $1x'],
    [/^Plugin:\s*([^\r\n]{1,80})$/i, '插件：$1'],
    [/^Post\s+#(\d+)\s+was\s+not\s+found$/i, '未找到 #$1 号发言'],
    [/^Preview\s+unavailable\s*(?:\u2014|--|-)\s*(.+)$/i, '预览不可用 — $1'],
    [/^Proceed\s+with\s+implementation\s+plan\s+and\s+(\d+)\s+comments?$/i, '按实施计划及 $1 条评论继续'],
    [/^Project\s+ID:\s*([A-Za-z0-9_-]{1,80})$/i, '项目 ID：$1'],
    [/^Project:\s*([^\r\n]{1,80})$/i, '项目：$1'],
    [/^Publish\s+([^\r\n]+?)\s+to\s+origin$/i, '将 $1 发布到 origin'],
    [/^Push\s+(\d+)\s+commits?\s+to\s+([^\r\n]+)$/i, '推送 $1 个提交至 $2'],
    [/^Read\s+URL:\s*(.+)$/i, '已读取 URL：$1'],
    [/^Receive\s+product\s+updates,\s+tips,\s+and\s+promotions\s+from\s+Google\s+(.+?)\s+via\s+email\.$/, '通过电子邮件接收来自 Google $1 的产品更新、使用技巧与活动资讯。'],
    [/^Reconnecting\s+to\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在重新连接至 $1…'],
    [/^Rendering\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在渲染 $1…'],
    [/^Replace\s+environment\s+variable:\s*([^\r\n]{1,100})$/i, '替换环境变量：$1'],
    [/^Replace\s+secret:\s*([^\r\n]{1,100})$/i, '替换密钥：$1'],
    [/^Reset\s*\((\d+)\s+cleared\)$/i, '重置（已清理 $1 项）'],
    [/^Reset\s+(\d+)\s+overrides?$/i, '重置 $1 项覆盖'],
    [/^Restarted\s+"(.+)"\.$/, '已重启“$1”。'],
    [/^Restarting\s+the\s+Antigravity\s+server\s+on\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在重启 $1 上的 Antigravity 服务…'],
    [/^Resume\s+the\s+conversation\s+to\s+start\s+its\s+workspace\s+again,\s+then\s+start\s+the\s+server\s+on\s+port\s+(\d+)\s+and\s+retry\.$/i, '恢复此对话以重新启动其工作区，然后在端口 $1 上启动服务并重试。'],
    [/^Retry\s+loading\s+(\d+)\s+earlier\s+posts?$/i, '重试加载更早的 $1 条发言'],
    [/^Review\s+permissions\s+for\s+(.+)$/i, '审查 $1 的权限'],
    [/^Run\s+failed:\s*([^\r\n]+)$/i, '运行失败：$1'],
    [/^Run\s+(.+?)\s+now$/i, '立即运行 $1'],
    [/^Remove\s+(.+?)\s+from\s+Recent$/i, '从最近使用中移除 $1'],
    [/^Resume\s+(\d+)\s+comment\s+drafts?$/i, '恢复 $1 条评论草稿'],
    [/^Review\s+(.+?)\s+before\s+installing$/i, '安装前请先审阅 $1'],
    [/^Searched\s+web:\s*"([^"\r\n]*)"$/i, '已搜索网页：“$1”'],
    [/^Self\s*\(([^)\r\n]{1,60})\)$/i, '自身 ($1)'],
    [/^Send\s+all\s*\((\d+)\)$/i, '全部发送 ($1)'],
    [/^(?!Set\s+up\s+(?:a|an|the|your|this|these|those|new|more|another|in|on|at|to|for|with|from|by|of|as|into|via)\b)Set\s+up\s+([A-Za-z0-9][^\r\n.,!?;:]{0,39})$/i, '设置 $1'],
    [/^Show\s+(\d+)\s+earlier\s+posts?\s*\((\d+)\s+older\)$/i, '显示前 $1 条更早发言（共 $2 条）'],
    [/^Showing\s+first\s+(\d+)\s+references$/i, '显示前 $1 个引用'],
    [/^Sign-in\s+failed:\s*([^\r\n]+)$/i, '登录失败：$1'],
    [/^Signed\s+in:\s*(.+)$/i, '已登录：$1'],
    [/^SSH:\s*(.+)$/, 'SSH：$1'],
    [/^Steps\s+to\s+Reproduce:\s*(.+)$/i, '复现步骤：$1'],
    [/^Stop\s+(.+?)\?$/, '是否停止 $1？'],
    [/^Swarm\s+start\s*·\s*(\d+)\s+members?$/i, 'Swarm 启动 · $1 名成员'],
    [/^The\s+browser\s+blocked\s+the\s+download\s+of\s+(.+)$/, '浏览器已拦截下载 $1'],
    [/^The\s+certificate\s+was\s+rejected\s*\(([^)\r\n]+)\)\.?$/i, '证书被拒绝 ($1)。'],
    [/^The\s+narrator's\s+last\s+step\s+failed:\s*(.+)$/i, '纪要员上一步失败：$1'],
    [/^The\s+preview\s+did\s+not\s+respond\s+on\s+port\s+(\d+)\.?$/i, '端口 $1 上的预览未响应。'],
    [/^The\s+(.+?)\s+MCP\s+server\s+requires\s+configuration\s+parameters\s+before\s+it\s+can\s+be\s+started\.$/, '$1 MCP 服务器在启动前需要配置参数。'],
    [/^The\s+folder\s+[“"](.+?)[”"]\s+does\s+not\s+exist\.\s*Would\s+you\s+like\s+to\s+create\s+it\?$/, '文件夹“$1”不存在，是否立即创建？'],
    [/^Thinking\s*\((\d+)s\)(?:…|\.\.\.)?$/i, '正在思考 ($1s)…'],
    [/^This\s+plugin\s+in\s+(.+?)\s+may\s+have\s+looser\s+code\s+review\.\s*Review\s+its\s+contents\s+before\s+adding\s+the\s+bundle\.$/i, '$1 中的此插件代码审查可能较宽松。添加合集包前请先审阅其内容。'],
    [/^These\s+plugins\s+in\s+(.+?)\s+may\s+have\s+looser\s+code\s+review\.\s*Review\s+their\s+contents\s+before\s+adding\s+the\s+bundle\.$/i, '$1 中的这些插件代码审查可能较宽松。添加合集包前请先审阅其内容。'],
    [/^This\s+window's\s+agents,\s+files,\s+and\s+terminals\s+are\s+on\s+(.+)\.$/, '此窗口中的 Agent、文件与终端均运行于 $1。'],
    [/^Topic\s+([A-Za-z0-9_-]{1,64})$/i, '主题 $1'],
    [/^Triggered\s+(.+)$/, '已触发 $1'],
    [/^Turn\s+(\d+)$/i, '第 $1 轮'],
    [/^UI\s+Plugin\s+(\d+)$/i, 'UI 插件 $1'],
    [/^Unnamed\s+Agent\s+(\d+)$/i, '未命名 Agent $1'],
    [/^Using\s+default\s+(.+?)\s+name$/, '使用默认 $1 名称'],
    [/^Unfold\s+lines\s+(\d+)-(\d+)$/i, '展开第 $1–$2 行'],
    [/^Up\s+([<0-9smhd]+(?:\s+\d+[smhd])*)$/i, '已运行 $1'],
    [/^Uploading\s+([^\r\n]+?)(?:…|\.\.\.)$/i, '正在上传 $1…'],
    [/^Uploading\s+([^\r\n.!?]{1,100})$/, '正在上传 $1'],
    [/^Viewed\s+([^:\r\n]+):(\d+)-(\d+)$/i, '已查看 $1:$2-$3'],
    [/^Voice\s+open\s+timed\s+out\s+after\s+(\d+)\s*ms$/i, '语音开启超时（$1ms）'],
    [/^Voice\s+speed,\s*(.+)$/i, '语音语速，$1'],
    [/^Waiting\s+for\s+your\s+input:\s*(.+)$/i, '正在等待您的输入：$1'],
    [/^Waiting\s+on\s+@([a-z0-9_-]+)$/i, '正在等待 @$1'],
    [/^Welcome\s+to\s+([A-Za-z0-9 .-]{1,40})!$/i, '欢迎使用 $1！'],
    [/^Working\s+[Dd]irectory:\s*([^\r\n]+)$/, '工作目录：$1'],
    [/^Worker\s+sandbox\s+initialization\s+failed:\s*([^\r\n]+)$/i, 'Worker 沙箱初始化失败：$1'],
    [/^Working\s+for\s+@([a-z0-9_-]+)$/i, '正在为 @$1 执行'],
    [/^WSL:\s*([^\r\n]{1,80})$/, 'WSL：$1'],
    [/^When\s+toggled\s+on,\s*(.+?)\s+collects\s+usage\s+data\s+to\s+help\s+Google\s+enhance\s+performance\s+and\s+features\.$/, '开启后，$1 会收集使用数据，帮助 Google 改进产品性能与功能。'],
    [/^When\s+toggled\s+on,\s*(.+?)\s+will\s+use\s+your\s+AI\s+credits\s+to\s+fulfill\s+model\s+requests\s+once\s+you're\s+out\s+of\s+model\s+quota\.\s*\1\s+will\s+always\s+use\s+your\s+model\s+quota\s+first\s+before\s+using\s+AI\s+credits\.$/, '开启后，当模型配额耗尽时，$1 将使用您的 AI 点数继续完成模型请求；在此之前始终优先消耗模型配额。'],
    [/^You['’]re\s+signing\s+in\s+on\s+(.+?)\.\s*Your\s+sign-in\s+stays\s+on\s+that\s+machine\.$/i, '您正在 $1 上登录，登录状态仅保留在该机器上。'],
    [/^You\s+have\s+(\d+)\s+conversations?\s+in\s+progress\.\s*Updating\s+will\s+cancel\s+them\s+and\s+you['’]ll\s+need\s+to\s+manually\s+restart\s+them\.$/i, '您有 $1 个对话正在进行中。更新将会中止这些对话，之后需要手动重新启动。'],
    [/^You\s+have\s+(\d+)\s+conversations?\s+in\s+progress\.\s*Updating\s+will\s+interrupt\s+them,\s+and\s+they\s+will\s+automatically\s+resume\s+once\s+the\s+update\s+completes\.$/i, '您有 $1 个对话正在进行中。更新将会暂时中断这些对话，并在更新完成后自动恢复。'],
    [/^You\s+reacted\s+with\s+([^\r\n]{1,32})$/i, '您回应了 $1'],
    [/^Zoom\s+([\d.]+)%,\s*reset\s+to\s+fit$/i, '缩放 $1%，点击恢复适应窗口'],
    [/^\((\d+)\s+steps?\)$/i, '（$1 步）'],
    [/^\((\d+)\s+subagents?\)$/i, '（$1 个子 Agent）'],
    [/^\((\d+(?:,\d{3})*)\s+tokens?\)$/i, '（$1 个 Token）'],
    [/^All\s+tools\s+in\s+this\s+MCP\s+server\s+\(([\d,]+)\s+tokens\)\s+exceeded\s+the\s+customization\s+budget\s+and\s+were\s+excluded\s+from\s+context\.$/i, '此 MCP 服务器中的全部工具（$1 tokens）超出自定义预算，已从上下文中排除。'],
    [/^and\s+(\d+)\s+others?$/i, '以及其他 $1 人'],
    [/^Cancel\s+Questionnaire\s+and\s+Stop\s+the\s+Agent\s+\(([^)\r\n]+)\)$/i, '取消问卷并停止 Agent ($1)'],
    [/^Chunk\s+(\d+)$/i, '分块 $1'],
    [/^Compare\s+responses\s+from\s+(\d+)\s+models\s+side-by-side\s+to\s+find\s+the\s+best\s+result\.$/i, '并排对比 $1 个模型的回复，择优选取最佳结果。'],
    [/^Connect\s+an\s+account\s+for\s+(.+?)\s+so\s+the\s+agent\s+can\s+run\s+automations\.$/i, '请连接 $1 账号，以便 Agent 运行自动化任务。'],
    [/^Continue\s+\(([^)\r\n]+)\)$/i, '继续 ($1)'],
    [/^Error\s+while\s+([^\r\n]{1,80})$/i, '执行 $1 时出错'],
    [/^Exceeded\s+the\s+rules\s+token\s+budget\.\s*Full\s+rule\s+content\s+\(([\d,]+)\s+tokens\)\s+was\s+replaced\s+with\s+a\s+lightweight\s+file-path\s+pointer\s+in\s+context\.$/i, '超出规则 Token 预算。完整规则内容（$1 tokens）已替换为上下文中的轻量文件路径指针。'],
    [/^Exceeded\s+the\s+customization\s+token\s+budget\s+\(([\d,]+)\s+tokens\)\s+and\s+was\s+excluded\s+from\s+context\.$/i, '超出自定义 Token 预算（$1 tokens），已从上下文中排除。'],
    [/^Failed:\s*(.+)$/i, '失败：$1'],
    [/^Give\s+each\s+Best\s+of\s+N\s+fork\s+a\s+full\s+clone\s+of\s+your\s+workspace,\s+including\s+its\s+local\s+commit\s+history\.\s+Choosing\s+a\s+winner\s+then\s+gives\s+your\s+workspace\s+that\s+fork's\s+state,\s+so\s+the\s+commits\s+it\s+made\s+are\s+kept\.\s+Forks\s+take\s+longer\s+to\s+create\s+than\s+the\s+default\s+CitC\s+clone\.(.*)$/i, '为每个 Best of N 分支提供工作区的完整克隆（含本地提交历史）。选定胜出方案后，当前工作区将采用该分支状态并保留其提交记录。与默认 CitC 克隆相比，创建分支耗时更长。$1'],
    [/^Line\s+(\d+)\s*→\s*(\d+)$/i, '第 $1 → $2 行'],
    [/^Loading\s+(plugins|skills|rules|automations|credentials|conversations|projects|workspaces|branches|hosts|models|tools|agents|files|folders|results|messages|bundles|servers)(?:…|\.\.\.)$/i, (_, noun) => `正在加载${mapEntityPlural(noun)}…`],
    [/^No\s+(remote\s+)?(plugins|skills|rules|automations|credentials|conversations|projects|workspaces|branches|hosts|models|tools|agents|files|folders|results|messages|bundles|servers)\s+found(\s+for)?$/i, (_, remote, noun, tail) => `${tail ? '未找到匹配的' : '未找到'}${remote ? '远程' : ''}${mapEntityPlural(noun)}`],
    [/^No\s+remote\s+(plugins|skills|rules|automations|credentials|conversations|projects|workspaces|branches|hosts|models|tools|agents|files|folders|results|messages|bundles|servers)$/i, (_, noun) => `暂无远程${mapEntityPlural(noun)}`],
    [/^On\s+top\s+of\s+those\s+defaults,\s*(.+?)\s+requests\s+the\s+access\s+below\.$/i, '除上述默认权限外，$1 还请求以下访问权限。'],
    [/^React\s+with\s+([^\r\n]{1,32})$/i, '用 $1 回应'],
    [/^Relaunch\s+(.+?)\s+to\s+finish\s+Screen\s+Recording\.$/i, '请重启 $1 以完成屏幕录制权限配置。'],
    [/^Retrying\s+transcription\s+\(attempt\s+(\d+)\)(?:…|\.\.\.)$/i, '正在重试转写（第 $1 次尝试）…'],
    [/^Changes\s+take\s+effect\s+after\s+restarting\s+(.+?)\.$/i, '重启 $1 后更改生效。'],
    [/^Context\s+window\s+about\s+(\d+(?:\.\d+)?)%\s+full,\s*compacted\s+since\s+the\s+last\s+response$/i, '上下文窗口约占用 $1%（自上次回复后已压缩）'],
    [/^Context\s+window\s+(\d+(?:\.\d+)?)%\s+full$/i, '上下文窗口已占用 $1%'],
    [/^Live\s+browser\s+view\s+unavailable:\s*(.+)$/i, '实时浏览器视图不可用：$1'],
    [/^Redeemed\s+(.+?)!\s+(.+?)\s+(?:is|are)\s+back\s+to\s+100%\.$/i, '已兑换 $1！$2 已恢复至 100%。'],
    [/^Saved\s+Gemini\s+API\s+key\s+ending\s+in\s+([^\r\n]{1,16})$/i, '已保存尾号为 $1 的 Gemini API 密钥'],
    [/^Trust\s+folders\s+in\s+(.+?)\?$/i, '是否信任 $1 中的文件夹？'],
    [/^Use\s+banked\s+reset\s*\((\d+)\s+left\)$/i, '使用预存重置（剩余 $1 次）'],
    [/^Rule\s+(\d+)$/i, '规则 $1'],
    [/^Running:\s*(.+)$/i, '正在运行：$1'],
    [/^⚠️\s*Failed\s+to\s+render\s+Mermaid\s+diagram:\s*(.+)$/i, '⚠️ 渲染 Mermaid 图表失败：$1'],
    [/^⚠️\s*Failed\s+to\s+render\s+LaTeX:\s*(.+)$/i, '⚠️ 渲染 LaTeX 公式失败：$1'],
    [/^[“"](.+?)[”"]\s+isn['’]t\s+a\s+valid\s+folder\s+name\.$/, '“$1”不是有效的文件夹名称。'],
    [/^(.+?)\.\s+Starting\s+in\s+local\s+workspace\.$/, '$1，正在本地工作区中启动。'],
    [/^(.+?)\.\s*Click\s+to\s+retry\.$/i, (_, msg) => `${dictLookup(msg.trim()) || msg.trim()}。点击重试。`],
    [/^(.+?)\.\s*Switch\s+microphone\.$/i, '$1。切换麦克风。'],
    [/^(.+?)\s+\(disabled\s+by\s+admin\)$/i, '$1（已由管理员禁用）'],
    [/^(.+?)\s+\(Experimental\)$/i, '$1（实验性）'],
    [/^(.+?)\s+\(Disabled\)$/i, '$1（已禁用）'],
    [/^(.+?)\s+\(Remote\)$/, '$1（远程）'],
    [/^(?!.+\b(?:been|was|were|is|are|be|has|have|had)\s+archived$)([^\r\n.!?]{1,48})\s+archived$/, '$1 已归档'],
    [/^(?!.+\b(?:been|was|were|is|are|be|has|have|had)\s+deleted$)([^\r\n.!?]{1,48})\s+deleted$/, '$1 已删除'],
  ];

  // 仅针对按钮与控件属性（title / aria-label / placeholder）的动态前缀动作规则，防止正文误命中
  const ATTR_DYNAMIC_RULES = [
    [/^(.+?)\.\s+(Show|Hide)\s+plan$/i, (_, summary, act) => `${computeTextTranslation(summary.trim(), null) || summary.trim()}。${/hide/i.test(act) ? '隐藏' : '展开'}计划`],
    [/^Conversation:\s*(.+)$/i, '对话：$1'],
    [/^Workspace:\s*(.+)$/i, '工作区：$1'],
    [/^Blocked:\s*(.+)$/i, '已阻止：$1'],
    [/^Delete\s+side\s+question:\s*(.+)$/i, '删除顺便提问：$1'],
    [/^Edit\s+side\s+question\s+title:\s*(.+)$/i, '编辑顺便提问标题：$1'],
    [/^Edit\s+(.+?)\s+in\s+chat$/i, '在对话中编辑 $1'],
    [/^(Enable|Disable)\s+(.+?)\s+tool\s+for\s+(.+)$/i, (_, act, tool, srv) => `${/disable/i.test(act) ? '禁用' : '启用'} ${srv} 的 ${tool} 工具`],
    [/^Enable\s*&\s*apply\s+(.+)$/i, '启用并应用 $1'],
    [/^Enabling\s+(.+)$/i, '正在启用 $1'],
    [/^Add\s*&\s*apply\s+(.+)$/i, '添加并应用 $1'],
    [/^Enter\s+(.+?)\s+name(?:\.\.\.|…)$/i, (_, kind) => `输入${dictLookup(kind.trim()) || kind.trim()}名称…`],
    [/^Couldn['’]t\s+load\s+(.+?)\s+title$/i, '无法加载 $1 标题'],
    [/^Move\s+(.+?)\s+(up|down|left|right)$/i, (_, item, dir) => `将 ${item} 向${{ up: '上', down: '下', left: '左', right: '右' }[dir.toLowerCase()] || dir}移动`],
    [/^Retry\s+loading\s+sign-in\s+for\s+(.+)$/i, '重试加载 $1 的登录状态'],
    [/^Open\s+conversation\s+([A-Za-z0-9_-]+)$/i, '打开对话 $1'],
    [/^Open\s+(.+)$/, '打开 $1'],
    [/^Close\s+(.+)$/, '关闭 $1'],
    [/^Delete\s+(.+)$/, '删除 $1'],
    [/^Remove\s+(.+)$/, '移除 $1'],
    [/^Dismiss:\s*(.+)$/i, '忽略：$1'],
    [/^Revoke\s+all:\s*(.+)$/i, '全部撤销：$1'],
    [/^Revoke:\s*(.+)$/i, '撤销：$1'],
    [/^Applied\s+(.+)$/i, '已应用 $1'],
    [/^Apply\s+(.+)$/i, '应用 $1'],
    [/^Artifact\s+image\s+(.+)$/i, 'Artifact 图片 $1'],
    [/^Authorization\s+code\s+for\s+(.+)$/i, '$1 的授权码'],
    [/^Disconnect\s+(.+)$/i, '断开 $1'],
    [/^Reconnect\s+(.+)$/i, '重新连接 $1'],
    [/^Connect\s+(.+)$/i, '连接 $1'],
    [/^Make\s+(.+?)\s+the\s+default\s+(.+?)\s+account$/i, '将 $1 设为默认 $2 账号'],
    [/^New\s+secret\s+for\s+(.+)$/i, '$1 的新密钥'],
    [/^Secret\s+for\s+a\s+new\s+(.+?)\s+account$/i, '新 $1 账号的密钥'],
    [/^Secret\s+for\s+(.+)$/i, '$1 的密钥'],
    [/^Plan,\s*(\d+)\s+of\s+(\d+)\s+steps\s+done$/i, '计划，已完成 $1 / $2 步'],
    [/^Comment\s+on\s+page\s+(\d+)$/i, '第 $1 页的评论'],
    [/^Bounding\s+box\s+on\s+page\s+(\d+)$/i, '第 $1 页的选框'],
    [/^Search\s+match\s+on\s+page\s+(\d+)$/i, '第 $1 页的搜索匹配'],
    [/^Go\s+to\s+page\s+(\d+)$/i, '跳转到第 $1 页'],
    [/^Go\s+to\s+slide\s+(\d+)$/i, '跳转到第 $1 张幻灯片'],
    [/^Page\s+(\d+)\s+failed\s+to\s+load$/i, '第 $1 页加载失败'],
    [/^Edit\s+comment:\s*(.+)$/i, '编辑评论：$1'],
    [/^View\s+Diff\s+for\s+(.+)$/i, '查看 $1 的差异'],
    [/^View\s+([^\r\n]+?)\s+full\s+screen$/i, '全屏查看 $1'],
    [/^View\s+(.+)$/, '查看 $1'],
    [/^Downloads,\s*(\d+)%\s+complete$/i, '下载，已完成 $1%'],
    [/^Show\s+(.+?)\s+in\s+folder$/i, '在文件夹中显示 $1'],
    [/^Show\s+(.+)$/, '显示 $1'],
    [/^Cancel\s+(.+)$/i, '取消 $1'],
    [/^Copied\s+link\s+to\s+(.+)$/i, '已复制 $1 的链接'],
    [/^Copy\s+link\s+to\s+(.+)$/i, '复制 $1 的链接'],
    [/^Copy\s+(.+)$/i, '复制 $1'],
    [/^Cost\s+summary:\s*(.+)$/i, '费用摘要：$1'],
    [/^Details\s+for\s+(.+)$/i, '$1 的详情'],
    [/^Edit\s+(.+?)\s+name$/i, '编辑$1名称'],
    [/^Enable\s+(.+)$/, '启用 $1'],
    [/^Environment:\s*(.+)$/i, '运行环境：$1'],
    [/^Filter\s+skills\s+and\s+rules:\s*(.+)$/i, '筛选技能与规则：$1'],
    [/^Fix\s+with\s+Agent:\s*(.+)$/i, '使用 Agent 修复：$1'],
    [/^Image\s+(\d+)$/i, '图片 $1'],
    [/^Image:\s*(.+)$/i, '图片：$1'],
    [/^Install\s+(.+)$/i, '安装 $1'],
    [/^Label\s+for\s+(.+)$/i, '$1 的标签'],
    [/^More\s+options\s+for\s+(.+)$/i, '$1 的更多选项'],
    [/^More\s+for\s+(.+)$/i, '$1 的更多选项'],
    [/^Pause\s+(.+)$/, '暂停 $1'],
    [/^Plugins\s+in\s+(.+)$/i, '$1 中的插件'],
    [/^Preview\s+(.+)$/, '预览 $1'],
    [/^Question\s+(\d+)\s+of\s+(\d+)$/i, '第 $1 / $2 个问题'],
    [/^Reply\s+in\s+thread\s+to\s+(.+)$/i, '在线程中回复 $1'],
    [/^Replace\s+(.+)$/, '替换 $1'],
    [/^Reset\s+(.+?)\s+to\s+default$/i, '将 $1 重置为默认'],
    [/^Restart\s+(.+)$/, '重启 $1'],
    [/^Resume\s+(.+)$/, '恢复 $1'],
    [/^Retry\s+loading\s+([^\r\n]+?)\s+configuration$/i, '重试加载 $1 配置'],
    [/^Retry\s+loading\s+(.+)$/i, '重试加载 $1'],
    [/^Retry\s+uploading\s+(.+)$/i, '重试上传 $1'],
    [/^Scroll\s+to:\s*(.+?)\s+on\s+page\s+(\d+)$/i, '滚动至第 $2 页：$1'],
    [/^See\s+more\s+([^\r\n]{1,40})$/i, (_, noun) => `查看更多${mapEntityPlural(noun)}`],
    [/^Send\s+now:\s*(.+)$/i, '立即发送：$1'],
    [/^Stop\s+(\d+)\s+selected$/i, '停止已选的 $1 项'],
    [/^Stop\s+(.+)$/i, '停止 $1'],
    [/^Switch\s+environment\s+\(([^)\r\n]+)\)$/i, '切换运行环境 ($1)'],
    [/^Thread:\s*([^\r\n]+)$/i, '线程：$1'],
    [/^Toggle\s+(.+)$/i, '切换 $1'],
    [/^Unpin\s+(.+)$/, '取消置顶 $1'],
    [/^Upload\s+failed\s+for\s+(.+)$/i, '上传 $1 失败'],
    [/^User\s+uploaded\s+media\s+(\d+)$/i, '用户上传的媒体 $1'],
    [/^Account\s+this\s+MCP\s+server\s+uses:\s*(.+)$/i, '此 MCP 服务器使用的账号：$1'],
    [/^Configure\s+(.+?),\s+values\s+missing$/i, '配置 $1（缺少必填值）'],
    [/^Add\s+shortcut\s+for\s+(.+)$/i, '为 $1 添加快捷键'],
    [/^Adding\s+(.+)$/, '正在添加 $1'],
    [/^Add\s+(.+)$/, '添加 $1'],
    [/^Recording\s+shortcut\s+for\s+(.+?)\.\s*Press\s+keys\s+to\s+bind,\s*Enter\s+to\s+save,\s*Escape\s+to\s+cancel\.$/i, '正在录制 $1 的快捷键。请按键绑定，按 Enter 保存，按 Escape 取消。'],
    [/^Conversation\s+([A-Za-z0-9_-]+)$/i, '对话 $1'],
    [/^GitHub:\s*(.+)$/i, 'GitHub：$1'],
    [/^(.+?),\s+voice\s+(\d+)\s+of\s+(\d+)$/i, '$1，第 $2 / $3 个语音'],
    [/^(.+?),\s+setup\s+required$/i, '$1，需要配置'],
    [/^(.+?),\s+error$/i, '$1，错误'],
    [/^(.+?),\s+showing\s+(\d+)\s+of\s+(\d+)$/i, (_, label, a, b) => `${dictLookup(label.trim()) || label.trim()}，当前显示 ${a} / ${b}`],
    [/^(.+?)\.\s+Switch\s+mic$/i, '$1。切换麦克风'],
    [/^(.+?)\.\s+View\s+site\s+information$/i, '$1。查看站点信息'],
    [/^(.+?)\.\s+Show\s+in\s+(.+)$/i, (_, q, target) => `${q}。在 ${dictLookup(target.trim()) || target.trim()} 中显示`],
    [/^(.+?)\s+download\s+progress$/i, '$1 下载进度'],
    [/^(.+?)\s+(?:\u2014|--|-)\s+restore\s+split\s+view$/i, (_, label) => `${dictLookup(label.trim()) || label.trim()} — 恢复分屏视图`],
    [/^(.+?)\s+\(incompatible\s+with\s+current\s+filter\)$/i, '$1（与当前筛选条件不兼容）'],
    [/^(.+?)\s+\(excluded\s+by\s+current\s+filter\)$/i, '$1（已被当前筛选条件排除）'],
    [/^(.+?)\s+CEL\s+values$/i, '$1 CEL 值'],
    [/^(.+?)\s+color\s+picker$/i, (_, name) => `${dictLookup(name.trim()) || name.trim()}颜色选择器`],
    [/^(.+?)\s+header$/i, (_, label) => `${dictLookup(label.trim()) || label.trim()}标题栏`],
    [/^(.+?)\s+tab,\s*(.+)$/i, (_, t, status) => `${dictLookup(t.trim()) || t.trim()}标签页，${dictLookup(status.trim()) || status.trim()}`],
    [/^(.+?)\s+tab$/i, (_, t) => `${dictLookup(t.trim()) || t.trim()}标签页`],
    [/^(.+?):\s*([\d,]+)\s+tokens$/i, (_, label, n) => `${dictLookup(label.trim()) || label.trim()}：${n} tokens`],
    [/^Live\s+tab\s+of\s+(.+)$/i, '$1 的实时标签页'],
    [/^Permission\s+for\s+(.+)$/i, '$1 的权限'],
    [/^(Mute|Unmute)\s+(Antigravity|Jetski)$/i, (_, act, app) => `${/^un/i.test(act) ? '取消静音' : '静音'} ${app}`],
    [/^(.+?)\s+failed$/i, (_, label) => `${dictLookup(label.trim()) || label.trim()}失败`],
  ];

  const GENERAL_DYNAMIC_INDEX = buildRuleIndex(GENERAL_DYNAMIC_RULES);
  const ATTR_DYNAMIC_INDEX = buildRuleIndex(ATTR_DYNAMIC_RULES);

  const KEY_SHORTCUT_RULES = [
    [RE_KEY_QUEUES_AFTER, '$1 当前轮次结束后排队发送'],
    [RE_KEY_SENDS_IMMEDIATELY, '$1 立即发送'],
    [RE_KEY_EMPTY_NEXT_QUEUE, '$1 输入为空时发送队列下一条'],
  ];

  const computeTextTranslation = (raw, contextEl) => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;

    let replacement = dictLookup(trimmed);
    if (typeof replacement !== 'string' && trimmed.endsWith('.')) {
      const withoutDot = dictLookup(trimmed.slice(0, -1));
      if (typeof withoutDot === 'string') {
        replacement = withoutDot.endsWith('。') ? withoutDot : `${withoutDot}。`;
      }
    }
    if (typeof replacement === 'string') {
      return replaceTrimmed(raw, trimmed, replacement);
    }

    if (!RE_HAS_ALPHA.test(trimmed)) return null;

    if (trimmed.length <= 36 && trimmed.includes('·')) {
      const mEffCtx = trimmed.match(RE_EFFORT_WITH_CTX);
      if (mEffCtx) {
        const effZh = EFFORT_MAP[mEffCtx[1].replace(/\s+/g, ' ').toLowerCase()] || mEffCtx[1];
        return replaceTrimmed(raw, trimmed, `${effZh} · ${mEffCtx[2].trim()}`);
      }
    }

    const c0 = trimmed.charCodeAt(0);
    if (c0 >= 48 && c0 <= 57) {
      const mWinComb = trimmed.match(RE_WINDOW_LIMIT_COMBINED);
      if (mWinComb) {
        const u = UNIT_MAP_SHORT[mWinComb[2].toLowerCase()] || mWinComb[2];
        return replaceTrimmed(raw, trimmed, `${mWinComb[1]} ${u}限额，${formatCompactDurationZh(mWinComb[3])}后重置`);
      }
      const mWin = trimmed.match(RE_WINDOW_LIMIT);
      if (mWin) {
        const u = UNIT_MAP_SHORT[mWin[2].toLowerCase()] || mWin[2];
        return replaceTrimmed(raw, trimmed, `${mWin[1]} ${u}限额`);
      }
      const mRel = trimmed.match(RE_REL_TIME);
      if (mRel) {
        const unit = REL_UNIT_MAP[mRel[2].toLowerCase()] || mRel[2];
        return replaceTrimmed(raw, trimmed, `${mRel[1]} ${unit}前`);
      }
      const mMediaAtt = trimmed.match(RE_MEDIA_ATTACHMENTS);
      if (mMediaAtt) {
        const mediaMap = { image: '图片', audio: '音频', video: '视频' };
        const mediaZh = mediaMap[mMediaAtt[2].toLowerCase()] || mMediaAtt[2];
        return replaceTrimmed(raw, trimmed, `${mMediaAtt[1]} 个${mediaZh}附件`);
      }
      const digitHit = matchRuleList(trimmed, DIGIT_TEMPLATE_RULES);
      return digitHit !== null ? replaceTrimmed(raw, trimmed, digitHit) : null;
    }

    if (c0 === 43) {
      if (RE_PLUS_ATTACHMENTS.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_PLUS_ATTACHMENTS, '+$1 个附件'));
      }
      const mPlusMore = trimmed.match(RE_PLUS_MORE);
      if (mPlusMore) {
        return replaceTrimmed(
          raw,
          trimmed,
          mPlusMore[2] ? `+${mPlusMore[1]} 更多（显示全部）` : `+${mPlusMore[1]} 更多`,
        );
      }
      return null;
    }

    const firstUpper = trimmed[0].toUpperCase();
    if (firstUpper === 'N' && trimmed.toLowerCase() === 'now' && contextEl?.closest?.('time')) {
      return replaceTrimmed(raw, trimmed, '刚刚');
    }
    if (firstUpper === 'S') {
      const sHit = matchRuleList(trimmed, S_PREFIX_RULES);
      if (sHit !== null) return replaceTrimmed(raw, trimmed, sHit);
      if (!isInHeaderOrBreadcrumb(contextEl)) {
        const mSearch = trimmed.match(RE_EPHEMERAL_ACTIVE);
        if (mSearch) return replaceTrimmed(raw, trimmed, formatActiveEphemeral(mSearch));
      }
    } else if (firstUpper === 'P') {
      if (RE_PERM_DELETE.test(trimmed)) {
        return replaceTrimmed(
          raw,
          trimmed,
          trimmed.replace(RE_PERM_DELETE, (_, target, cnt) => `永久删除 ${target} 及 ${cnt} 个进行中的对话。`),
        );
      }
    } else if (firstUpper === 'W' || firstUpper === 'M') {
      const namedHit = formatNamedLimitResets(trimmed);
      if (namedHit !== null) return replaceTrimmed(raw, trimmed, namedHit);
      if (firstUpper === 'W') {
        if (RE_WORKING_SEC.test(trimmed)) {
          return replaceTrimmed(raw, trimmed, trimmed.replace(RE_WORKING_SEC, '正在处理 · $1s'));
        }
        const mWaitApp = trimmed.match(RE_WAITING_APPROVAL_TO);
        if (mWaitApp) {
          const actRaw = mWaitApp[1].trim();
          const actZh = APPROVAL_ACTION_MAP[actRaw.toLowerCase()] || actRaw;
          const target = mWaitApp[2] ? mWaitApp[2].trim() : '';
          return replaceTrimmed(raw, trimmed, `正在等待批准${actZh}${target ? `：${target}` : ''}`);
        }
        if (RE_WORKED_FOR_UPDATES.test(trimmed)) {
          return replaceTrimmed(
            raw,
            trimmed,
            trimmed.replace(RE_WORKED_FOR_UPDATES, (_, dur, cnt) => `已工作 ${dur.trim()} · ${cnt} 条进展`),
          );
        }
        if (RE_WORKED_FOR.test(trimmed)) {
          return replaceTrimmed(raw, trimmed, trimmed.replace(RE_WORKED_FOR, '已工作 $1'));
        }
        if (RE_WAITING_CMD_SEC.test(trimmed)) {
          return replaceTrimmed(raw, trimmed, trimmed.replace(RE_WAITING_CMD_SEC, '正在等待命令完成（最多 $1 秒）'));
        }
        const mWel = trimmed.match(RE_HOME_WELCOME_NAME);
        if (mWel) return replaceTrimmed(raw, trimmed, `欢迎回来，${mWel[1].trim()}。我们从哪里继续？`);
        const mWorkLocal = trimmed.match(RE_WORK_LOCALLY_ON);
        if (mWorkLocal) return replaceTrimmed(raw, trimmed, `在本地 ${mWorkLocal[1].trim()} 中工作`);
        const mWorkFrom = trimmed.match(RE_WORKTREE_FROM);
        if (mWorkFrom) {
          return replaceTrimmed(
            raw,
            trimmed,
            mWorkFrom[2]
              ? `从 ${mWorkFrom[1].trim()} 创建 Worktree，并复用 ${mWorkFrom[2].trim()}`
              : `从 ${mWorkFrom[1].trim()} 创建 Worktree`,
          );
        }
        const mWorkIn = trimmed.match(RE_WORK_IN_TARGET);
        if (mWorkIn) return replaceTrimmed(raw, trimmed, `在 ${mWorkIn[1].trim()} 中工作`);
      } else if (RE_MARKED_READ.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_MARKED_READ, '已将 $1 个对话标为已读'));
      }
    } else if (firstUpper === 'T') {
      if (RE_THOUGHT_FOR.test(trimmed)) return replaceTrimmed(raw, trimmed, trimmed.replace(RE_THOUGHT_FOR, '已思考 $1'));
      if (RE_THINKING_FOR.test(trimmed)) return replaceTrimmed(raw, trimmed, trimmed.replace(RE_THINKING_FOR, '已思考 $1'));
      if (RE_DELETE_RECORDINGS_CONFIRM.test(trimmed)) {
        return replaceTrimmed(
          raw,
          trimmed,
          trimmed.replace(
            RE_DELETE_RECORDINGS_CONFIRM,
            '这将从您的设备中删除 $1 条通话录音（$2），此操作无法撤销。',
          ),
        );
      }
    } else if (firstUpper === 'E' || firstUpper === 'R' || firstUpper === 'L') {
      if (firstUpper === 'R') {
        const mResets = trimmed.match(RE_RESETS_IN);
        if (mResets) return replaceTrimmed(raw, trimmed, `${formatCompactDurationZh(mResets[1])}后重置`);
      }
      if (RE_EPHEMERAL_SUMMARY.test(trimmed)) {
        const translatedSummary = trimmed
          .split(/,\s*/)
          .map((part) => translateEphemeralClause(part))
          .join('、');
        return replaceTrimmed(raw, trimmed, translatedSummary);
      }
      const inHdr = isInHeaderOrBreadcrumb(contextEl);
      if (!inHdr) {
        const mActive = trimmed.match(RE_EPHEMERAL_ACTIVE);
        if (mActive) return replaceTrimmed(raw, trimmed, formatActiveEphemeral(mActive));
      }
      if (firstUpper === 'R') {
        if (RE_RUNNING_FOR.test(trimmed)) return replaceTrimmed(raw, trimmed, trimmed.replace(RE_RUNNING_FOR, '已运行 $1'));
        if (!inHdr && RE_RUNNING_CMD.test(trimmed)) {
          return replaceTrimmed(raw, trimmed, trimmed.replace(RE_RUNNING_CMD, (_, cmd) => `正在运行 ${cmd}`));
        }
      }
    } else if (firstUpper === 'D') {
      const namedHit = formatNamedLimitResets(trimmed);
      if (namedHit !== null) return replaceTrimmed(raw, trimmed, namedHit);
      if (RE_DELETED_RECORDINGS.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_DELETED_RECORDINGS, '已删除 $1 条录音 ($2)'));
      }
    } else if (firstUpper === 'U') {
      if (RE_USING_BROWSER_DETAIL_SEC.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_USING_BROWSER_DETAIL_SEC, '正在操作浏览器 · $1 ($2s)'));
      }
      if (RE_USING_BROWSER_DETAIL.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_USING_BROWSER_DETAIL, '正在操作浏览器 · $1'));
      }
      if (RE_USING_BROWSER_SEC.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_USING_BROWSER_SEC, '正在操作浏览器 ($1s)'));
      }
      if (RE_UP_NEXT_COUNT.test(trimmed)) return replaceTrimmed(raw, trimmed, trimmed.replace(RE_UP_NEXT_COUNT, '接下来 · $1'));
      const mLocalClone = trimmed.match(RE_USES_LOCAL_CLONE);
      if (mLocalClone) return replaceTrimmed(raw, trimmed, `使用本地克隆：${mLocalClone[1].trim()}`);
      const mUpd = trimmed.match(RE_UPDATED_AT);
      if (mUpd) return replaceTrimmed(raw, trimmed, formatUpdatedAtZh(mUpd[1], mUpd[2]));
    } else if (firstUpper === 'V') {
      const mVer = trimmed.match(RE_ARIA_VERSION);
      if (mVer) return replaceTrimmed(raw, trimmed, `版本 ${mVer[1].trim()}`);
    } else if (firstUpper === 'Z') {
      if (RE_ZIPPING_FOLDER.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_ZIPPING_FOLDER, (_, folder) => `正在打包 ${folder}…`));
      }
    } else if (firstUpper === 'N') {
      if (trimmed === 'New' || trimmed === 'NEW') {
        const btn = contextEl && contextEl.closest && contextEl.closest('button');
        const isActionBtn = Boolean(
          btn &&
            !btn.hasAttribute('data-model-label') &&
            !(contextEl && contextEl.closest && contextEl.closest('[data-testid*="model-selector"]')) &&
            (btn.textContent || '').replace(/\badd\b|\+/gi, '').trim() === trimmed,
        );
        return replaceTrimmed(raw, trimmed, isActionBtn ? '新建' : '新');
      }
    } else if (firstUpper === 'O') {
      if (RE_ORCHESTRATOR_MODEL.test(trimmed)) {
        return replaceTrimmed(raw, trimmed, trimmed.replace(RE_ORCHESTRATOR_MODEL, '编排器 ($1)'));
      }
    } else if (firstUpper === 'Y') {
      const mUsed = trimmed.match(RE_USED_LIMIT);
      if (mUsed) {
        const degreeMap = { some: '部分', all: '全部', most: '大部分' };
        const degree = degreeMap[mUsed[1].toLowerCase()] || mUsed[1];
        const type = LIMIT_TYPE_MAP[mUsed[2].toLowerCase()] || mUsed[2];
        const timeStr = mUsed[3]
          .replace(/\.$/, '')
          .replace(/(\d+)\s*days?/gi, '$1 天')
          .replace(/(\d+)\s*hours?/gi, '$1 小时')
          .replace(/(\d+)\s*minutes?/gi, '$1 分钟')
          .replace(/(\d+)\s*seconds?/gi, '$1 秒')
          .replace(/,\s*/g, ' ')
          .trim();
        return replaceTrimmed(raw, trimmed, `您已消耗${degree}${type}额度，将在 ${timeStr} 后完全重置。`);
      }
      const mNotUsed = trimmed.match(RE_NOT_USED_LIMIT);
      if (mNotUsed) {
        const type = LIMIT_TYPE_MAP[mNotUsed[1].toLowerCase()] || mNotUsed[1];
        return replaceTrimmed(raw, trimmed, `您尚未消耗任何${type}额度。`);
      }
      if (RE_QUOTA_RESET_SWITCH.test(trimmed)) {
        return replaceTrimmed(
          raw,
          trimmed,
          trimmed.replace(
            RE_QUOTA_RESET_SWITCH,
            (_, m, dt) => `您的 ${dictLookup(m.trim()) || m.trim()} 配额将于 ${dt} 重置，请切换至其他可用模型以继续。`,
          ),
        );
      }
      if (RE_QUOTA_REACHED_SWITCH.test(trimmed)) {
        return replaceTrimmed(
          raw,
          trimmed,
          trimmed.replace(
            RE_QUOTA_REACHED_SWITCH,
            (_, m) => `您的 ${dictLookup(m.trim()) || m.trim()} 配额已用尽，请切换至其他可用模型以继续。`,
          ),
        );
      }
      const mNeedCred = trimmed.match(RE_NEED_CREDITS_MODEL);
      if (mNeedCred) {
        const amtPart = mNeedCred[1] ? `至少 ${mNeedCred[1]} 点` : '更多';
        const modName = mNeedCred[2].trim() === 'this model' ? '该模型' : dictLookup(mNeedCred[2].trim()) || mNeedCred[2].trim();
        let out = `发送消息需要${amtPart} AI 点数。若需立即继续使用 ${modName}，请购买更多 AI 点数。`;
        if (mNeedCred[3]) out += ` 您套餐的基础配额将于 ${mNeedCred[3]} 刷新。`;
        if (/enable AI Credit overages/i.test(trimmed)) out += ' 若需立即继续使用该模型，请开启 AI 点数超额使用。';
        return replaceTrimmed(raw, trimmed, out);
      }
      if (RE_BASELINE_QUOTA_REFRESH.test(trimmed)) {
        return replaceTrimmed(
          raw,
          trimmed,
          trimmed.replace(RE_BASELINE_QUOTA_REFRESH, '您套餐的基础配额将于 $1 刷新。'),
        );
      }
      const mPlan = trimmed.match(/^Your\s+plan:\s*(.+)$/i);
      if (mPlan) {
        return replaceTrimmed(raw, trimmed, `当前方案：${mPlan[1].trim()}`);
      }
    } else if (firstUpper === 'H') {
      const mHey = trimmed.match(RE_HOME_HEY_NAME);
      if (mHey) return replaceTrimmed(raw, trimmed, `嗨，${mHey[1].trim()}，今天想做点什么？`);
    } else if (firstUpper === 'G') {
      const mGood = trimmed.match(RE_HOME_GOOD_SEE_NAME);
      if (mGood) return replaceTrimmed(raw, trimmed, `很高兴见到你，${mGood[1].trim()}。接下来做什么？`);
    } else if (firstUpper === 'A') {
      const mAutoFig = trimmed.match(RE_AUTO_FIG_WORKSPACE);
      if (mAutoFig) {
        return replaceTrimmed(
          raw,
          trimmed,
          `对话开始时自动新建 ${mAutoFig[1]} 工作区${mAutoFig[2] ? `，从 ${mAutoFig[2].trim()} 创建 Worktree` : ''}${mAutoFig[3] ? `，并复用 ${mAutoFig[3].trim()}` : ''}`,
        );
      }
    }

    if (trimmed.length < 220 && trimmed.includes('offload routine steps')) {
      const mOffload = trimmed.match(RE_MODEL_OFFLOAD_DESC);
      if (mOffload) {
        return replaceTrimmed(
          raw,
          trimmed,
          `可将常规步骤分流至 ${mOffload[2]} 执行的 ${mOffload[1]} 编排模型。保持 ${mOffload[3]} 同等质量，消耗更少 Token。`,
        );
      }
    }
    if (trimmed.length < 160 && trimmed.includes('removed from Antigravity')) {
      const mRemoved = trimmed.match(RE_MODEL_REMOVED_ON);
      if (mRemoved) {
        return replaceTrimmed(raw, trimmed, `${mRemoved[1].trim()} 将于 ${formatEnglishDateZh(mRemoved[2])}从 Antigravity 下线。`);
      }
    }
    if (trimmed.length < 80 && (firstUpper === 'G' || firstUpper === 'C' || firstUpper === 'O')) {
      const mPeriodLim = trimmed.match(RE_MODEL_PERIOD_LIMIT);
      if (mPeriodLim) {
        const pZh = NAMED_PERIOD_MAP[mPeriodLim[2].toLowerCase()] || mPeriodLim[2];
        return replaceTrimmed(raw, trimmed, `${mPeriodLim[1].trim()} ${pZh}限额`);
      }
    }
    if (trimmed.length < 64) {
      const keyHit = matchRuleList(trimmed, KEY_SHORTCUT_RULES);
      if (keyHit !== null) return replaceTrimmed(raw, trimmed, keyHit);
    }

    if (trimmed.length >= 4 && trimmed.length <= 320) {
      const dynHit = matchRuleList(trimmed, GENERAL_DYNAMIC_INDEX);
      if (dynHit !== null) return replaceTrimmed(raw, trimmed, dynHit);
    }

    return null;
  };

  const resolveAttrTranslation = (atrim, el) => {
    const directHit = dictLookup(atrim);
    if (typeof directHit === 'string') return directHit;

    const mModel = atrim.match(RE_ARIA_MODEL);
    if (mModel) {
      let mName = mModel[1].trim();
      if (mName === 'Select model' || mName === 'Select Model') return '模型，当前：选择模型';
      const directModelZh = dictLookup(mName) || computeTextTranslation(mName, el);
      if (directModelZh) {
        mName = directModelZh;
      } else {
        const mEff = mName.match(RE_EFFORT_SUFFIX);
        if (mEff) {
          const effRaw = mEff[2] || mEff[3];
          const effZh = EFFORT_MAP[effRaw.replace(/\s+/g, ' ').toLowerCase()] || effRaw;
          const baseRaw = mEff[1].trim();
          const baseZh = dictLookup(baseRaw) || computeTextTranslation(baseRaw, el) || baseRaw;
          const ctxTail = mEff[4] ? ` · ${mEff[4].trim()}` : '';
          mName = baseZh + (mEff[2] ? ` (${effZh})` : ` · ${effZh}`) + ctxTail;
        }
      }
      return `模型，当前：${mName}`;
    }

    const lookupPerm = (s) => dictLookup(s) || dictLookup(s.charAt(0).toUpperCase() + s.slice(1)) || s;
    const mPermSel = atrim.match(RE_ARIA_PERM_SEL);
    if (mPermSel) return `权限模式，当前：${lookupPerm(mPermSel[1].trim())}`;

    const mPermFixed = atrim.match(RE_ARIA_PERM_FIXED);
    if (mPermFixed) {
      const pMode = mPermFixed[1].trim();
      const rawNote = (mPermFixed[2] || mPermFixed[3] || '').trim();
      if (!rawNote) return `权限模式：${lookupPerm(pMode)}`;
      const mappedNote =
        rawNote.toLowerCase() === 'cannot be changed mid-conversation'
          ? '对话中途无法更改'
          : dictLookup(rawNote) || computeTextTranslation(rawNote, el) || rawNote;
      return `权限模式：${lookupPerm(pMode)}（${mappedNote}）`;
    }

    const mGoTurn = atrim.match(RE_ARIA_GOTO_TURN);
    if (mGoTurn) return `跳转至第 ${mGoTurn[1]} / ${mGoTurn[2]} 轮对话`;

    const mTurn = atrim.match(RE_ARIA_TURN);
    if (mTurn) {
      if (mTurn[3] && mTurn[4]) return `第 ${mTurn[3]} / ${mTurn[4]} 轮对话`;
      const roleZh = mTurn[2].toLowerCase() === 'user' ? '用户' : 'Agent';
      return `第 ${mTurn[1]} 轮对话（${roleZh}）`;
    }

    const mOlder = atrim.match(RE_ARIA_LOAD_OLDER);
    if (mOlder) {
      if (mOlder[3] && mOlder[4]) {
        return `${/^no/i.test(mOlder[2]) ? '没有更早的消息' : '加载更早的消息'}（当前显示 ${mOlder[3]} / ${mOlder[4]}）`;
      }
      return `加载更早的 ${mOlder[1]} 轮对话`;
    }

    const mBranch = atrim.match(RE_ARIA_BRANCH);
    if (mBranch) {
      const bName = mBranch[1].trim();
      return `分支，当前：${bName === 'Select branch' ? '选择分支' : bName}`;
    }

    const mProj = atrim.match(RE_ARIA_PROJECT);
    if (mProj) {
      const pName = mProj[1].trim();
      return `选择项目，当前：${pName === 'No project' || pName === 'No Project' ? '未关联项目' : pName}`;
    }

    const mLoc = atrim.match(RE_ARIA_LOCATION);
    if (mLoc) {
      const locName = mLoc[1].trim();
      const mappedLoc =
        locName === 'This Computer' ? '本机' : locName === 'Remote' ? '远程' : dictLookup(locName) || locName;
      return `Agent 运行位置，当前：${mappedLoc}`;
    }

    const mVer = atrim.match(RE_ARIA_VERSION);
    if (mVer) return `版本 ${mVer[1].trim()}`;

    if (atrim === 'File' && el && el.classList && el.classList.contains('segmented')) {
      return '文件';
    }

    const textHit = computeTextTranslation(atrim, el);
    if (textHit !== null) return textHit;
    if (atrim.length <= 160) {
      return matchRuleList(atrim, ATTR_DYNAMIC_INDEX);
    }
    return null;
  };

  const translateTextNode = (node) => {
    const currentVal = node.nodeValue;
    if (!currentVal) {
      origTextMap.delete(node);
      missTextCache.delete(node);
      return;
    }

    const rec = origTextMap.get(node);
    if (rec && rec.lastVal === currentVal && rec.ver === VERSION) {
      return;
    }
    const parent = node.parentElement;
    if (!rec) {
      const miss = missTextCache.get(node);
      if (miss && miss.val === currentVal && miss.ver === VERSION && miss.parent === parent) {
        return;
      }
    }
    const origRaw = rec && rec.lastVal === currentVal ? rec.origRaw : currentVal;

    const nextVal = computeTextTranslation(origRaw, parent);
    if (nextVal !== null) {
      missTextCache.delete(node);
      const nextRec = { origRaw, lastVal: nextVal, ver: VERSION, selfPending: false };
      origTextMap.set(node, nextRec);
      if (node.nodeValue !== nextVal) {
        nextRec.selfPending = true;
        node.nodeValue = nextVal;
        Promise.resolve().then(() => {
          nextRec.selfPending = false;
        });
      }
    } else {
      if (rec) {
        if (rec.lastVal === currentVal) {
          node.nodeValue = origRaw;
        }
        origTextMap.delete(node);
      }
      missTextCache.set(node, { val: origRaw, ver: VERSION, parent });
    }
  };

  const translateSingleAttr = (el, attrName) => {
    const origDataAttr = `data-dxl-orig-${attrName}`;
    const lastDataAttr = `${origDataAttr}-last`;
    const verProp = `__dxl_attr_ver_${attrName}`;
    const cur = el.getAttribute(attrName);
    if (!cur) {
      if (el.hasAttribute(origDataAttr)) el.removeAttribute(origDataAttr);
      if (el.hasAttribute(lastDataAttr)) el.removeAttribute(lastDataAttr);
      delete el[verProp];
      const miss = checkedAttrCache.get(el);
      if (miss) delete miss[attrName];
      return;
    }
    const savedOrig = el.getAttribute(origDataAttr);
    const savedLast = el.getAttribute(lastDataAttr);
    if (savedOrig !== null && savedLast === cur && el[verProp] === VERSION) {
      return;
    }
    if (savedOrig === null && savedLast === null) {
      const miss = checkedAttrCache.get(el);
      if (miss && miss.__ver === VERSION && miss[attrName] === cur) {
        return;
      }
    }
    const origVal = savedOrig !== null && savedLast === cur ? savedOrig : cur;
    const trimmed = origVal.trim();
    const shouldSkipAttr = attrName === 'aria-label' && SKIP_ARIA_LABEL_VALUES.has(trimmed);
    const nextVal = shouldSkipAttr ? null : resolveAttrTranslation(trimmed, el);

    if (typeof nextVal === 'string') {
      const miss = checkedAttrCache.get(el);
      if (miss) delete miss[attrName];
      if (savedOrig !== origVal) el.setAttribute(origDataAttr, origVal);
      if (savedLast !== nextVal) el.setAttribute(lastDataAttr, nextVal);
      el[verProp] = VERSION;
      if (cur !== nextVal) {
        el.setAttribute(attrName, nextVal);
      }
    } else {
      if (savedOrig !== null && savedLast === cur) {
        el.setAttribute(attrName, savedOrig);
      }
      if (savedOrig !== null) el.removeAttribute(origDataAttr);
      if (savedLast !== null) el.removeAttribute(lastDataAttr);
      el[verProp] = VERSION;
      let miss = checkedAttrCache.get(el);
      if (!miss || miss.__ver !== VERSION) {
        miss = Object.create(null);
        miss.__ver = VERSION;
        checkedAttrCache.set(el, miss);
      }
      miss[attrName] = savedOrig !== null && savedLast === cur ? savedOrig : cur;
    }
  };

  const ATTR_NAMES = ['title', 'placeholder', 'aria-label'];
  const hasAnyTranslatableAttr = (el) =>
    Boolean(
      el.hasAttribute &&
        (el.hasAttribute('title') || el.hasAttribute('placeholder') || el.hasAttribute('aria-label')),
    );
  const translateElementAttrs = (el) => {
    if (!el || el.nodeType !== 1) return;
    for (let i = 0; i < ATTR_NAMES.length; i++) {
      translateSingleAttr(el, ATTR_NAMES[i]);
    }
  };

  const SHOW_EL = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;
  const SHOW_TXT = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  const ACCEPT = typeof NodeFilter !== 'undefined' ? NodeFilter.FILTER_ACCEPT : 1;
  const REJECT = typeof NodeFilter !== 'undefined' ? NodeFilter.FILTER_REJECT : 2;
  const SKIP = typeof NodeFilter !== 'undefined' ? NodeFilter.FILTER_SKIP : 3;

  const restoreProtectedNode = (rootNode) => {
    if (!rootNode) return;
    // 使用显式栈迭代，避免万层深嵌套保护子树递归触发 RangeError
    const stack = [rootNode];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 3) {
        const rec = origTextMap.get(node);
        if (rec) {
          if (node.nodeValue === rec.lastVal) {
            node.nodeValue = rec.origRaw;
          }
          origTextMap.delete(node);
        }
        missTextCache.delete(node);
        continue;
      }
      if (node.nodeType !== 1) continue;
      const allowFormAttrs = isFormAttrTarget(node) && canTranslateElementAttrs(node);
      if (!allowFormAttrs && node.hasAttribute) {
        for (let i = 0; i < ATTR_NAMES.length; i++) {
          const attrName = ATTR_NAMES[i];
          const origDataAttr = `data-dxl-orig-${attrName}`;
          const lastDataAttr = `${origDataAttr}-last`;
          if (node.hasAttribute(origDataAttr)) {
            const origVal = node.getAttribute(origDataAttr);
            const lastVal = node.getAttribute(lastDataAttr);
            if (lastVal !== null && node.getAttribute(attrName) === lastVal) {
              node.setAttribute(attrName, origVal);
            }
            node.removeAttribute(origDataAttr);
            node.removeAttribute(lastDataAttr);
            delete node[`__dxl_attr_ver_${attrName}`];
          }
        }
      }
      if (node.childNodes && node.childNodes.length) {
        for (let i = node.childNodes.length - 1; i >= 0; i--) {
          stack.push(node.childNodes[i]);
        }
      }
    }
  };

  const visitElement = (node, root) => {
    const excluded = root
      ? isExcludedElement(node)
      : Boolean((node.matches && node.matches(TEXT_EXCLUDE_SELECTOR)) || isElementEditable(node));
    if (excluded) {
      restoreProtectedNode(node);
      if (isFormAttrTarget(node) && canTranslateElementAttrs(node) && hasAnyTranslatableAttr(node)) {
        translateElementAttrs(node);
      }
      return REJECT;
    }
    if (hasAnyTranslatableAttr(node)) translateElementAttrs(node);
    return SKIP;
  };

  const walkerFilter = {
    acceptNode(node) {
      return node.nodeType === 1 ? visitElement(node, false) : ACCEPT;
    },
  };

  const scanAndTranslate = (root = document.body) => {
    if (!root) return;
    if (root.nodeType === 3) {
      if (root.parentElement && !isExcludedElement(root.parentElement)) {
        translateTextNode(root);
      } else {
        restoreProtectedNode(root);
      }
      return;
    }
    if (root.nodeType !== 1) return;
    if (visitElement(root, true) === REJECT) return;
    const walker = document.createTreeWalker(root, SHOW_EL | SHOW_TXT, walkerFilter);
    while (walker.nextNode()) {
      translateTextNode(walker.currentNode);
    }
  };

  const OBS_OPTS = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['title', 'aria-label', 'placeholder', 'contenteditable'],
  };

  const dirtyRoots = new Set();
  let observer = null;
  let observedBody = null;
  let rafId = 0;
  let fallbackTimer = 0;
  let pending = false;
  let initScanGen = 0;
  let initScanRafId = null;
  let initScanTimer = null;
  let pendingFullRescan = false;
  const initStack = [];

  const clearInitCallbacks = () => {
    if (initScanRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(initScanRafId);
    }
    if (initScanTimer !== null) clearTimeout(initScanTimer);
    initScanRafId = initScanTimer = null;
  };

  const cancelInitialScan = () => {
    ++initScanGen;
    clearInitCallbacks();
    initStack.length = 0;
    pendingFullRescan = false;
  };

  const startInitialScan = (body) => {
    const gen = initScanGen;
    const firstStart = performance.now();
    const roots = Array.from(body.querySelectorAll(
      '[data-testid="title-menu-bar"], [role="navigation"], [data-main-content-header], [id="antigravity.agentSidePanelInputBox"], .surface-composer-card',
    ));
    const visitedRoots = new WeakSet(roots);
    roots.push(body);
    initStack.push({ nodes: roots, index: 0 });
    let slice = 0;
    const runSlice = (start) => {
      if (gen !== initScanGen) return;
      if (document.body !== body) {
        cancelInitialScan();
        return;
      }
      ++slice;
      let processed = 0;
      while (initStack.length) {
        const frame = initStack[initStack.length - 1];
        const parent = frame.parent;
        if (parent && frame.slice !== slice) {
          if (!parent.isConnected || isExcludedElement(parent)) {
            initStack.pop();
            continue;
          }
          // 跨帧删除或重排可能改变已处理前缀的位置，从头补扫该父节点。
          if (parent.childNodes[frame.index - 1] !== frame.last) frame.index = 0;
          frame.slice = slice;
        }
        const node = (parent ? parent.childNodes : frame.nodes)[frame.index];
        if (!node) {
          initStack.pop();
          continue;
        }
        if (processed >= 64 && performance.now() - start >= 6) {
          let waiting = true;
          const resume = () => {
            if (!waiting || gen !== initScanGen) return;
            waiting = false;
            clearInitCallbacks();
            runSlice(performance.now());
          };
          const id = requestAnimationFrame(resume);
          if (waiting) {
            initScanRafId = id;
            initScanTimer = setTimeout(resume, 80);
          }
          return;
        }
        ++processed;
        ++frame.index;
        frame.last = node;
        if (parent && visitedRoots.has(node)) continue;
        if (!parent && node !== body && (!node.isConnected || isExcludedElement(node.parentElement))) continue;
        if (node.nodeType === 3) {
          translateTextNode(node);
        } else if (node.nodeType === 1 && visitElement(node, !parent) !== REJECT && node.childNodes.length) {
          initStack.push({ parent: node, index: 0, slice });
        }
      }
      if (pendingFullRescan && gen === initScanGen && document.body === body) {
        pendingFullRescan = false;
        startInitialScan(body);
      }
    };
    runSlice(firstStart);
  };

  const flush = () => {
    pending = false;
    const pendingRaf = rafId;
    rafId = 0;
    if (pendingRaf) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancel(pendingRaf);
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
      fallbackTimer = 0;
    }
    if (dirtyRoots.size === 0) return;

    if (dirtyRoots.size > 200) {
      dirtyRoots.clear();
      if (document.body) {
        if (
          typeof requestAnimationFrame === 'function' &&
          typeof performance !== 'undefined' &&
          typeof performance?.now === 'function'
        ) {
          // 已有分片全扫在进行时合并请求而非反复重启，避免持续更新下靠后节点饥饿
          if (initStack.length > 0) {
            pendingFullRescan = true;
          } else {
            cancelInitialScan();
            startInitialScan(document.body);
          }
        } else {
          scanAndTranslate(document.body);
        }
      }
      return;
    }

    const roots = Array.from(dirtyRoots);
    const rootSet = new Set(roots);
    dirtyRoots.clear();

    for (let i = 0; i < roots.length; i++) {
      const r = roots[i];
      if (!r || !r.isConnected) continue;
      let covered = false;
      for (let p = r.parentNode; p; p = p.parentNode) {
        if (rootSet.has(p)) {
          covered = true;
          break;
        }
      }
      if (!covered) {
        scanAndTranslate(r);
      }
    }
  };

  const scheduleFlush = () => {
    if (pending) return;
    pending = true;
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
    rafId = raf(flush);
    if (pending) {
      fallbackTimer = setTimeout(flush, 80);
    }
  };

  const ensureStarted = () => {
    if (!document.body) return;
    if (observedBody !== document.body) {
      cancelInitialScan();
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver((mutations) => {
          const list = Array.isArray(mutations) ? mutations : [];
          if (list.length === 0) {
            dirtyRoots.add(document.body);
            scheduleFlush();
            return;
          }
          const batchExclCache = new Map();
          const protectedRestoreCandidates = [];
          let hasProtectionShift = false;
          for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (m.type === 'childList' || (m.type === 'attributes' && m.attributeName === 'contenteditable')) {
              hasProtectionShift = true;
              break;
            }
          }
          for (let i = 0; i < list.length; i++) {
            const m = list[i];
            if (m.type === 'characterData') {
              const t = m.target;
              if (t) {
                const rec = origTextMap.get(t);
                const inExcluded = !t.parentElement || isExcludedElement(t.parentElement, batchExclCache);
                const isSelfWrite = Boolean(
                  rec &&
                    rec.selfPending &&
                    rec.lastVal === t.nodeValue &&
                    rec.ver === VERSION &&
                    (!inExcluded || (hasProtectionShift && protectedRestoreCandidates.length === 0)),
                );
                if (isSelfWrite) {
                  rec.selfPending = false;
                  if (inExcluded && t.parentElement) {
                    // 刚由译者写入随后在同批移入保护区：保留原文记录并延后至批末还原
                    protectedRestoreCandidates.push(t);
                  }
                  continue;
                }
                if (inExcluded) {
                  // 节点在保护区（含可编辑区）内发生非译者文本变更，必为宿主/用户输入，立刻放弃所有权绝不还原
                  origTextMap.delete(t);
                  missTextCache.delete(t);
                } else {
                  if (rec && rec.lastVal === t.nodeValue && rec.ver === VERSION) {
                    continue;
                  }
                  dirtyRoots.add(t);
                }
              }
            } else if (m.type === 'attributes') {
              const el = m.target;
              if (el && el.nodeType === 1) {
                if (m.attributeName === 'contenteditable') {
                  dirtyRoots.add(el);
                } else if (canTranslateElementAttrs(el, batchExclCache)) {
                  if (
                    m.attributeName === 'title' ||
                    m.attributeName === 'placeholder' ||
                    m.attributeName === 'aria-label'
                  ) {
                    translateSingleAttr(el, m.attributeName);
                  } else {
                    translateElementAttrs(el);
                  }
                } else if (
                  m.attributeName === 'title' ||
                  m.attributeName === 'placeholder' ||
                  m.attributeName === 'aria-label'
                ) {
                  // 保护区内属性被宿主显式改写时清除旧翻译归属标记，避免误还原宿主值
                  const origDataAttr = `data-dxl-orig-${m.attributeName}`;
                  el.removeAttribute(origDataAttr);
                  el.removeAttribute(`${origDataAttr}-last`);
                  delete el[`__dxl_attr_ver_${m.attributeName}`];
                }
              }
            } else if (m.type === 'childList' && m.addedNodes && m.addedNodes.length > 0) {
              const targetExcluded =
                m.target && m.target.nodeType === 1 && isExcludedElement(m.target, batchExclCache);
              for (let j = 0; j < m.addedNodes.length; j++) {
                const n = m.addedNodes[j];
                if (!n || (n.nodeType !== 1 && n.nodeType !== 3)) continue;
                if (targetExcluded) {
                  // 延后到整批事件处理后再还原，避免抢先覆盖同批中宿主对该节点的显式写入
                  protectedRestoreCandidates.push(n);
                } else {
                  dirtyRoots.add(n);
                }
              }
            }
          }
          for (let i = 0; i < protectedRestoreCandidates.length; i++) {
            const cand = protectedRestoreCandidates[i];
            if (!cand) continue;
            const inProtected =
              cand.nodeType === 3
                ? Boolean(cand.parentElement && isExcludedElement(cand.parentElement, batchExclCache))
                : isExcludedElement(cand, batchExclCache);
            if (inProtected) {
              restoreProtectedNode(cand);
            }
          }
          if (dirtyRoots.size > 0) {
            scheduleFlush();
          }
        });
        observer.observe(document.body, OBS_OPTS);
      }
      observedBody = document.body;
      if (typeof requestAnimationFrame === 'function' && typeof performance !== 'undefined' &&
          typeof performance?.now === 'function') {
        startInitialScan(observedBody);
      } else {
        scanAndTranslate(observedBody);
      }
    }
  };

  const stop = ({ restore = true } = {}) => {
    cancelInitialScan();
    if (pending && rafId) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancel(rafId);
    }
    if (fallbackTimer) {
      clearTimeout(fallbackTimer);
    }
    pending = false;
    rafId = 0;
    fallbackTimer = 0;
    dirtyRoots.clear();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    observedBody = null;
    if (restore && document.body && typeof restoreDomFn === 'function') {
      return restoreDomFn(document.body);
    }
    return { restoredText: 0, restoredAttrs: 0 };
  };

  return {
    ensureStarted,
    scanAndTranslate,
    stop,
  };
}
