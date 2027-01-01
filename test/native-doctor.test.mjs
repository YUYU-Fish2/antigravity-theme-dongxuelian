import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { packageFiles, pluginName } from '../scripts/check-native-theme.mjs';
import { diagnoseNativeEnvironment, parseDoctorArgs, restoreOfficialLocale } from '../scripts/native-doctor.mjs';
import { startMockCdpServer } from './helpers/mock-cdp.mjs';

async function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'dxl-doctor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const server = await startMockCdpServer({
    onEvaluate: (page, expression) => runInNewContext(expression, page.env, { timeout: 1000 }),
  });
  t.after(() => server.close());
  const portFile = join(home, 'DevToolsActivePort');
  writeFileSync(portFile, String(server.port));
  const options = { portFile, home, repoPackageRoot: join(home, 'repo'), appStoragePath: join(home, 'app_storage.json') };

  function add(id, { locale = 'en', enabled = true, dark = false, width = 1200, legacy = false,
    storage = {}, source = 'props', stuck = false } = {}) {
    const page = server.addPage({ id });
    const calls = [];
    const documentElement = { lang: locale };
    const node = {};
    const root = { __reactContainer$test: { stateNode: { current: { child: node } } } };
    node.sibling = node;
    let uiLanguage = locale;
    const ctx = {
      locale, enabled, preference: 'zh-CN', supportedLocales: ['en', 'zh-CN'],
      async setLocale(tag) {
        calls.push(tag);
        if (stuck) return;
        await Promise.resolve();
        node.memoizedProps = { value: { ...ctx, locale: tag } };
        documentElement.lang = tag;
        setTimeout(() => { uiLanguage = tag; }, 20);
      },
    };
    if (source === 'props') node.memoizedProps = { value: ctx };
    if (source === 'state') node.stateNode = ctx;
    if (source === 'hook') node.memoizedState = { next: { memoizedState: [ctx, []] } };
    page.env = {
      URL, AbortSignal, setTimeout, clearTimeout, location: new URL(page.url), window: { innerWidth: 1440 },
      document: {
        documentElement, body: { className: dark ? 'theme-dark' : 'theme-light', firstElementChild: root },
        getElementById: key => key === 'root' ? root : key === 'dxl-antigravity-theme' && legacy,
        querySelector: selector => selector === '[data-main-content-body="true"]' ?
          { getBoundingClientRect: () => ({ width }) } : null,
      },
      getComputedStyle: () => ({ getPropertyValue: key => key === '--background' ? ' #fff ' : '' }),
      chrome: { i18n: { getUILanguage: () => uiLanguage } },
      localStorage: { getItem: key => storage[key] ?? null },
      fetch: async url => {
        assert.equal(url, '/i18n/zh-CN.json');
        return { status: 200, json: async () => ({ a: '甲', b: '乙' }) };
      },
    };
    return { page, calls };
  }
  return { server, add, options };
}

test('参数默认只读，拒绝非法语言标签和端口', () => {
  assert.deepEqual(parseDoctorArgs([]), { locale: 'zh-CN', restoreLocale: false, json: false, help: false, port: undefined });
  assert.deepEqual(parseDoctorArgs(['--restore-locale', '--locale', 'zh-Hant-TW', '--port', '9222', '--json']),
    { locale: 'zh-Hant-TW', restoreLocale: true, json: true, help: false, port: 9222 });
  for (const flag of ['-h', '--help']) assert.ok(parseDoctorArgs([flag]).help);
  for (const tag of ['ZH', 'zh_CN', 'a', 'zh-x', 'zh-CN;', 'zh-123456789']) {
    assert.throws(() => parseDoctorArgs(['--locale', tag]), /locale/);
  }
  for (const port of ['0', '65536', '1.5', 'abc']) assert.throws(() => parseDoctorArgs(['--port', port]), /端口/);
});

test('只读诊断核对全部文件、识别中文掉落并跳过启动页，恢复时等待新 Context 和界面语言', async t => {
  const { server, add, options } = await fixture(t);
  const splash = server.addPage({ id: 'splash', url: 'data:text/html,loading' });
  const { calls } = add('app');
  const installed = join(options.home, '.gemini/config/plugins', pluginName);
  for (const root of [installed, options.repoPackageRoot]) {
    for (const name of packageFiles) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, name === 'plugin.json' ? '{"version":"1.2.3"}' : name);
    }
  }
  writeFileSync(options.appStoragePath, JSON.stringify({ 'agy.locale': 'zh-CN', pluginThemeLight: 'light', unrelated: 42 }));
  const report = await diagnoseNativeEnvironment(options);
  assert.equal(report.plugin.total, 15);
  assert.equal(report.plugin.version, '1.2.3');
  assert.ok(report.plugin.identical);
  assert.equal(report.storage['agy.locale'], 'zh-CN');
  assert.ok(!('unrelated' in report.storage));
  assert.equal(report.pages.length, 1);
  assert.deepEqual(report.pages[0].dictionary, { status: 200, entries: 2 });
  assert.equal(report.pages[0].background, '#fff');
  assert.equal(report.pages[0].windowWidth, 1440);
  assert.match(report.issues.find(i => i.code === 'official_i18n_suppressed').message, /native:restore-locale/);
  assert.match(report.issues.find(i => i.code === 'dark_preset_missing').message, /Apply/);
  assert.deepEqual(calls, []);
  const result = await restoreOfficialLocale({ port: server.port, locale: 'zh-cn' });
  assert.ok(result.ok);
  const [page] = result.pages;
  assert.equal(page.status, 'restored');
  assert.equal(page.before.i18n.locale, 'en');
  assert.equal(page.after.i18n.locale, 'zh-CN');
  assert.equal(page.after.uiLanguage, 'zh-CN');
  assert.equal((await restoreOfficialLocale(options)).pages[0].status, 'already-active');
  assert.deepEqual(calls, ['zh-CN']);
  assert.deepEqual(splash.commands, []);
  writeFileSync(join(installed, 'README.md'), '修改');
  rmSync(join(installed, 'assets/logo.svg'));
  const { plugin } = await diagnoseNativeEnvironment(options);
  assert.deepEqual(plugin.missing, ['assets/logo.svg']);
  assert.deepEqual(plugin.different, ['README.md']);
  assert.equal(plugin.identical, false);
});

test('禁用官方实验时不调用切换方法，命令行提示纯汉化并返回 2', async t => {
  const { server, add, options } = await fixture(t);
  const { calls } = add('disabled', { enabled: false, source: 'hook' });
  const report = await diagnoseNativeEnvironment(options);
  assert.match(report.issues.find(i => i.code === 'official_i18n_disabled').message, /--i18n-only/);
  const result = await restoreOfficialLocale(options);
  assert.equal(result.pages[0].status, 'official-i18n-disabled');
  const worker = new Worker(new URL('../scripts/native-doctor.mjs', import.meta.url), {
    argv: ['--restore-locale', '--port', String(server.port)], stdout: true, execArgv: [],
  });
  let output = '';
  worker.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  assert.deepEqual(await once(worker, 'exit'), [2]);
  assert.match(output, /--i18n-only/);
  assert.deepEqual(calls, []);
});

test('窄窗阈值、旧样式叠加、缺浅色预设以及存储和词典不可用', async t => {
  const { add, options } = await fixture(t);
  writeFileSync(options.appStoragePath, '{');
  add('light', { width: 1007, legacy: true, storage: { pluginThemeDark: 'dark' } });
  add('wide', { width: 1008 });
  add('dark', { dark: true, width: 1060 });
  const { page } = add('dark-wide', { dark: true, width: 1061 });
  page.env.localStorage.getItem = () => { throw new Error('SecurityError'); };
  page.env.fetch = async () => { throw new Error('离线'); };
  const report = await diagnoseNativeEnvironment(options);
  assert.equal(report.storage.available, false);
  assert.equal(report.pages[3].dictionary.status, null);
  assert.deepEqual(report.notices.filter(i => i.code === 'narrow_pane_art_hidden').map(i => i.id), ['light', 'dark']);
  for (const code of ['legacy_cdp_overlap', 'light_preset_missing']) assert.ok(report.issues.some(i => i.code === code));
});

test('未找到上下文、不支持语言和等待超时均明确失败，页面间互不影响', async t => {
  const { server, add, options } = await fixture(t);
  add('none', { source: 'none' });
  const { calls } = add('state', { source: 'state', stuck: true });
  const unsupported = await restoreOfficialLocale({ ...options, locale: 'fr' });
  assert.equal(unsupported.ok, false);
  assert.deepEqual(unsupported.pages.map(p => p.status), ['context-not-found', 'unsupported-locale']);
  assert.deepEqual(calls, []);
  const timed = await restoreOfficialLocale({ ...options, waitTimeoutMs: 30 });
  assert.equal(timed.pages[1].status, 'timeout');
  assert.deepEqual(calls, ['zh-CN']);

  // 混合失败（存在 disabled 但同时存在超时/未找到上下文）不得以退出码 2 掩盖真实故障，必须返回 1
  add('disabled-mix', { enabled: false });
  const worker = new Worker(new URL('../scripts/native-doctor.mjs', import.meta.url), {
    argv: ['--restore-locale', '--port', String(server.port)], stdout: true, execArgv: [],
  });
  assert.deepEqual(await once(worker, 'exit'), [1]);
});

test('拒绝符号链接/目录联接 app_storage、容错异常 Fiber getter、识别自定义 11 文件包及零预设提示', async t => {
  const { add, options } = await fixture(t);
  // 1. 经目录联接（Windows 非管理员可用）指向的 app_storage.json 必须被拒绝，绝不跟随链接读取
  const secretDir = join(options.home, 'secret-dir');
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(secretDir, 'app_storage.json'), JSON.stringify({ 'agy.locale': 'zh-CN' }));
  const linkedDir = join(options.home, 'linked-storage-dir');
  symlinkSync(secretDir, linkedDir, 'junction');
  const linkedOptions = { ...options, appStoragePath: join(linkedDir, 'app_storage.json') };

  // 2. 自定义双封面包（11 文件，无 lake/window SVG）应被识别为完整一致
  const installed = join(options.home, '.gemini/config/plugins', pluginName);
  const customFiles = [
    'plugin.json', 'README.md', 'assets/logo.svg',
    'themes/dongxuelian-light.json', 'themes/dongxuelian-dark.json',
    'assets/reading-light.svg', 'assets/reading-dark.svg',
    'assets/home-light.webp', 'assets/chat-light.webp',
    'assets/home-dark.webp', 'assets/chat-dark.webp',
  ];
  for (const root of [installed, options.repoPackageRoot]) {
    for (const name of customFiles) {
      const p = join(root, name);
      mkdirSync(dirname(p), { recursive: true });
      let content = name;
      if (name === 'plugin.json') content = '{"version":"4.3.0"}';
      else if (name.endsWith('-light.json')) {
        content = JSON.stringify({ wallpapers: { home: { src: 'assets/home-light.webp' }, chat: { src: 'assets/chat-light.webp' }, chatColumn: { src: 'assets/reading-light.svg' } } });
      } else if (name.endsWith('-dark.json')) {
        content = JSON.stringify({ wallpapers: { home: { src: 'assets/home-dark.webp' }, chat: { src: 'assets/chat-dark.webp' }, chatColumn: { src: 'assets/reading-dark.svg' } } });
      }
      writeFileSync(p, content);
    }
  }

  // 3. 异常 Fiber getter 不崩溃，且零预设时给出 presets_not_applied 提示
  const { page } = add('hostile');
  const root = page.env.document.getElementById('root');
  Object.defineProperty(root.__reactContainer$test.stateNode.current.child, 'stateNode', {
    get() { throw new Error('boom'); },
  });
  const report = await diagnoseNativeEnvironment(linkedOptions);
  assert.equal(report.storage.available, false);
  assert.equal(report.plugin.total, 11);
  assert.equal(report.plugin.identical, true);
  assert.equal(report.pages[0].i18n.found, true);
  assert.ok(report.notices.some(n => n.code === 'presets_not_applied'));
});
