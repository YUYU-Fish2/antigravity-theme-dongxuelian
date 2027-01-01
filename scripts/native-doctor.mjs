import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  CdpSession, getPortFilePath, isAntigravityAppUrl, listPages, readPort, validatePort,
} from '../src/cdp-client.js';
import {
  authoredFiles, isMain, modes, packageFiles, packageRoot, parseJsonc, pluginName, readPackageFile,
} from './check-native-theme.mjs';

const keys = ['agy.locale', 'theme-preset', 'theme-preset-light', 'theme-preset-dark', 'pluginThemeLight', 'pluginThemeDark'];
const disabled = '当前账号未启用官方中文实验。可运行 npm run watch -- --i18n-only，仅汉化界面，保留原生主题。';
const apply = '请在 Plugins → Installed → 冬雪莲 · 雪国列车 → Themes 对浅色和深色卡片各点一次 Apply。';

function validateLocale(locale) {
  if (typeof locale !== 'string' || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)) {
    throw new Error('无效的 --locale 语言标签，例如 zh-CN');
  }
  return locale;
}

export function parseDoctorArgs(argv) {
  const { values } = parseArgs({ args: argv, options: {
    'restore-locale': { type: 'boolean' }, locale: { type: 'string', default: 'zh-CN' },
    port: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  return {
    restoreLocale: !!values['restore-locale'], locale: validateLocale(values.locale),
    port: values.port === undefined ? undefined : validatePort(values.port),
    json: !!values.json, help: !!values.help,
  };
}

function expectedFilesForBundle(bundleRoot) {
  const referenced = new Set(authoredFiles);
  let parsedThemes = 0;
  for (const mode of modes) {
    const themeName = 'themes/dongxuelian-' + mode + '.json';
    try {
      const theme = parseJsonc(readPackageFile(bundleRoot, themeName).toString('utf8'), themeName);
      if (theme?.wallpapers && typeof theme.wallpapers === 'object') {
        parsedThemes += 1;
        for (const wp of Object.values(theme.wallpapers)) {
          if (typeof wp?.src === 'string' && packageFiles.includes(wp.src)) referenced.add(wp.src);
        }
      }
      for (const slot of ['home', 'chat']) referenced.add('assets/' + slot + '-' + mode + '.webp');
    } catch {
      return packageFiles;
    }
  }
  return parsedThemes === modes.length ? packageFiles.filter(name => referenced.has(name)) : packageFiles;
}

function inspectPlugin(home, repo) {
  const root = join(home, '.gemini', 'config', 'plugins', pluginName);
  const expectedFiles = existsSync(root) ? expectedFilesForBundle(root) : packageFiles;
  const missing = [], different = [], errors = [];
  let version = null;
  for (const name of expectedFiles) {
    if (!existsSync(join(root, name))) {
      missing.push(name);
      continue;
    }
    try {
      const bytes = readPackageFile(root, name);
      if (existsSync(join(repo, name)) && !bytes.equals(readPackageFile(repo, name))) different.push(name);
      if (name === 'plugin.json') version = parseJsonc(bytes.toString()).version;
    } catch {
      errors.push(name);
    }
  }
  return { root, exists: existsSync(root), version, total: expectedFiles.length, missing, different, errors,
    identical: !missing.length && !different.length && !errors.length };
}

function inspectStorage(path) {
  try {
    let cur = path;
    while (cur) {
      const stat = lstatSync(cur);
      if (stat.isSymbolicLink()) return { available: false };
      if (cur === path && !stat.isFile()) return { available: false };
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return { available: true, ...Object.fromEntries(keys.map(key => [key, data[key] ?? null])) };
  } catch {
    return { available: false };
  }
}

// 以下函数序列化到页面执行。优先从 FiberRoot.current 遍历当前提交树，避免旧 Fiber 与异常 getter 干扰。
function findContext() {
  const containerRoots = [];
  const fiberRoots = [];
  for (const el of [document.getElementById('root'), document.body?.firstElementChild]) {
    if (!el) continue;
    let names;
    try { names = Object.getOwnPropertyNames(el); } catch { continue; }
    for (const key of names) {
      if (!/^__react(Container|Fiber)\$/.test(key)) continue;
      let node;
      try { node = el[key]; } catch { continue; }
      const entry = node?.stateNode?.current ?? node?.current ?? node;
      if (key.startsWith('__reactContainer$')) containerRoots.push(entry);
      else fiberRoots.push(entry);
    }
  }
  const stack = [...fiberRoots, ...containerRoots];
  const matches = val => {
    try {
      return Boolean(
        val && typeof val === 'object' && typeof val.setLocale === 'function' &&
        Array.isArray(val.supportedLocales) && typeof val.locale === 'string' && typeof val.enabled === 'boolean',
      );
    } catch {
      return false;
    }
  };
  const safeGet = (obj, key) => {
    try { return obj == null ? undefined : obj[key]; } catch { return undefined; }
  };
  const seen = new Set();
  const startedAt = Date.now();
  while (stack.length && seen.size < 60000 && Date.now() - startedAt < 250) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    const propVal = safeGet(safeGet(node, 'memoizedProps'), 'value');
    if (matches(propVal)) return propVal;
    const stateNode = safeGet(node, 'stateNode');
    if (matches(stateNode)) return stateNode;
    let hook = safeGet(node, 'memoizedState');
    for (let i = 0; hook && i < 256; i++, hook = safeGet(hook, 'next')) {
      const state = safeGet(hook, 'memoizedState');
      if (matches(hook)) return hook;
      if (matches(state)) return state;
      if (Array.isArray(state) && matches(state[0])) return state[0];
    }
    stack.push(safeGet(node, 'sibling'), safeGet(node, 'child'));
  }
}

async function probe(snapshot) {
  const info = snapshot();
  try {
    const response = await fetch('/i18n/zh-CN.json', { signal: AbortSignal.timeout(1500), mode: 'same-origin' });
    info.dictionary = { status: response.status, entries: response.status === 200 ? Object.keys(await response.json()).length : 0 };
  } catch {
    info.dictionary = { status: null, entries: 0 };
  }
  return info;
}

async function restore(snapshot, find, { locale, waitTimeoutMs }) {
  const ctx = find();
  const before = snapshot(ctx);
  const matches = value => typeof value === 'string' && value.toLowerCase() === locale.toLowerCase();
  const isTargetActive = snap =>
    matches(snap.docLang) && matches(snap.i18n?.locale) && (snap.uiLanguage == null || matches(snap.uiLanguage));
  if (!ctx) return { status: 'context-not-found', before };
  if (!ctx.enabled) return { status: 'official-i18n-disabled', before };
  if (isTargetActive(before)) return { status: 'already-active', before };
  const matchedLocale = ctx.supportedLocales.find(tag => typeof tag === 'string' && matches(tag));
  if (!matchedLocale) return { status: 'unsupported-locale', before };

  // 异步切换也计入期限。每次检查都重新取值，兼容 React 替换 Provider。
  const deadline = Date.now() + waitTimeoutMs;
  let timer;
  try {
    const expired = new Promise(resolve => { timer = setTimeout(() => resolve(false), waitTimeoutMs); });
    const settled = await Promise.race([Promise.resolve(ctx.setLocale(matchedLocale)).then(() => true), expired]);
    while (settled) {
      const after = snapshot();
      if (isTargetActive(after)) return { status: 'restored', before, after };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(80, remaining)));
    }
    return { status: 'timeout', before, after: snapshot() };
  } finally {
    clearTimeout(timer);
  }
}

function runInPage(isCandidate, find, action, keys, options) {
  const { body, documentElement } = document;
  if (!isCandidate(location.href)) return null;
  const pane = document.querySelector('[data-main-content-body="true"]');
  if (!pane && location.protocol !== 'vscode-file:' && !window.electronNative && !window.electronUpdater &&
      !window.agyComputerPreview && !/\btheme-(light|dark|standalone)\b/.test(body?.className) &&
      !document.querySelector('[data-main-content-body],.bg-sidebar,[data-testid="app-logo-menu-trigger"],[data-testid="app-icon-new-conversation-button"],[data-testid="sidebar-navigation-items"]')) return null;

  function snapshot(ctx = find()) {
    const livePane = document.querySelector('[data-main-content-body="true"]');
    const storage = {};
    for (const key of keys) {
      try { storage[key] = localStorage.getItem(key); } catch { storage[key] = null; }
    }
    return {
      href: location.href, docLang: documentElement.lang, uiLanguage: globalThis.chrome?.i18n?.getUILanguage?.(),
      bodyClass: body?.className ?? '', background: getComputedStyle(documentElement).getPropertyValue('--background').trim(),
      windowWidth: window.innerWidth, paneWidth: livePane?.getBoundingClientRect().width ?? window.innerWidth,
      storage, legacy: !!document.getElementById('dxl-antigravity-theme'),
      i18n: ctx ? { found: true, enabled: ctx.enabled, locale: ctx.locale, preference: ctx.preference,
        supportedLocales: ctx.supportedLocales } : { found: false },
    };
  }
  return action(snapshot, find, options);
}

async function visitPages({ port, portFile, fetchImpl, WebSocketImpl, timeoutMs = 5000 }, change) {
  const targets = await listPages(readPort(portFile, { port }), { fetchImpl, timeoutMs });
  const sessions = targets.map(target => new CdpSession(target.webSocketDebuggerUrl, { WebSocketImpl, timeoutMs }));
  async function evaluate(index, action) {
    const session = sessions[index];
    const id = targets[index].id;
    try {
      if (action === probe) await session.connect();
      else session.timeoutMs = timeoutMs + change.waitTimeoutMs;
      const args = [isAntigravityAppUrl, findContext, action, JSON.stringify(keys), JSON.stringify(change ?? {})];
      const result = await session.evaluate('(' + runInPage + ')(' + args.join(',') + ')');
      if (result) return { id, ...result };
      return action === probe ? null : { id, status: 'error', error: '页面已切换，未执行语言恢复。' };
    } catch (error) {
      return { id, status: 'error', error: error.message };
    }
  }
  try {
    const pages = await Promise.all(targets.map((_, i) => evaluate(i, probe)));
    if (!change) return pages.filter(Boolean);
    const results = await Promise.all(pages.map((page, i) => page?.i18n ? evaluate(i, restore) : page));
    return results.filter(Boolean);
  } finally {
    await Promise.all(sessions.map(session => session.close()));
  }
}

export async function diagnoseNativeEnvironment({
  home = homedir(), repoPackageRoot = packageRoot, portFile = getPortFilePath({ home }),
  appStoragePath = join(dirname(getPortFilePath({ home })), 'app_storage.json'), ...options
} = {}) {
  const plugin = inspectPlugin(home, repoPackageRoot);
  const storage = inspectStorage(appStoragePath);
  const issues = [], notices = [];
  if (!plugin.identical) issues.push({ code: 'plugin_mismatch', message: '插件缺失或与仓库不一致，请检查安装目录。' });
  if (!storage.available) notices.push({ code: 'storage_unavailable', message: '无法读取 app_storage.json，仍会检查页面。' });
  let pages = [];
  try {
    pages = await visitPages({ ...options, portFile });
    if (!pages.length) issues.push({ code: 'no_pages', message: '未找到 Antigravity 页面。' });
  } catch (error) {
    issues.push({ code: 'cdp_unavailable', message: error.message });
  }

  let anyLightPreset = false;
  let anyDarkPreset = false;
  function checkPresets(values, id) {
    if (!values) return;
    const saved = key => !!values[key] && values[key] !== 'null';
    let light = saved('pluginThemeLight'), dark = saved('pluginThemeDark');
    if (!light && !dark) {
      light = saved('theme-preset-light');
      dark = saved('theme-preset-dark');
    }
    if (light) anyLightPreset = true;
    if (dark) anyDarkPreset = true;
    if (light === dark) return;
    const code = light ? 'dark_preset_missing' : 'light_preset_missing';
    if (!issues.some(item => item.code === code)) {
      issues.push({ id, code, message: (light ? '缺少深色预设。' : '缺少浅色预设。') + apply });
    }
  }
  checkPresets(storage);
  const chinese = tag => typeof tag === 'string' && /^"?zh/i.test(tag);
  for (const { id, i18n, storage: local, bodyClass, paneWidth, legacy, docLang, error } of pages) {
    if (error !== undefined) {
      issues.push({ id, code: 'probe_error', message: error });
      continue;
    }
    checkPresets(local, id);
    if (!i18n.found) {
      notices.push({ id, code: 'context_not_found', message: '未找到官方语言上下文，请等待页面加载完成。' });
    } else if (!i18n.enabled) {
      issues.push({ id, code: 'official_i18n_disabled', message: disabled });
    } else if ([i18n.preference, local['agy.locale'], storage['agy.locale']].some(chinese) &&
               (!chinese(i18n.locale) || !chinese(docLang))) {
      issues.push({ id, code: 'official_i18n_suppressed',
        message: '已保存中文但未生效。账号切换或冷启动时 Mendel 实验配置晚到可能抑制自动切换。请运行 npm run native:restore-locale。' });
    }
    if (/\bdark\b/.test(bodyClass) ? paneWidth <= 1060 : paneWidth < 1008) {
      notices.push({ id, code: 'narrow_pane_art_hidden', message: '主区较窄，响应式护眼设计会自动收起插画。' });
    }
    if (legacy) issues.push({ id, code: 'legacy_cdp_overlap', message: '请停用旧版 CDP 主题，避免与原生样式叠加。' });
  }
  if (!anyLightPreset && !anyDarkPreset && (storage.available || pages.some(p => !p.error))) {
    notices.push({ code: 'presets_not_applied', message: '未检测到已应用的冬雪莲浅/深色预设。' + apply });
  }
  return { plugin, storage, pages, issues, notices };
}

export async function restoreOfficialLocale({ locale = 'zh-CN', waitTimeoutMs = 4000, ...options } = {}) {
  validateLocale(locale);
  const pages = await visitPages(options, { locale, waitTimeoutMs });
  const messages = {
    'official-i18n-disabled': disabled, 'context-not-found': '未找到官方语言上下文。',
    'unsupported-locale': '官方语言列表不支持 ' + locale, timeout: '等待语言切换超时。',
    restored: '已恢复 ' + locale, 'already-active': '目标语言已生效。',
  };
  for (const page of pages) page.message = messages[page.status] ?? page.error;
  const ok = pages.length > 0 && pages.every(page => ['restored', 'already-active'].includes(page.status));
  return { locale, ok, pages };
}

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  try {
    const args = parseDoctorArgs(argv);
    if (args.help) {
      console.log('默认只读诊断。--restore-locale 恢复官方语言，--locale <标签> 默认 zh-CN，--port <端口> 指定 CDP，--json 输出 JSON，-h/--help 查看帮助。');
    } else {
      const result = args.restoreLocale ? await restoreOfficialLocale(args) : await diagnoseNativeEnvironment(args);
      if (args.json) console.log(JSON.stringify(result, null, 2));
      else if (args.restoreLocale) {
        if (!result.pages.length) console.error('未找到 Antigravity 页面。');
        for (const page of result.pages) console.log(page.id, page.status, page.message);
      } else {
        console.log('冬雪莲', result.plugin.version ?? '未知版本', result.plugin.identical ? '文件一致' : '安装异常');
        for (const p of result.pages) {
          if (p.i18n) console.log(p.id, p.docLang, p.i18n.locale, p.bodyClass, Math.round(p.paneWidth) + 'px', '中文词条', p.dictionary.entries);
        }
        for (const item of [...result.issues, ...result.notices]) console.log(item.id ?? '', item.message);
      }
      if (args.restoreLocale && !result.ok) {
        const onlyDisabledBlocks =
          result.pages.length > 0 &&
          result.pages.some(p => p.status === 'official-i18n-disabled') &&
          result.pages.every(p => ['restored', 'already-active', 'official-i18n-disabled'].includes(p.status));
        process.exitCode = onlyDisabledBlocks ? 2 : 1;
      }
    }
  } catch (error) {
    if (argv.includes('--json')) console.log(JSON.stringify({ error: error.message }));
    else console.error(error.message);
    process.exitCode = 1;
  }
}
