import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { buildThemeCss, loadThemeAssets } from '../src/assets.js';
import {
  CdpSession,
  REMOVE_EXPRESSION,
  buildFastPaintScript,
  buildInjectScript,
  compactInjectCss,
  compactInjectJs,
  getPortFilePath,
  isAntigravityAppUrl,
  listPages,
  readPort,
} from '../src/cdp.js';
import { MiniWebSocket, httpGetJson } from '../src/net.js';
import { assertLocalCdpWsUrl } from '../src/cdp-client.js';
import { cleanupExitedPidFile, computePayloadFingerprint, injectPageSession, isOurElectronNodeCommandLine } from '../src/watch.js';
import { getPayloadCacheScriptPath, injectOnce, parseCliArgs, prepareRuntimePayload, removeOnce, runCli, startWatch } from '../src/runner.js';
import { patchAppAsar } from '../src/asar.js';
import { installPlugin } from '../src/plugin.js';
import { startMockCdpServer } from './helpers/mock-cdp.mjs';
import { createMockAntigravityPage } from './helpers/mock-dom.mjs';

const ROOT = new URL('../', import.meta.url);

test('injectOnce、首次挂载和 reinjectNow 均以四个窗口为并发上限', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-concurrency-'));
  const server = await startMockCdpServer();
  let active = 0;
  let peak = 0;
  let discoveryAtFirstEvaluation = false;
  let discovered = false;
  t.mock.method(CdpSession.prototype, 'connect', async () => {});
  t.mock.method(CdpSession.prototype, 'sendRaw', async (method) => {
    if (method === 'Target.setDiscoverTargets') discovered = true;
    if (method !== 'Runtime.evaluate') return { identifier: 'script' };
    active++;
    peak = Math.max(peak, active);
    await new Promise((done) => setImmediate(done));
    discoveryAtFirstEvaluation ||= discovered;
    active--;
    return { result: { value: true } };
  });
  const ids = Array.from({ length: 7 }, (_, i) => 'window-' + i);
  const options = {
    port: server.port, portFile: join(dir, 'port'), pidFile: join(dir, 'pid'),
    watchCoreAssets: false, i18n: false, avatar: false, logger: { log() {}, warn() {} },
  };
  let watcher;
  try {
    for (const id of ids) server.addPage({ id });
    const injected = await injectOnce(options);
    assert.deepEqual(injected.results.map((page) => page.id), ids);
    assert.equal(peak, 4);
    peak = 0;
    watcher = await startWatch(options);
    assert.equal(watcher.getAttachedCount(), ids.length);
    assert.equal(discoveryAtFirstEvaluation, true);
    assert.equal(peak, 4);
    peak = 0;
    assert.equal(await watcher.reinjectNow(), ids.length);
    assert.equal(peak, 4);
    await watcher.stop();
    peak = 0;
    assert.equal((await removeOnce(options)).removedCount, ids.length);
    assert.equal(peak, 4);
  } finally {
    await watcher?.stop();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--no-i18n 在多次 DOM 变更时仅首次扫描原始属性', () => {
  const page = createMockAntigravityPage({ light: true });
  const body = page.elements.body;
  const query = body.querySelectorAll.bind(body);
  let restores = 0;
  body.querySelectorAll = (selector) => {
    if (selector.includes('[data-dxl-orig-title]')) restores++;
    return query(selector);
  };
  page.evaluate(buildInjectScript('body {}', parseCliArgs(['--no-i18n'])));
  assert.equal(restores, 1);
  for (let i = 0; i < 3; i++) {
    body.appendChild(page.document.createElement('div'));
    page.observers[0].cb([{ type: 'childList', target: body }]);
  }
  assert.equal(restores, 1);
});

test('bin/watch.js 经 watchLoop 从默认缓存注入，编译器模块可缺席', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-watch-cli-'));
  const server = await startMockCdpServer();
  let worker;
  try {
    for (const file of ['package.json', 'bin/watch.js', 'src/watch.js', 'src/cdp-client.js', 'src/net.js']) {
      cpSync(new URL(file, ROOT), join(dir, file));
    }
    const cacheDir = join(dir, '.runtime');
    mkdirSync(cacheDir);
    const script = '"default cache"';
    writeFileSync(join(cacheDir, 'payload-cache.js'), script);
    writeFileSync(join(cacheDir, 'payload-cache.json'), JSON.stringify({
      fingerprint: computePayloadFingerprint({ resolvedRoot: dir, avatar: true, shift: true, i18n: false }),
      version: 'test', scriptFile: 'payload-cache.js',
      scriptSha256: createHash('sha256').update(script).digest('hex'),
    }));
    server.addPage({ id: 'cached' });
    // 独立模块图只包含轻量入口及其依赖。监听启动后通过正常信号路径退出。
    worker = new Worker(`
      const { workerData } = require('node:worker_threads');
      process.argv = [process.execPath, workerData.entry, '--port', String(workerData.port)];
      console.log = (message) => {
        if (message.includes('监听模式已启动')) setImmediate(() => process.emit('SIGTERM'));
      };
      import(workerData.entry).catch((err) => { throw err; });
    `, { eval: true, workerData: { entry: pathToFileURL(join(dir, 'bin/watch.js')).href, port: server.port } });
    await new Promise((done, reject) => {
      const timer = setTimeout(() => reject(new Error('watch 启动超时')), 5000);
      worker.once('error', reject);
      worker.once('exit', (code) => {
        clearTimeout(timer);
        if (code === 0) done();
        else reject(new Error('watch 异常退出 ' + code));
      });
    });
    assert.equal(server.getPageState('cached').evaluations[0], script);
  } finally {
    await worker?.terminate();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getPortFilePath 按各平台规则解析 DevToolsActivePort 路径', () => {
  assert.equal(
    getPortFilePath({
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming' },
      home: 'C:\\Users\\Alice',
    }),
    join('C:\\Users\\Alice\\AppData\\Roaming', 'Antigravity', 'DevToolsActivePort'),
  );
  assert.equal(
    getPortFilePath({
      platform: 'darwin',
      env: {},
      home: '/Users/alice',
    }),
    join('/Users/alice', 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'),
  );
  assert.equal(
    getPortFilePath({
      platform: 'linux',
      env: { XDG_CONFIG_HOME: '/home/alice/.xdg' },
      home: '/home/alice',
    }),
    join('/home/alice/.xdg', 'Antigravity', 'DevToolsActivePort'),
  );
});

test('readPort 与 parseCliArgs 校验端口、开关与异常参数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-port-'));
  try {
    const portFile = join(dir, 'DevToolsActivePort');
    writeFileSync(portFile, '9229\n/devtools/browser/abc\n', 'utf8');
    assert.equal(readPort(portFile), 9229);
    assert.equal(readPort(join(dir, 'missing'), { port: 9333 }), 9333);

    writeFileSync(portFile, '\n', 'utf8');
    assert.throws(() => readPort(portFile), /为空/);
    assert.throws(() => readPort(join(dir, 'missing')), /未找到 DevToolsActivePort/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  assert.deepEqual(parseCliArgs(['--port', '9222', '--no-avatar', '--no-shift']), {
    port: 9222,
    avatar: false,
    shift: false,
    i18n: false,
    i18nOnly: false,
    snow: true,
    i18nOverride: undefined,
    daemon: false,
    ifNotRunning: false,
    help: false,
  });
  assert.deepEqual(parseCliArgs(['--port=9444', '-h']), {
    port: 9444,
    avatar: true,
    shift: true,
    i18n: false,
    i18nOnly: false,
    snow: true,
    i18nOverride: undefined,
    daemon: false,
    ifNotRunning: false,
    help: true,
  });
  assert.deepEqual(parseCliArgs(['--daemon', '--if-not-running']), {
    port: undefined,
    avatar: true,
    shift: true,
    i18n: false,
    i18nOnly: false,
    snow: true,
    i18nOverride: undefined,
    daemon: true,
    ifNotRunning: true,
    help: false,
  });
  assert.throws(() => parseCliArgs(['--unknown-flag']), /未知参数/);
  assert.throws(() => parseCliArgs(['--port', '70000']), /无效的调试端口号/);
});

test('运行时脚本仅在 theme-light 生效、自动退出深色模式且卸载无残留', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    version: '0.1.0',
  });

  const page = createMockAntigravityPage({ light: true });
  const res = page.evaluate(script);
  assert.equal(res.injected, true);
  assert.equal(res.lightMode, true);
  assert.equal(res.hasStage, true);
  assert.equal(res.hasAvatar, true);

  assert.ok(page.document.getElementById('dxl-antigravity-theme'), '缺少注入样式节点');
  assert.equal(page.elements.docEl.getAttribute('data-dxl-theme'), '0.1.0');
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), 'conversation');
  assert.equal(page.elements.dialog.getAttribute('data-dxl-stage'), null, '弹窗不应被标为对话舞台');
  assert.equal(page.elements.userTrack.getAttribute('data-dxl-reading-track'), 'true');
  assert.equal(page.elements.replyTrack.getAttribute('data-dxl-reading-track'), 'true');
  assert.equal(page.elements.composerTrack.getAttribute('data-dxl-reading-track'), 'true');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 1);

  // 切至深色模式并触发 MutationObserver
  page.elements.body.classList.remove('theme-light');
  page.elements.body.classList.add('theme-dark');
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), null, '深色模式应自动撤销 stage 标记');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 0, '深色模式应隐藏并移除头像');

  // 切回浅色模式自动恢复
  page.elements.body.classList.remove('theme-dark');
  page.elements.body.classList.add('theme-light');
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), 'conversation');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 1);

  // 测试 --no-avatar 与 --no-shift 重注入幂等覆盖
  const noOptScript = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: false,
    shift: false,
    version: '0.1.0',
  });
  page.evaluate(noOptScript);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-shift'), 'off');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 0);

  // 执行卸载脚本应彻底清理
  const removeSummary = page.evaluate(REMOVE_EXPRESSION);
  assert.equal(removeSummary.removed, true);
  assert.equal(removeSummary.removedStyle, 1);
  assert.equal(page.document.getElementById('dxl-antigravity-theme'), null);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-theme'), null);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-shift'), null);
  assert.equal(page.document.querySelectorAll('[data-dxl-stage]').length, 0);
  assert.equal(page.document.querySelectorAll('[data-dxl-reading-track]').length, 0);
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar]').length, 0);
  assert.equal(page.observers.every((o) => !o.connected), true, '卸载后所有 MutationObserver 应断开');
});

test('新版 Antigravity 布局优先将 [data-main-content-body] > .flex-1.min-h-0 标为舞台而非 .mx-auto，并挂载左侧栏首行头像', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    version: '0.1.0',
  });

  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { body } = elements;
  document.getElementById('root')?.remove();

  const root = document.createElement('div');
  root.id = 'root';
  body.appendChild(root);

  const sidebarSplit = document.createElement('div');
  sidebarSplit.setAttribute('data-testid', 'sidebar-split');
  const sidebarCol = document.createElement('div');
  sidebarCol.setAttribute('class', 'bg-sidebar flex-col');
  const sidebarTopBar = document.createElement('div');
  sidebarTopBar.setAttribute('class', 'flex items-center');
  sidebarCol.appendChild(sidebarTopBar);
  sidebarSplit.appendChild(sidebarCol);

  const mainBody = document.createElement('div');
  mainBody.setAttribute('data-main-content-body', 'true');
  const fullStage = document.createElement('div');
  fullStage.setAttribute('class', 'flex-1 min-h-0');
  const scrollArea = document.createElement('div');
  scrollArea.setAttribute('class', 'overflow-y-auto');
  const narrowCol = document.createElement('div');
  narrowCol.setAttribute('class', 'mx-auto w-full');
  const userStep = document.createElement('div');
  userStep.setAttribute('data-testid', 'user-input-step');
  narrowCol.appendChild(userStep);
  const agentCol = document.createElement('div');
  agentCol.setAttribute('class', 'mx-auto w-full');
  const agentResp = document.createElement('div');
  agentResp.setAttribute('data-testid', 'agent-response');
  agentCol.appendChild(agentResp);
  scrollArea.appendChild(narrowCol);
  scrollArea.appendChild(agentCol);

  const composerWrap = document.createElement('div');
  composerWrap.setAttribute('class', 'mx-auto w-full');
  const inputBox = document.createElement('div');
  inputBox.id = 'antigravity.agentSidePanelInputBox';
  composerWrap.appendChild(inputBox);

  fullStage.appendChild(scrollArea);
  fullStage.appendChild(composerWrap);
  mainBody.appendChild(fullStage);
  root.appendChild(sidebarSplit);
  root.appendChild(mainBody);

  const res = page.evaluate(script);
  assert.equal(res.hasStage, true);
  assert.equal(res.hasAvatar, true);
  assert.equal(fullStage.getAttribute('data-dxl-stage'), 'conversation', '主舞台应落在不随消息滚动的 .flex-1.min-h-0');
  assert.equal(narrowCol.getAttribute('data-dxl-stage'), null, '.mx-auto 阅读列不应被标为主舞台');
  assert.equal(narrowCol.getAttribute('data-dxl-reading-track'), 'true', '聊天阅读列应被标记左移轨道');
  assert.equal(agentCol.getAttribute('data-dxl-reading-track'), 'true', '包含 agent-response 的回复列应被标记左移轨道');
  assert.equal(composerWrap.getAttribute('data-dxl-reading-track'), 'true', '输入框包裹层应被标记左移轨道');
  assert.equal(sidebarTopBar.firstElementChild?.getAttribute('data-dxl-avatar'), 'true', '无顶部品牌按钮时应回退至左侧栏首个子节点');

  // 加入原生 app-icon-new-conversation-button 浮层按钮后，触发变更应迁移至该按钮内部并清理回退槽
  const appIconBtn = document.createElement('button');
  appIconBtn.setAttribute('data-testid', 'app-icon-new-conversation-button');
  const nativeSvg = document.createElement('svg');
  appIconBtn.appendChild(nativeSvg);
  root.prepend(appIconBtn);
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(appIconBtn.firstElementChild?.getAttribute('data-dxl-avatar'), 'true', '头像应原地替换挂载在 app-icon-new-conversation-button 内');
  assert.equal(sidebarTopBar.querySelectorAll('[data-dxl-avatar]').length, 0, '旧回退占位槽内不应残留重复头像');
  assert.equal(document.querySelectorAll('[data-dxl-avatar="true"]').length, 1);
});

test('新版应用菜单跳过弹窗，接管回退或旧版头像并可完整还原', () => {
  const script = buildInjectScript('body {}', { avatarDataUri: 'data:image/png;base64,AA==', i18n: false, snow: false });
  for (const withLegacy of [false, true]) {
    const page = createMockAntigravityPage();
    const { document, elements: { body, sidebarHeader } } = page;
    const sync = () => page.observers.forEach(observer => observer.trigger());
    const button = () => {
      const host = document.createElement('button');
      host.setAttribute('data-testid', 'app-logo-menu-trigger');
      return host;
    };
    for (const [name, value] of [['role', 'dialog'], ['aria-modal', 'true']]) {
      const modal = body.appendChild(document.createElement('div'));
      modal.setAttribute(name, value);
      modal.appendChild(button());
    }
    page.evaluate(script);
    const badge = sidebarHeader.firstElementChild;
    assert.equal(badge?.getAttribute('data-dxl-avatar'), 'true');
    if (withLegacy) {
      const legacy = body.appendChild(button());
      legacy.setAttribute('data-testid', 'app-icon-new-conversation-button');
      sync();
      assert.equal(legacy.firstElementChild, badge);
    }
    const menu = body.appendChild(button());
    const logo = menu.appendChild(document.createElement('svg'));
    const arrow = menu.appendChild(document.createElement('svg'));
    logo.setAttribute('width', '22');
    arrow.setAttribute('width', '14');
    const duplicate = body.appendChild(document.createElement('span'));
    duplicate.setAttribute('data-dxl-avatar', 'true');
    sync();
    assert.equal(menu.firstElementChild === badge, true, '新版主按钮应复用原头像并放在首位');
    assert.deepEqual(menu.children, [badge, logo, arrow]);
    assert.deepEqual(document.querySelectorAll('[data-dxl-avatar]'), [badge]);

    const assertRestored = () => {
      assert.deepEqual(menu.children, [logo, arrow]);
      assert.equal(document.querySelectorAll('[data-dxl-avatar]').length, 0);
      assert.deepEqual([...menu.attributes], [['data-testid', 'app-logo-menu-trigger']]);
      assert.deepEqual([...logo.attributes], [['width', '22']]);
      assert.deepEqual([...arrow.attributes], [['width', '14']]);
    };
    body.className = 'theme-dark';
    sync();
    assertRestored();
    body.className = 'theme-light';
    sync();
    assert.equal(menu.firstElementChild.getAttribute('data-dxl-avatar'), 'true');
    page.evaluate(REMOVE_EXPRESSION);
    assertRestored();
  }
});

test('Mock CDP 端到端测试：injectOnce、watch 自动挂载/热重载、removeOnce 清理与未运行容错', async () => {
  const domMap = new Map();
  const server = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        domMap.set(pageState.id, createMockAntigravityPage({ light: true }));
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });

  const dir = mkdtempSync(join(tmpdir(), 'dxl-e2e-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const pidFile = join(dir, '.watch.pid');
  writeFileSync(portFile, `${server.port}\n`, 'utf8');

  try {
    server.addPage({ id: 'main-win', title: 'Antigravity', url: 'https://127.0.0.1:50000/c/main' });
    server.setRawTargets([
      {
        id: 'devtools-win',
        type: 'page',
        url: 'devtools://devtools/bundled/inspector.html',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/devtools-win`,
      },
      {
        id: 'ext-web',
        type: 'page',
        title: '中国教育考试网',
        url: 'https://cet.neea.edu.cn/',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/ext-web`,
      },
      {
        id: 'blank-tab',
        type: 'page',
        url: 'about:blank',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/blank-tab`,
      },
      {
        id: 'bg-worker',
        type: 'background_page',
        url: 'https://127.0.0.1:50000/c/bg',
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/bg-worker`,
      },
    ]);

    const pages = await listPages(server.port);
    assert.equal(pages.length, 1);
    assert.equal(pages[0].id, 'main-win');

    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

    // 1. injectOnce
    const injectRes = await injectOnce({ portFile, logger: silentLogger });
    assert.equal(injectRes.injectedCount, 1);
    assert.equal(injectRes.results[0].evalResult.injected, true);
    assert.equal(server.getPageState('main-win').docScripts.size, 1);

    // 2. startWatch：挂载已有窗口、凭 Target.targetCreated 事件自动追踪新开窗口（零轮询）、热重载 CSS
    const watcher = await startWatch({
      portFile,
      pidFile,
      logger: silentLogger,
    });
    try {
      assert.equal(existsSync(pidFile), true, 'startWatch 应写入 .watch.pid');
      assert.equal(watcher.getAttachedCount(), 1);

      server.addPage({ id: 'aux-win', title: 'Antigravity Second Window' });
      const attachDeadline = Date.now() + 500;
      while (watcher.getAttachedCount() < 2 && Date.now() < attachDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(watcher.getAttachedCount(), 2, '应无需手动 syncNow，仅凭 CDP Target 事件推送自动发现并注入新窗口');

      const reloaded = await watcher.reinjectNow();
      assert.equal(reloaded, 2, '应向全部已挂载页面热重载样式');
      assert.equal(server.getPageState('aux-win').docScripts.size, 1, '热重载应替换旧注册脚本而不是叠加');
    } finally {
      await watcher.stop();
    }
    assert.equal(existsSync(pidFile), false, 'stop 后应清理 .watch.pid');

    // 3. removeOnce：移除 DOM 注入内容
    const removeRes = await removeOnce({ portFile, pidFile, logger: silentLogger });
    assert.equal(removeRes.running, true);
    assert.equal(removeRes.removedCount, 2);
    for (const id of ['main-win', 'aux-win']) {
      const mockPage = domMap.get(id);
      assert.equal(mockPage.document.getElementById('dxl-antigravity-theme'), null);
      assert.equal(mockPage.document.querySelectorAll('[data-dxl-avatar]').length, 0);
    }

    // 4. Antigravity 未运行 / 端口不存在时 removeOnce 优雅退出
    const offlineRes = await removeOnce({
      portFile: join(dir, 'non-existent-port-file'),
      pidFile,
      logger: silentLogger,
    });
    assert.equal(offlineRes.running, false);
    assert.equal(offlineRes.removedCount, 0);

    // 5. 若页面存在 #ag-custom-fonts (theme-patch)，injectOnce 应识别并打印警告
    server.addPage({ id: 'conflict-win', title: 'Conflict Window' });
    const conflictPage = createMockAntigravityPage({ light: true });
    const fakeAgStyle = conflictPage.document.createElement('style');
    fakeAgStyle.id = 'ag-custom-fonts';
    conflictPage.elements.head.appendChild(fakeAgStyle);
    domMap.set('conflict-win', conflictPage);

    const warnings = [];
    const conflictRes = await injectOnce({
      portFile,
      logger: {
        log: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });
    assert.equal(conflictRes.injectedCount, 3);
    assert.equal(
      warnings.some((w) => w.includes('chuanban-antigravity-theme-patch')),
      true,
      '检测到 #ag-custom-fonts 时应打印冲突警告',
    );
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('document-start 场景下在 head/body 就绪后自动迁移样式至 head 并完成舞台与头像初始化', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    version: '0.1.0',
  });

  const page = createMockAntigravityPage({ light: true });
  const savedHead = page.elements.head;
  const savedBody = page.elements.body;
  page.window.electronNative = {}; // 已由 preload 确认宿主，允许在 body 出现前上色
  savedHead.remove();
  savedBody.remove();
  page.document.head = null;
  page.document.body = null;
  page.document.readyState = 'loading';

  const listeners = new Map();
  page.document.addEventListener = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  page.document.removeEventListener = (type, fn) => {
    listeners.get(type)?.delete(fn);
  };

  const earlyRes = page.evaluate(script);
  assert.equal(earlyRes.injected, true);
  assert.equal(earlyRes.lightMode, false);
  const earlyStyle = page.document.getElementById('dxl-antigravity-theme');
  assert.ok(earlyStyle);
  assert.equal(earlyStyle.parentElement, page.elements.docEl, 'head 尚未出现时样式应暂挂在 html 下');

  page.elements.docEl.appendChild(savedHead);
  page.elements.docEl.appendChild(savedBody);
  page.document.head = savedHead;
  page.document.body = savedBody;
  page.document.readyState = 'complete';
  for (const fn of Array.from(listeners.get('DOMContentLoaded') || [])) {
    listeners.get('DOMContentLoaded').delete(fn);
    fn();
  }

  assert.equal(earlyStyle.parentElement, savedHead, 'DOM 就绪后样式应迁入 document.head');
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), 'conversation');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 1);
});

test('startWatch 监听目录变化支持新建 user/i18n.override.json 热重载，removeOnce 终止进程并清理 .watch.pid', async () => {
  const domMap = new Map();
  const server = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        const page = createMockAntigravityPage({ light: true });
        const label = page.document.createElement('button');
        label.appendChild(page.document.createTextNode('New Conversation'));
        page.elements.sidebar.appendChild(label);
        page.customLabel = label;
        domMap.set(pageState.id, page);
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });

  const dir = mkdtempSync(join(tmpdir(), 'dxl-watch-dir-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const pidFile = join(dir, '.watch.pid');
  const tempRoot = join(dir, 'workspace');
  mkdirSync(join(tempRoot, 'assets', 'characters', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'scenes', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'textures', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'i18n'), { recursive: true });
  mkdirSync(join(tempRoot, 'src'), { recursive: true });
  mkdirSync(join(tempRoot, 'user'), { recursive: true });

  cpSync(new URL('../assets/characters/web/avatar.webp', import.meta.url), join(tempRoot, 'assets', 'characters', 'web', 'avatar.webp'));
  cpSync(new URL('../assets/scenes/web/reading.webp', import.meta.url), join(tempRoot, 'assets', 'scenes', 'web', 'reading.webp'));
  cpSync(new URL('../assets/textures/web/paper.webp', import.meta.url), join(tempRoot, 'assets', 'textures', 'web', 'paper.webp'));
  cpSync(new URL('../src/theme.css', import.meta.url), join(tempRoot, 'src', 'theme.css'));
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  writeFileSync(join(tempRoot, 'assets', 'i18n', 'zh-CN.json'), JSON.stringify({ 'New Conversation': '新建对话' }), 'utf8');
  writeFileSync(portFile, `${server.port}\n`, 'utf8');

  let dummyChild = null;
  try {
    server.addPage({ id: 'win-dir', title: 'Antigravity' });
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

    const watcher = await startWatch({
      rootDir: tempRoot,
      portFile,
      pidFile,
      i18n: true,
      pollIntervalMs: 5000,
      cssDebounceMs: 40,
      logger: silentLogger,
    });
    try {
      const page = domMap.get('win-dir');
      assert.equal(page.customLabel.textContent, '新建对话');

      // 在启动时 user/i18n.override.json 并不存在，运行期新建后应自动触发热重载
      writeFileSync(
        join(tempRoot, 'user', 'i18n.override.json'),
        JSON.stringify({ 'New Conversation': '目录监听新建热重载' }),
        'utf8',
      );
      const deadline = Date.now() + 2500;
      while (page.customLabel.textContent !== '目录监听新建热重载' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(page.customLabel.textContent, '目录监听新建热重载');

      const [r1, r2] = await Promise.all([watcher.reinjectNow(), watcher.reinjectNow()]);
      assert.equal(r1, 1);
      assert.equal(r2, 1);
      assert.equal(server.getPageState('win-dir').docScripts.size, 1);
    } finally {
      await watcher.stop();
    }

    // 模拟仍在运行的外部监听进程 + .watch.pid，验证 removeOnce 在终止进程后清理残留 .watch.pid
    const entry = join(dir, 'bin', 'watch.js');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(entry, 'setInterval(() => {}, 1000);');
    dummyChild = spawn(process.execPath, [entry, '--daemon'], { stdio: 'ignore' });
    writeFileSync(pidFile, `${dummyChild.pid}\n`, 'utf8');
    const exitPromise = new Promise((resolveExit) => {
      dummyChild.once('exit', resolveExit);
    });

    const removeRes = await removeOnce({ portFile, pidFile, logger: silentLogger });
    assert.equal(removeRes.stoppedWatcher, true);
    await exitPromise;
    assert.equal(existsSync(pidFile), false, 'removeOnce 停止监听进程后应清理 .watch.pid');
  } finally {
    if (dummyChild && dummyChild.exitCode === null) {
      try {
        dummyChild.kill();
      } catch {
        // 忽略清理子进程异常
      }
    }
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧版内联载荷缺失或伪造 SHA-256 时重新编译并修复缓存', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-inline-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = join(dir, 'payload-cache.json');
  const compile = () => prepareRuntimePayload({ rootDir: ROOT, cacheFile });
  const trusted = compile();
  const { fingerprint, version } = JSON.parse(readFileSync(cacheFile, 'utf8'));
  for (const scriptSha256 of [undefined, 'bad', '0'.repeat(64)]) {
    writeFileSync(cacheFile, JSON.stringify({ fingerprint, version, script: 'untrusted', scriptSha256 }));
    const rebuilt = compile();
    assert.equal(rebuilt.fromCache, false);
    assert.equal(rebuilt.script, trusted.script);
    assert.equal(compile().fromCache, true);
  }
});

function createDevPage() {
  const page = createMockAntigravityPage();
  page.evaluate('location = new URL("http://localhost:3000/")');
  const { body } = page.document;
  body.className = '';
  body.textContent = '';
  const button = page.document.createElement('button');
  button.appendChild(page.document.createTextNode('Settings'));
  body.appendChild(button);
  return page;
}

function assertUntouched(page) {
  assert.equal(page.elements.head.children.length, 0);
  assert.equal(page.document.getElementById('dxl-antigravity-theme'), null);
  assert.equal(page.elements.docEl.attributes.size, 0);
  assert.equal(page.elements.body.textContent, 'Settings');
  assert.equal(page.observers.length, 0);
  assert.equal(Object.keys(page.window).some((key) => key.startsWith('__dxl')), false);
}

test('localhost 开发页跳过上色、完整注入和卸载，零 DOM 写入，旧主题痕迹仍可清理', (t) => {
  const page = createDevPage();
  const remove = t.mock.method(page.elements.docEl, 'removeAttribute');
  for (const script of [buildFastPaintScript('body {}'), buildInjectScript('body {}', { i18nDict: { Settings: '设置' } })]) {
    assert.deepEqual({ ...page.evaluate(script) }, { injected: false, skipped: 'non-antigravity-host' });
    assertUntouched(page);
  }
  assert.deepEqual({ ...page.evaluate(REMOVE_EXPRESSION) }, { removed: false, skipped: 'non-antigravity-host' });
  assert.equal(remove.mock.callCount(), 0);
  assertUntouched(page);
  page.elements.body.setAttribute('data-dxl-stage', 'conversation');
  assert.equal(page.evaluate(REMOVE_EXPRESSION).removedStage, 1);
  assert.equal(page.elements.body.hasAttribute('data-dxl-stage'), false);
  page.elements.docEl.setAttribute('data-dxl-theme', 'old');
  assert.equal(page.evaluate(REMOVE_EXPRESSION).removed, true);
  assertUntouched(page);
});

test('候选地址上的协议、宿主全局标识、主题类和结构特征均可独立放行', () => {
  const script = buildInjectScript('body {}', { i18n: false, snow: false });
  for (const marker of [
    'vscode-file:', 'electronNative', 'electronUpdater', 'agyComputerPreview',
    'theme-standalone', 'theme-light', 'theme-dark', 'app-logo-menu-trigger',
    'app-icon-new-conversation-button', 'sidebar-navigation-items', 'data-main-content-body', 'bg-sidebar',
  ]) {
    const page = createDevPage();
    const { body } = page.elements;
    const child = body.firstElementChild;
    if (marker === 'vscode-file:') page.evaluate('location = new URL("vscode-file://vscode-app/workbench.html")');
    else if (marker.startsWith('theme-')) body.className = marker;
    else if (marker === 'bg-sidebar') child.className = marker;
    else if (marker === 'data-main-content-body') child.setAttribute(marker, '');
    else if (marker.includes('-')) child.setAttribute('data-testid', marker);
    else page.window[marker] = {};
    assert.equal(page.evaluate(script).injected, true, marker);
    page.evaluate(REMOVE_EXPRESSION);
  }
});

test('document-start 未确认宿主时等待 DOM 就绪，复核后只初始化合法宿主', async () => {
  const fast = buildFastPaintScript('body {}');
  const full = buildInjectScript('body {}', { i18n: true, i18nDict: { Settings: '设置' } });
  for (const host of [false, true]) {
    const page = createDevPage();
    const { document, elements: { body, docEl } } = page;
    body.remove();
    document.body = null;
    document.readyState = 'loading';
    const ready = new EventTarget();
    document.addEventListener = ready.addEventListener.bind(ready);
    const first = page.evaluate(fast);
    const second = page.evaluate(full);
    assertUntouched(page);
    if (host) body.classList.add('theme-light');
    document.body = docEl.appendChild(body);
    document.readyState = 'interactive';
    ready.dispatchEvent(new Event('DOMContentLoaded'));
    if (host) {
      assert.equal((await first).fastPainted, true);
      assert.equal((await second).injected, true);
      assert.equal(body.textContent, '设置');
      assert.ok(document.getElementById('dxl-antigravity-theme'));
      page.evaluate(REMOVE_EXPRESSION);
    } else {
      assert.equal((await first).skipped, 'non-antigravity-host');
      assert.equal((await second).skipped, 'non-antigravity-host');
      assertUntouched(page);
    }
  }
});

test('热切号 reload 的预注册脚本在 DOMContentLoaded 后仍等待迟到的宿主标识', async () => {
  const script = buildInjectScript('body {}', { i18n: false, snow: false });
  for (const hasBody of [false, true]) {
    const page = createDevPage();
    const { document, elements: { body } } = page;
    document.readyState = 'loading';
    if (!hasBody) document.body = null;
    const ready = new EventTarget();
    document.addEventListener = ready.addEventListener.bind(ready);
    const result = page.evaluate(script);
    document.body = body;
    document.readyState = 'interactive';
    ready.dispatchEvent(new Event('DOMContentLoaded'));
    await new Promise((resolve) => setImmediate(resolve));
    assertUntouched(page);
    document.readyState = 'complete';
    if (hasBody) page.window.electronNative = {};
    else body.className = 'theme-standalone theme-light';
    assert.equal((await result).injected, true);
    assert.equal(typeof page.window.__dxlCleanup, 'function');
    page.evaluate(REMOVE_EXPRESSION);
  }
});

test('localhost 开发页不预注册、不挂载，单次注入与卸载分别统计跳过', async (t) => {
  const page = createDevPage();
  const server = await startMockCdpServer({ onEvaluate: (_, js) => page.evaluate(js) });
  t.after(() => server.close());
  const state = server.addPage({ id: 'dev', url: 'http://localhost:3000/' });
  const options = {
    port: server.port, pidFile: join(tmpdir(), 'dxl-dev-' + process.pid + '.pid'),
    watchCoreAssets: false, logger: { log() {}, warn() {} },
  };
  const injected = await injectOnce(options);
  assert.equal(injected.injectedCount, 0);
  assert.equal(injected.skippedCount, 1);
  assert.equal(injected.failures.length, 0);
  const watcher = await startWatch(options);
  try {
    assert.equal(watcher.getAttachedCount(), 0);
    assert.equal(await watcher.reinjectNow(), 0);
  } finally {
    await watcher.stop();
  }
  assert.equal(state.commands.some(({ method }) => method === 'Page.addScriptToEvaluateOnNewDocument'), false);
  const removed = await removeOnce(options);
  assert.equal(removed.removedCount, 0);
  assert.equal(removed.skippedCount, 1);
  assert.equal(removed.failures.length, 0);
  assertUntouched(page);
});

test('完整注入被拒绝时，立即和延迟模式均不得发送或排队新文档脚本', async (t) => {
  const send = t.mock.fn(async () => ({ identifier: 'unexpected' }));
  const scheduleRegister = t.mock.fn((task) => task());
  const evaluate = async () => ({ injected: false, skipped: 'foreign-url' });
  for (const deferNewDocument of [false, true]) {
    const result = await injectPageSession({ evaluate, send }, 'test', { deferNewDocument, scheduleRegister });
    assert.equal(result.skipped, true);
    assert.equal(result.scriptId, null);
    assert.equal(result.registerPromise, null);
  }
  assert.equal(send.mock.callCount(), 0);
  assert.equal(scheduleRegister.mock.callCount(), 0);
});

async function watchMainWindow(t, fetchImpl) {
  let page = createMockAntigravityPage({ light: true });
  const server = await startMockCdpServer({ onEvaluate: (_, js) => page.evaluate(js) });
  const state = server.addPage({ id: 'main', url: 'http://127.0.0.1:51893/c/a' });
  const watcher = await startWatch({
    port: server.port, fetchImpl, pidFile: join(tmpdir(), 'dxl-switch-' + process.pid + '.pid'),
    watchCoreAssets: false, i18n: false, snow: false, logger: { log() {}, warn() {} },
  });
  t.after(async () => {
    await watcher.stop();
    await server.close();
  });
  const waitForTheme = () => t.waitFor(() => {
    assert.equal(typeof page.window.__dxlCleanup, 'function');
    assert.ok(page.document.getElementById('dxl-antigravity-theme')?.getAttribute('data-dxl-css-sig'));
    assert.equal(watcher.getAttachedCount(), 1);
    assert.equal(state.docScripts.size, 1);
  });
  await waitForTheme();
  const replaceDocument = (url, next = createMockAntigravityPage({ light: true })) => {
    page = next;
    page.evaluate(`location = new URL(${JSON.stringify(url)})`);
    return page;
  };
  return { state, watcher, waitForTheme, replaceDocument };
}

test('热切号经 data 过渡页返回新端口，宿主稍后就绪时自动重新挂载', async (t) => {
  const { state, watcher, waitForTheme, replaceDocument } = await watchMainWindow(t);
  const loading = 'data:text/html,loading';
  replaceDocument(loading);
  state.navigate(loading);
  await t.waitFor(() => {
    assert.equal(watcher.getAttachedCount(), 0);
    assert.equal(state.docScripts.size, 0);
  });
  const url = 'http://127.0.0.1:51894/c/b';
  const page = replaceDocument(url, createDevPage());
  const before = state.evaluations.length;
  state.navigate(url);
  await t.waitFor(() => assert.ok(state.evaluations.length > before));
  assertUntouched(page);
  assert.equal(state.docScripts.size, 0);
  page.window.electronNative = {};
  await waitForTheme();
});

test('热切号同一 target 跨端口和路由时补注，跳到开发页后撤销预注册', async (t) => {
  const { state, watcher, waitForTheme, replaceDocument } = await watchMainWindow(t);
  const url = 'http://127.0.0.1:51894/c/b';
  const page = replaceDocument(url);
  state.navigate(url);
  await waitForTheme();
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), 'conversation');
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 1);
  const dev = replaceDocument('http://localhost:3000/', createDevPage());
  state.navigate('http://localhost:3000/');
  await t.waitFor(() => {
    assert.equal(watcher.getAttachedCount(), 0);
    assert.equal(state.docScripts.size, 0);
  });
  assertUntouched(dev);
});

test('热切号同 URL reload 未执行预注册脚本，无 Target 事件也能恢复主题', async (t) => {
  const { state, waitForTheme, replaceDocument } = await watchMainWindow(t);
  const page = replaceDocument(state.url);
  state.fireLoad();
  await waitForTheme();
  const cleanup = page.window.__dxlCleanup;
  const [id] = state.docScripts.keys();
  const before = state.evaluations.length;
  state.fireLoad();
  await t.waitFor(() => assert.ok(state.evaluations.length > before));
  assert.equal(page.window.__dxlCleanup, cleanup);
  assert.ok(state.docScripts.has(id));
});

test('热切号从外站返回时 /json/list 仍是过渡页，后续无事件也能补挂', async (t) => {
  let stale = false;
  const { state, waitForTheme, replaceDocument } = await watchMainWindow(t, (url, options) => {
    if (!stale) return fetch(url, options);
    stale = false;
    return Response.json([]);
  });
  const url = state.url;
  state.navigate('https://example.org/login');
  await t.waitFor(() => assert.equal(state.docScripts.size, 0));
  replaceDocument(url);
  stale = true;
  state.navigate(url);
  await waitForTheme();
});

test('watch 外站导航与热更新跳过都撤销旧预注册并清理会话', async (t) => {
  let skipped = false;
  const server = await startMockCdpServer({
    onEvaluate: () => skipped ? { injected: false, skipped: 'non-antigravity-host' } : { injected: true },
  });
  t.after(() => server.close());
  const external = server.addPage({ id: 'external' });
  const dev = server.addPage({ id: 'dev' });
  const watcher = await startWatch({
    port: server.port, pidFile: join(tmpdir(), 'dxl-nav-' + process.pid + '.pid'),
    watchCoreAssets: false, i18n: false, logger: { log() {}, warn() {} },
  });
  try {
    assert.equal(watcher.getAttachedCount(), 2);
    external.navigate('https://example.org/');
    await t.waitFor(() => {
      assert.equal(watcher.getAttachedCount(), 1);
      assert.equal(external.docScripts.size, 0);
    });
    skipped = true;
    assert.equal(await watcher.reinjectNow(), 0);
    assert.equal(watcher.getAttachedCount(), 0);
    for (const state of [external, dev]) {
      assert.equal(state.docScripts.size, 0);
      const registrations = state.commands.filter(({ method }) => method.endsWith('ScriptToEvaluateOnNewDocument'));
      assert.deepEqual(registrations.map(({ method }) => method), [
        'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument',
      ]);
    }
  } finally {
    await watcher.stop();
  }
});

test('isAntigravityAppUrl 与页面端二次防护严格排除外部网页与 iframe，且单页失败不影响其他页面', async () => {
  // 1. URL 白名单判定
  assert.equal(isAntigravityAppUrl('http://127.0.0.1:64921/c/123?project=abc'), true);
  assert.equal(isAntigravityAppUrl('http://localhost:8080/'), true);
  assert.equal(isAntigravityAppUrl('http://[::1]:8443/'), true);
  assert.equal(isAntigravityAppUrl('http://127.0.0.1'), true);
  assert.equal(isAntigravityAppUrl('https://127.0.0.1:63587/c/123?project=abc'), true);
  assert.equal(isAntigravityAppUrl('https://localhost:8080/'), true);
  assert.equal(isAntigravityAppUrl('https://[::1]:8443/app'), true);
  assert.equal(isAntigravityAppUrl('vscode-file://vscode-app/workbench/workbench.html'), true);

  assert.equal(isAntigravityAppUrl('https://cet.neea.edu.cn/'), false);
  assert.equal(isAntigravityAppUrl('http://example.com/'), false);
  assert.equal(isAntigravityAppUrl('file://localhost/app'), false);
  assert.equal(isAntigravityAppUrl('about:blank'), false);
  assert.equal(isAntigravityAppUrl('devtools://devtools/bundled/inspector.html'), false);
  assert.equal(isAntigravityAppUrl('data:text/html,hello'), false);

  // 2. 页面端脚本二次防护（外部 URL 与 subframe）
  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, { avatar: false, shift: true, i18n: false, version: '0.1.0' });

  const foreignPage = createMockAntigravityPage({ light: true });
  foreignPage.evaluate('globalThis.location = { href: "https://cet.neea.edu.cn/" };');
  const foreignRes = foreignPage.evaluate(script);
  assert.equal(foreignRes.injected, false);
  assert.equal(foreignRes.skipped, 'foreign-url');
  assert.equal(foreignPage.evaluate(REMOVE_EXPRESSION).skipped, 'foreign-url');
  assert.equal(foreignPage.document.getElementById('dxl-antigravity-theme'), null);

  const iframePage = createMockAntigravityPage({ light: true });
  iframePage.evaluate('window.top = {}; globalThis.location = { href: "https://127.0.0.1:63587/c/1" };');
  const iframeRes = iframePage.evaluate(script);
  assert.equal(iframeRes.injected, false);
  assert.equal(iframeRes.skipped, 'subframe');
  assert.equal(iframePage.evaluate(REMOVE_EXPRESSION).skipped, 'subframe');
  assert.equal(iframePage.document.getElementById('dxl-antigravity-theme'), null);

  // 3. 单页故障容错：其中一个 target WebSocket 连接失败时，其余页面仍能正常 injectOnce / removeOnce
  const domMap = new Map();
  const server = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        domMap.set(pageState.id, createMockAntigravityPage({ light: true }));
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });
  try {
    server.addPage({ id: 'good-win', title: 'Antigravity Good' });
    server.addPage({ id: 'dev-win', url: 'http://localhost:3000/' });
    domMap.set('dev-win', createDevPage());
    server.setRawTargets([
      {
        id: 'dead-win',
        type: 'page',
        title: 'Broken Target',
        url: `https://127.0.0.1:${server.port}/c/dead`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${server.port}/devtools/page/nonexistent`,
      },
    ]);

    const warnings = [];
    const logger = { log: () => {}, warn: (m) => warnings.push(m), error: () => {} };

    const injectRes = await injectOnce({ port: server.port, timeoutMs: 500, logger });
    assert.equal(injectRes.injectedCount, 1);
    assert.equal(injectRes.skippedCount, 1);
    assert.equal(injectRes.skipped[0].id, 'dev-win');
    assert.equal(injectRes.failedCount, 1);
    assert.equal(injectRes.failures.length, 1);
    assert.equal(injectRes.failures[0].id, 'dead-win');
    assert.ok(domMap.get('good-win').document.getElementById('dxl-antigravity-theme'));

    // 必须显式指定隔离的 pidFile，否则会读取仓库根目录 .watch.pid 并误杀本机正在运行的真实守护进程
    const isolatedPidFile = join(tmpdir(), `dxl-test-${process.pid}-${Date.now()}.pid`);
    const removeRes = await removeOnce({ port: server.port, timeoutMs: 500, logger, pidFile: isolatedPidFile });
    assert.equal(removeRes.removedCount, 1);
    assert.equal(removeRes.skippedCount, 1);
    assert.equal(removeRes.skipped[0].id, 'dev-win');
    assert.equal(removeRes.failedCount, 1);
    assert.equal(removeRes.failures.length, 1);
    assert.equal(domMap.get('good-win').document.getElementById('dxl-antigravity-theme'), null);
    assert.ok(warnings.length >= 2);
  } finally {
    await server.close();
  }
});

test('MiniWebSocket 关闭竞态与缓冲复位安全，startWatch.stop 不误删新进程覆写的 .watch.pid', async () => {
  // 1. 单包多帧中第 1 帧同步关闭连接时，不解析第 2 帧且正确复位 _buffered
  const makeServerTextFrame = (text) => {
    const body = Buffer.from(text, 'utf8');
    return Buffer.concat([Buffer.from([0x81, body.length]), body]);
  };
  const wsSockets = new Set();
  const wsServer = createServer();
  let delayedSocketRef = null;
  wsServer.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const writeHandshake = () => {
      if (socket.destroyed) return;
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    };
    if (req.url === '/multi-frame') {
      writeHandshake();
      socket.write(Buffer.concat([makeServerTextFrame('first'), makeServerTextFrame('second')]));
    } else if (req.url === '/delayed') {
      delayedSocketRef = socket;
      setTimeout(writeHandshake, 40);
    }
  });
  await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
  const wsPort = wsServer.address().port;

  try {
    const received = [];
    await new Promise((resolve, reject) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${wsPort}/multi-frame`);
      ws.addEventListener('message', (ev) => {
        received.push(ev.data);
        ws.close();
      });
      ws.addEventListener('error', (ev) => reject(ev.error || new Error(ev.message)));
      ws.addEventListener('close', () => {
        assert.equal(ws._buffered, 0);
        resolve();
      });
    });
    assert.deepEqual(received, ['first']);

    // 握手未完成即 close 时不复活、不触发 open
    let openedAfterClose = false;
    await new Promise((resolve) => {
      const ws2 = new MiniWebSocket(`ws://127.0.0.1:${wsPort}/delayed`);
      ws2.addEventListener('open', () => {
        openedAfterClose = true;
      });
      ws2.addEventListener('close', resolve);
      ws2.close();
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(openedAfterClose, false);
    assert.equal(delayedSocketRef ? delayedSocketRef.destroyed || delayedSocketRef.closed : true, true);
  } finally {
    for (const sock of wsSockets) sock.destroy();
    await new Promise((r) => wsServer.close(r));
  }

  // 2. startWatch.stop 仅清理自己拥有的 .watch.pid
  const dir = mkdtempSync(join(tmpdir(), 'dxl-pid-owner-'));
  const pidFile = join(dir, '.watch.pid');
  const portFile = join(dir, 'DevToolsActivePort');
  try {
    const watcher = await startWatch({
      rootDir: ROOT,
      portFile,
      pidFile,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(readFileSync(pidFile, 'utf8').trim(), String(process.pid));
    writeFileSync(pidFile, '999999\n', 'utf8');
    await watcher.stop();
    assert.equal(existsSync(pidFile), true, '新进程覆写 PID 后，旧进程 stop 不应误删文件');
    assert.equal(readFileSync(pidFile, 'utf8').trim(), '999999');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('回归测试：MiniWebSocket UTF-8 关闭原因截断/半开兜底/64位帧长校验，startWatch.stop 竞态与缺失目录重建监听', async () => {
  // 1. MiniWebSocket.close 按 UTF-8 字节截断 reason <= 123 字节，半开 Close 帧兜底销毁，len=127 超限报错
  const wsSockets = new Set();
  let lastClosePayload = null;
  const wsServer = createServer();
  wsServer.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    if (req.url === '/utf8-close') {
      let rx = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        rx = Buffer.concat([rx, chunk]);
        if (rx.length < 6) return;
        const lenByte = rx[1] & 0x7f;
        if (lenByte >= 126) {
          lastClosePayload = Buffer.alloc(lenByte + 10);
          socket.end();
          return;
        }
        if (rx.length < 6 + lenByte) return;
        const mask = rx.subarray(2, 6);
        const body = Buffer.from(rx.subarray(6, 6 + lenByte));
        for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
        lastClosePayload = body;
        socket.end(Buffer.from([0x88, 0x00]));
      });
    } else if (req.url === '/half-open-close') {
      // 服务端发送 Close 帧后故意不关闭 TCP 连接，验证客户端 _closeTimer 兜底
      socket.write(Buffer.from([0x88, 0x02, 0x03, 0xe8]));
    } else if (req.url === '/oversized-64bit') {
      const badHeader = Buffer.alloc(10);
      badHeader[0] = 0x82;
      badHeader[1] = 127;
      badHeader.writeBigUInt64BE(BigInt(128 * 1024 * 1024), 2);
      socket.write(badHeader);
    }
  });
  await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
  const wsPort = wsServer.address().port;

  try {
    await new Promise((resolve) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${wsPort}/utf8-close`);
      ws.addEventListener('open', () => ws.close(1000, '冬'.repeat(60)));
      ws.addEventListener('close', resolve);
    });
    assert.ok(lastClosePayload);
    assert.ok(lastClosePayload.length <= 125, `Close 帧负载不得超过 125 字节，实际 ${lastClosePayload.length}`);
    assert.equal(lastClosePayload.subarray(2).toString('utf8'), '冬'.repeat(41));

    await new Promise((resolve, reject) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${wsPort}/half-open-close`);
      const guard = setTimeout(() => reject(new Error('半开 Close 帧未在预期时间内兜底关闭')), 2200);
      ws.addEventListener('close', () => {
        clearTimeout(guard);
        assert.equal(ws.readyState, MiniWebSocket.CLOSED);
        resolve();
      });
    });

    const errMsg = await new Promise((resolve, reject) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${wsPort}/oversized-64bit`);
      let capturedErr = null;
      ws.addEventListener('error', (ev) => {
        capturedErr = ev.message;
      });
      ws.addEventListener('close', () => {
        if (capturedErr) resolve(capturedErr);
        else reject(new Error('超限 64 位帧长未触发 error'));
      });
    });
    assert.match(errMsg, /超出安全上限|非法/);
  } finally {
    for (const sock of wsSockets) sock.destroy();
    await new Promise((r) => wsServer.close(r));
  }

  // 2. startWatch.stop() 与 runSyncPass() 并发竞态不泄漏 CdpSession
  const raceSockets = new Set();
  let releaseDelayedUpgrade = null;
  const raceServer = createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = raceServer.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'race-page',
            type: 'page',
            title: 'Antigravity Race',
            url: `https://127.0.0.1:${addr.port}/c/race`,
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/race-page`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  let pageAdded = false;
  raceServer.on('upgrade', (req, socket) => {
    raceSockets.add(socket);
    socket.on('close', () => raceSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    const completeHandshake = () => {
      if (socket.destroyed) return;
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    };
    if (req.url === '/devtools/page/race-page' && pageAdded) {
      releaseDelayedUpgrade = completeHandshake;
    } else {
      socket.destroy();
    }
  });
  await new Promise((resolve) => raceServer.listen(0, '127.0.0.1', resolve));
  const racePort = raceServer.address().port;

  const raceDir = mkdtempSync(join(tmpdir(), 'dxl-stop-race-'));
  const racePidFile = join(raceDir, '.watch.pid');
  try {
    const watcher = await startWatch({
      rootDir: ROOT,
      port: racePort,
      portFile: join(raceDir, 'missing-port'),
      pidFile: racePidFile,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () =>
          pageAdded
            ? [
                {
                  id: 'race-page',
                  type: 'page',
                  title: 'Antigravity Race',
                  url: `https://127.0.0.1:${racePort}/c/race`,
                  webSocketDebuggerUrl: `ws://127.0.0.1:${racePort}/devtools/page/race-page`,
                },
              ]
            : [],
      }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    pageAdded = true;
    const syncP = watcher.syncNow();
    const waitDeadline = Date.now() + 1500;
    while (!releaseDelayedUpgrade && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(releaseDelayedUpgrade, 'runSyncPass 应已发起 WebSocket 连接');
    const stopP = watcher.stop();
    releaseDelayedUpgrade();
    await Promise.all([stopP, syncP]);
    assert.equal(watcher.getAttachedCount(), 0, 'stop() 与 syncNow() 并发竞态不得遗留已挂载会话');
  } finally {
    for (const sock of raceSockets) sock.destroy();
    await new Promise((r) => raceServer.close(r));
    rmSync(raceDir, { recursive: true, force: true });
  }

  // 3. 初始缺失嵌套 portDir 与 user/ 目录，运行期创建及删建后仍能自动挂接并触发注入与热重载
  const domMap = new Map();
  const cdpServer = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        const page = createMockAntigravityPage({ light: true });
        const btn = page.document.createElement('button');
        btn.appendChild(page.document.createTextNode('New Conversation'));
        page.elements.sidebar.appendChild(btn);
        page.customLabel = btn;
        domMap.set(pageState.id, page);
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });
  const watchDir = mkdtempSync(join(tmpdir(), 'dxl-missing-dir-'));
  const tempRoot = join(watchDir, 'workspace');
  const nestedPortDir = join(watchDir, 'nested', 'cfg', 'Antigravity');
  const nestedPortFile = join(nestedPortDir, 'DevToolsActivePort');
  const watchPidFile = join(watchDir, '.watch.pid');
  mkdirSync(join(tempRoot, 'assets', 'characters', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'scenes', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'textures', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'i18n'), { recursive: true });
  mkdirSync(join(tempRoot, 'src'), { recursive: true });
  cpSync(new URL('../assets/characters/web/avatar.webp', import.meta.url), join(tempRoot, 'assets', 'characters', 'web', 'avatar.webp'));
  cpSync(new URL('../assets/scenes/web/reading.webp', import.meta.url), join(tempRoot, 'assets', 'scenes', 'web', 'reading.webp'));
  cpSync(new URL('../assets/textures/web/paper.webp', import.meta.url), join(tempRoot, 'assets', 'textures', 'web', 'paper.webp'));
  cpSync(new URL('../src/theme.css', import.meta.url), join(tempRoot, 'src', 'theme.css'));
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  writeFileSync(join(tempRoot, 'assets', 'i18n', 'zh-CN.json'), JSON.stringify({ 'New Conversation': '新建对话' }), 'utf8');

  try {
    cdpServer.addPage({ id: 'late-dir-win', title: 'Antigravity' });
    const watcher = await startWatch({
      rootDir: tempRoot,
      portFile: nestedPortFile,
      pidFile: watchPidFile,
      i18n: true,
      cssDebounceMs: 40,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      assert.equal(watcher.getAttachedCount(), 0);
      // 先后创建多层不存在的 portDir 与 DevToolsActivePort
      mkdirSync(nestedPortDir, { recursive: true });
      writeFileSync(nestedPortFile, `${cdpServer.port}\n`, 'utf8');
      const connectDeadline = Date.now() + 2500;
      while (watcher.getAttachedCount() < 1 && Date.now() < connectDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(watcher.getAttachedCount(), 1, '缺失的多层 portDir 创建后应自动恢复监听并注入');

      // 启动时不存在 user/ 目录，运行期创建 user/ 并写入 i18n.override.json
      mkdirSync(join(tempRoot, 'user'), { recursive: true });
      writeFileSync(
        join(tempRoot, 'user', 'i18n.override.json'),
        JSON.stringify({ 'New Conversation': '延迟目录热重载' }),
        'utf8',
      );
      const reloadDeadline = Date.now() + 2500;
      const page = domMap.get('late-dir-win');
      while (page.customLabel.textContent !== '延迟目录热重载' && Date.now() < reloadDeadline) {
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.equal(page.customLabel.textContent, '延迟目录热重载');
    } finally {
      await watcher.stop();
    }
  } finally {
    await cdpServer.close();
    rmSync(watchDir, { recursive: true, force: true });
  }
});

test('prepareRuntimePayload 预编译指纹缓存命中、配置变更失效与源文件更新失效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-payload-cache-'));
  const tempRoot = join(dir, 'repo');
  const cacheFile = join(dir, 'payload-cache.json');
  mkdirSync(join(tempRoot, 'assets', 'characters', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'scenes', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'textures', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'i18n'), { recursive: true });
  mkdirSync(join(tempRoot, 'src'), { recursive: true });
  cpSync(new URL('../assets/characters/web/avatar.webp', import.meta.url), join(tempRoot, 'assets', 'characters', 'web', 'avatar.webp'));
  cpSync(new URL('../assets/scenes/web/reading.webp', import.meta.url), join(tempRoot, 'assets', 'scenes', 'web', 'reading.webp'));
  cpSync(new URL('../assets/textures/web/paper.webp', import.meta.url), join(tempRoot, 'assets', 'textures', 'web', 'paper.webp'));
  cpSync(new URL('../src/theme.css', import.meta.url), join(tempRoot, 'src', 'theme.css'));
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  writeFileSync(join(tempRoot, 'assets', 'i18n', 'zh-CN.json'), JSON.stringify({ 'New Conversation': '新建对话' }), 'utf8');

  try {
    const first = prepareRuntimePayload({ rootDir: tempRoot, i18n: true, cacheFile });
    assert.equal(first.fromCache, false);
    assert.equal(existsSync(cacheFile), true);

    const second = prepareRuntimePayload({ rootDir: tempRoot, i18n: true, cacheFile });
    assert.equal(second.fromCache, true);
    assert.equal(second.script, first.script);
    assert.equal(second.version, first.version);

    const optChanged = prepareRuntimePayload({ rootDir: tempRoot, avatar: false, i18n: true, cacheFile });
    assert.equal(optChanged.fromCache, false);
    assert.notEqual(optChanged.script, first.script);

    writeFileSync(
      join(tempRoot, 'assets', 'i18n', 'zh-CN.json'),
      JSON.stringify({ 'New Conversation': '新建会话缓存失效' }),
      'utf8',
    );
    const srcChanged = prepareRuntimePayload({ rootDir: tempRoot, avatar: false, i18n: true, cacheFile });
    assert.equal(srcChanged.fromCache, false);
    assert.match(srcChanged.script, /新建会话缓存失效/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findConversationStage 排除 2.36.0 aux-pane-floating-composer-host 悬浮输入区，防止误标舞台', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  document.getElementById('root')?.remove();
  const root = document.createElement('div');
  root.id = 'root';
  elements.body.appendChild(root);

  const sheet = document.createElement('div');
  sheet.setAttribute('class', 'agy-sheet');
  const floatingHost = document.createElement('div');
  floatingHost.setAttribute('data-testid', 'aux-pane-floating-composer-host');
  const floatingBox = document.createElement('div');
  floatingBox.id = 'antigravity.agentSidePanelInputBox';
  const sendBtn = document.createElement('button');
  sendBtn.setAttribute('data-testid', 'send-button');
  floatingBox.appendChild(sendBtn);
  floatingHost.appendChild(floatingBox);
  sheet.appendChild(floatingHost);
  root.appendChild(sheet);

  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, { avatar: false, shift: true, i18n: false, version: '0.1.0' });
  const res = page.evaluate(script);
  assert.equal(res.injected, true);
  assert.equal(res.hasStage, false, '仅有悬浮输入框时不应误标任何对话舞台');
  assert.equal(floatingHost.getAttribute('data-dxl-stage'), null);
  assert.equal(sheet.getAttribute('data-dxl-stage'), null);
});

test('低占用优化：双文件预编译缓存(<4KB元数据)、零 Page.enable 与流式输出跳过全量重扫', async () => {
  // 1. 双文件预编译缓存与摘要校验
  const dir = mkdtempSync(join(tmpdir(), 'dxl-lean-cache-'));
  const tempRoot = join(dir, 'repo');
  const cacheFile = join(dir, 'payload-cache.json');
  const scriptCacheFile = getPayloadCacheScriptPath(cacheFile);
  mkdirSync(join(tempRoot, 'assets', 'characters', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'scenes', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'textures', 'web'), { recursive: true });
  mkdirSync(join(tempRoot, 'assets', 'i18n'), { recursive: true });
  mkdirSync(join(tempRoot, 'src'), { recursive: true });
  cpSync(new URL('../assets/characters/web/avatar.webp', import.meta.url), join(tempRoot, 'assets', 'characters', 'web', 'avatar.webp'));
  cpSync(new URL('../assets/scenes/web/reading.webp', import.meta.url), join(tempRoot, 'assets', 'scenes', 'web', 'reading.webp'));
  cpSync(new URL('../assets/textures/web/paper.webp', import.meta.url), join(tempRoot, 'assets', 'textures', 'web', 'paper.webp'));
  cpSync(new URL('../src/theme.css', import.meta.url), join(tempRoot, 'src', 'theme.css'));
  writeFileSync(join(tempRoot, 'package.json'), JSON.stringify({ version: '0.1.0' }), 'utf8');
  writeFileSync(join(tempRoot, 'assets', 'i18n', 'zh-CN.json'), JSON.stringify({ 'New Conversation': '新建对话' }), 'utf8');

  try {
    const first = prepareRuntimePayload({ rootDir: tempRoot, cacheFile });
    assert.equal(first.fromCache, false);
    assert.equal(existsSync(cacheFile), true);
    assert.equal(existsSync(scriptCacheFile), true);
    assert.ok(statSync(cacheFile).size < 4096, 'payload-cache.json 元数据体积应小于 4KB');
    const second = prepareRuntimePayload({ rootDir: tempRoot, cacheFile });
    assert.equal(second.fromCache, true);
    assert.equal(second.script, first.script);

    writeFileSync(scriptCacheFile, 'torn cache');
    const repaired = prepareRuntimePayload({ rootDir: tempRoot, cacheFile });
    assert.equal(repaired.fromCache, false);
    assert.equal(repaired.script, first.script);
    const metadata = JSON.parse(readFileSync(cacheFile, 'utf8'));
    assert.equal(metadata.scriptSha256, createHash('sha256').update(first.script).digest('hex'));
    delete metadata.scriptSha256;
    writeFileSync(cacheFile, JSON.stringify(metadata));
    const rebuilt = prepareRuntimePayload({ rootDir: tempRoot, cacheFile });
    assert.equal(rebuilt.fromCache, false, '缺少 scriptSha256 的双文件缓存应安全重建');
    assert.equal(
      JSON.parse(readFileSync(cacheFile, 'utf8')).scriptSha256,
      createHash('sha256').update(first.script).digest('hex'),
    );

    // 2. injectOnce 不发送 Page.enable 且仍注册 Page.addScriptToEvaluateOnNewDocument
    const server = await startMockCdpServer();
    server.addPage({ id: 'p-lean', title: 'Antigravity', url: 'https://127.0.0.1:443/app' });
    try {
      await injectOnce({ port: server.port, rootDir: tempRoot, logger: { log: () => {}, warn: () => {}, error: () => {} } });
      const state = server.getPageState('p-lean');
      assert.equal(
        state.commands.some((c) => c.method === 'Page.enable'),
        false,
        '注入会话不应发送多余 Page.enable 唤醒事件流',
      );
      assert.equal(
        state.commands.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'),
        true,
      );
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 3. 渲染进程流式 childList（在 reading-track 内）与非 body class 变更不触发全量重扫，body 深浅切换照常响应
  const page = createMockAntigravityPage({ light: true });
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT, assets });
  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    version: '0.1.0',
  });
  page.evaluate(script);

  const layoutObs = page.observers[0];
  let qsaCalls = 0;
  const origQsa = page.document.querySelectorAll;
  page.document.querySelectorAll = (...args) => {
    qsaCalls += 1;
    return origQsa(...args);
  };

  // 流式输出只在 replyTrack 内新增文本/span，不应重扫 stage/avatar
  const streamBubble = page.document.createElement('span');
  page.elements.replyTrack.appendChild(streamBubble);
  layoutObs.cb([{ type: 'childList', target: streamBubble }]);
  layoutObs.cb([{ type: 'attributes', target: page.elements.replyTrack }]);
  assert.equal(qsaCalls, 0, '气泡流式子节点与普通元素 class 抖动不应触发全量 querySelectorAll 重扫');

  // body 切换深色模式必须正常响应并清理 stage/avatar
  page.elements.body.classList.remove('theme-light');
  page.elements.body.classList.add('theme-dark');
  layoutObs.cb([{ type: 'attributes', target: page.elements.body }]);
  assert.ok(qsaCalls > 0);
  assert.equal(page.elements.stage.getAttribute('data-dxl-stage'), null);
  assert.equal(page.document.querySelectorAll('[data-dxl-avatar="true"]').length, 0);
});

test('启动提速优化：startWatch 解耦首屏注入与新文档预注册、单次热缓存校验及编译期 CSS/JS 压缩', async () => {
  // 1. 编译期 CSS 与 JS 压缩：剥离注释和冗余空白，同时保留字符串、calc() 空格与后代选择器空格
  const rawCss = [
    '/* 块注释不应保留 */',
    'html:has(> body.theme-light) :is(.foo, .bar) {',
    '  right: calc(47cqi - 800px) !important;',
    '  background-image: url("data:image/webp;base64,AAA/*keep*/BBB");',
    '}',
  ].join('\n');
  const compactedCss = compactInjectCss(rawCss);
  assert.equal(compactedCss.includes('块注释不应保留'), false);
  assert.ok(compactedCss.includes('html:has(> body.theme-light) :is(.foo,.bar){'));
  assert.ok(compactedCss.includes('calc(47cqi - 800px) !important'));
  assert.ok(compactedCss.includes('url("data:image/webp;base64,AAA/*keep*/BBB")'));

  const rawJs = [
    'function demo() {',
    '  // 独立注释行应剥离',
    '  const url = "https://127.0.0.1:443/app";',
    '  return url;',
    '}',
  ].join('\n');
  const compactedJs = compactInjectJs(rawJs);
  assert.equal(compactedJs.includes('独立注释行应剥离'), false);
  assert.ok(compactedJs.includes('const url = "https://127.0.0.1:443/app";'));

  const assets = loadThemeAssets(ROOT);
  const fullCss = buildThemeCss({ rootDir: ROOT, assets });
  const compiledScript = buildInjectScript(fullCss, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    version: '0.1.0',
  });
  assert.ok(
    compiledScript.length < fullCss.length + assets.avatar.dataUri.length + 80_000,
    `编译后注入脚本应保持紧凑体量（实际 ${compiledScript.length} B）`,
  );

  // 2. startWatch 首屏 Runtime.evaluate 完成后立即返回，不阻塞在慢速 Page.addScriptToEvaluateOnNewDocument 上；
  // 且 reinjectNow() 会等待未完成注册的 identifier 并清理替换，避免叠加残留
  const domMap = new Map();
  const server = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        domMap.set(pageState.id, createMockAntigravityPage({ light: true }));
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });
  server.addPage({ id: 'boot-fast-win', title: 'Antigravity Boot' });

  let registrations = 0;
  class DelayedNewDocWebSocket extends MiniWebSocket {
    send(data) {
      if (typeof data === 'string' && data.includes('"Page.addScriptToEvaluateOnNewDocument"')) {
        registrations++;
        setTimeout(() => {
          if (this.readyState === 1) {
            super.send(data);
          }
        }, 120);
        return;
      }
      super.send(data);
    }
  }

  const dir = mkdtempSync(join(tmpdir(), 'dxl-boot-opt-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const pidFile = join(dir, '.watch.pid');
  const cacheFile = join(dir, 'payload-cache.json');
  writeFileSync(portFile, `${server.port}\n`, 'utf8');

  try {
    // 预热双文件热缓存
    const warm = prepareRuntimePayload({ rootDir: ROOT, i18n: false, cacheFile });
    assert.equal(warm.fromCache, false);

    const watcher = await startWatch({
      rootDir: ROOT,
      portFile,
      pidFile,
      payloadCacheFile: cacheFile,
      watchCoreAssets: false,
      i18n: false,
      WebSocketImpl: DelayedNewDocWebSocket,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      assert.equal(watcher.getAttachedCount(), 1, '首屏 evaluate 完成后应立即挂载页面');
      const page = server.getPageState('boot-fast-win');
      assert.equal(page.docScripts.size, 0, '首屏挂载时，延迟的预注册应尚未完成');

      // 立即触发热更新：必须等待首轮异步注册完成并移除旧 scriptId，再注册新脚本
      const reloaded = await watcher.reinjectNow();
      assert.equal(reloaded, 1);
      assert.equal(registrations, 2, '首次注册和热重载均应发出注册请求');
      assert.equal(
        page.docScripts.size,
        1,
        '延迟注册竞态下热重载后仍应仅保留 1 份新文档脚本',
      );
    } finally {
      await watcher.stop();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('丝滑启动：两阶段骨架抢先上色、完整包无缝接管、预解码防陈旧回调与卸载零残留', async () => {
  const { buildFastCss } = await import('../src/assets.js');
  const { getPayloadCacheFastPath } = await import('../src/runner.js');

  // 1. 骨架脚本体量轻巧、无 Base64、先上色不占位 __dxlCleanup，被完整包接管且热重载不重播入场过渡
  const fastCss = buildFastCss({ rootDir: ROOT });
  const fastScript = buildFastPaintScript(fastCss, { shift: true, version: '0.1.0' });
  assert.ok(fastScript.length > 500 && fastScript.length < 25_000, `骨架脚本应 <25KB（实际 ${fastScript.length} B）`);
  assert.equal(fastScript.includes('data:image/webp;base64,'), false);

  const page = createMockAntigravityPage({ light: true });
  let resolveArtDecode = null;
  page.window.Image = class MockImage {
    decode() {
      return new Promise((r) => {
        resolveArtDecode = r;
      });
    }
  };
  const stage1Res = page.evaluate(fastScript);
  assert.equal(stage1Res.fastPainted, true);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-entering'), 'true');
  assert.equal(page.document.documentElement.getAttribute('data-dxl-entered'), 'true');
  assert.equal(page.window.__dxlCleanup, undefined, '骨架脚本不应占用 window.__dxlCleanup');

  const assets = loadThemeAssets(ROOT);
  const fullCss = buildThemeCss({ rootDir: ROOT, assets });
  const fullScript = buildInjectScript(fullCss, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    version: '0.1.0',
  });
  const stage2Res = page.evaluate(fullScript);
  assert.equal(stage2Res.injected, true);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-art-ready'), 'false', '图片解码前应先隐藏立绘防突兀弹出');

  // 2. 卸载后再兑现陈旧 decode() Promise，绝不应重新写回任何 data-dxl-* 属性
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-entering'), null);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-entered'), null);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-art-ready'), null);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-art-fade'), null);
  resolveArtDecode?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(page.document.documentElement.getAttribute('data-dxl-art-ready'), null);
  assert.equal(page.document.documentElement.getAttribute('data-dxl-art-fade'), null);

  // 3. 热缓存落盘含独立 .fast.js 骨架文件且元数据仍 <4KB；骨架损坏应重建
  const dir = mkdtempSync(join(tmpdir(), 'dxl-fast-stage-'));
  const cacheFile = join(dir, 'payload-cache.json');
  const fastCacheFile = getPayloadCacheFastPath(cacheFile);
  const portFile = join(dir, 'DevToolsActivePort');
  const pidFile = join(dir, '.watch.pid');
  const domMap = new Map();
  const server = await startMockCdpServer({
    onEvaluate: (pageState, expression) => {
      if (!domMap.has(pageState.id)) {
        domMap.set(pageState.id, createMockAntigravityPage({ light: true }));
      }
      return domMap.get(pageState.id).evaluate(expression);
    },
  });
  server.addPage({ id: 'two-stage-win', title: 'Antigravity TwoStage' });
  writeFileSync(portFile, `${server.port}\n`, 'utf8');

  try {
    const compiled = prepareRuntimePayload({ rootDir: ROOT, i18n: false, cacheFile });
    assert.equal(existsSync(fastCacheFile), true);
    assert.ok(statSync(cacheFile).size < 4096, '含骨架元数据的 payload-cache.json 仍应小于 4KB');
    assert.ok(compiled.fastScript.length > 0);

    const watcher = await startWatch({
      rootDir: ROOT,
      portFile,
      pidFile,
      payloadCacheFile: cacheFile,
      watchCoreAssets: false,
      i18n: false,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      const pageState = server.getPageState('two-stage-win');
      assert.equal(pageState.evaluations.length, 2, '首次挂载命中含骨架的热缓存时应先发轻骨架再发完整包');
      assert.equal(pageState.evaluations[0], compiled.fastScript);
      assert.equal(pageState.evaluations[1], compiled.script);
      const regDeadline = Date.now() + 1000;
      while (pageState.docScripts.size < 1 && Date.now() < regDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(pageState.docScripts.size, 1, '新文档预注册仍应只注册完整单包');
      assert.equal(Array.from(pageState.docScripts.values())[0], compiled.script);
    } finally {
      await watcher.stop();
    }

    writeFileSync(fastCacheFile, 'corrupted-fast', 'utf8');
    const repaired = prepareRuntimePayload({ rootDir: ROOT, i18n: false, cacheFile });
    assert.equal(repaired.fromCache, false);
    assert.equal(repaired.fastScript, compiled.fastScript);
    assert.equal(readFileSync(fastCacheFile, 'utf8'), compiled.fastScript);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('进程身份只接受预期脚本入口，拒绝同名路径、前缀、代码参数和未标识的相对入口', () => {
  const entry = join(tmpdir(), '主题 副本', 'bin', 'watch.js');
  const match = (command) => isOurElectronNodeCommandLine(command, entry);
  assert.ok(match(`node --max-old-space-size=24 "${entry}" --daemon`));
  assert.ok(!match('node /other/bin/watch.js --daemon'));
  assert.ok(!match(`node "${entry}".backup`));
  assert.ok(!match(`node dev-server.js "${entry}"`));
  assert.ok(!match(`node -e "require('fs')" "${entry}"`));
  assert.ok(!match('node main.mjs --dxl-sidecar'));
  const sidecar = join(tmpdir(), 'sidecars', 'theme', 'main.mjs');
  assert.ok(isOurElectronNodeCommandLine('node main.mjs --dxl-sidecar', sidecar));
  assert.ok(!isOurElectronNodeCommandLine('node --import=/sidecar_sdk/register_loader.js --max-semi-space-size=1 --max-old-space-size=24 main.mjs', sidecar));
});

test('审计回归：Electron Sidecar 命令行识别、PID 归属清理、stop 撤销预注册、WS 跨分片上限与本机回环校验', async () => {
  // 1. P0-1: isOurElectronNodeCommandLine 精准放行真机相对路径/新标识 Sidecar 与守护，严禁误杀其他插件与 GUI 进程
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\Antigravity\\Antigravity.exe" "C:\\Users\\a\\.gemini\\config\\plugins\\antigravity-theme-dongxuelian\\sidecars\\theme\\main.mjs"'),
    true,
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Users\\a\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/Users/a/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js --max-semi-space-size=1 --max-old-space-size=24 main.mjs'),
    true,
    '应兼容 Antigravity 2.x 以 cwd 相对路径启动的旧版真机 Sidecar',
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Users\\a\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/Users/a/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs --dxl-sidecar'),
    true,
    '应识别带 --dxl-sidecar 唯一标识的新版 Sidecar',
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Users\\a\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe" --import=file:///C:/Users/a/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js main.mjs'),
    false,
    '不得误判其他第三方 Antigravity 插件 Sidecar',
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\Antigravity\\Antigravity.exe" "E:\\repo\\bin\\watch.js" --daemon'),
    true,
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\OtherApp\\electron.exe" "D:\\other\\main.mjs"'),
    false,
    '不得仅凭通用脚本文件名 main.mjs 误判无关进程',
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\Antigravity\\Antigravity.exe" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1'),
    false,
    '绝不得将 Antigravity GUI 主进程误判为本主题进程',
  );
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\Antigravity\\Antigravity.exe" --type=renderer --app-path="antigravity-theme-dongxuelian"'),
    false,
    '绝不得将带 --type= 的 Electron 子进程误判为本主题进程',
  );
  assert.equal(isOurElectronNodeCommandLine('"C:\\Program Files\\OtherApp\\electron.exe" index.js'), false);
  assert.equal(
    isOurElectronNodeCommandLine('"C:\\Program Files\\OtherApp\\electron.exe" "C:\\OtherRepo\\bin\\watch.js" --daemon'),
    false,
    '不得把其他项目的通用 bin/watch.js --daemon 误判为本主题进程',
  );

  // 2. P1-6: cleanupExitedPidFile 仅在 PID 文件内容仍归属已退出旧 PID 时才删除，不误删新实例覆写的 PID
  const tmpDir = mkdtempSync(join(tmpdir(), 'dxl-pid-owner-'));
  const pidPath = join(tmpDir, '.watch.pid');
  try {
    writeFileSync(pidPath, `${process.pid}\n`, 'utf8');
    cleanupExitedPidFile(pidPath, 99999999);
    assert.equal(existsSync(pidPath), true, 'PID 文件已被新进程覆写时不得被旧进程清理误删');
    assert.equal(readFileSync(pidPath, 'utf8').trim(), String(process.pid));

    writeFileSync(pidPath, '99999999\n', 'utf8');
    cleanupExitedPidFile(pidPath, 99999999);
    assert.equal(existsSync(pidPath), false, 'PID 文件归属已退出旧进程时应正常清理');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 3. P1-7: assertLocalCdpWsUrl 与 CdpSession 拒绝非本机回环地址、非法/缺失端口与跨端口地址
  assert.equal(assertLocalCdpWsUrl('ws://127.0.0.1:9222/devtools/page/1'), 'ws://127.0.0.1:9222/devtools/page/1');
  assert.equal(assertLocalCdpWsUrl('ws://localhost:9222/devtools/page/1', { expectedPort: 9222 }), 'ws://localhost:9222/devtools/page/1');
  assert.equal(assertLocalCdpWsUrl('ws://[::1]:9222/devtools/page/1'), 'ws://[::1]:9222/devtools/page/1');
  assert.equal(
    assertLocalCdpWsUrl('ws://[::1]:80/devtools/page/1', { expectedPort: 80 }),
    'ws://[::1]/devtools/page/1',
    '显式 :80 默认端口应被合法接受并通过端口一致性校验',
  );
  assert.equal(assertLocalCdpWsUrl('ws://127.0.0.1:80/devtools/page/1', { expectedPort: 80 }), 'ws://127.0.0.1/devtools/page/1');
  assert.throws(() => assertLocalCdpWsUrl('ws://192.168.1.5:9222/devtools/page/1'), /非本机回环/);
  assert.throws(() => assertLocalCdpWsUrl('ws://127.0.0.1/devtools/page/1'), /缺少有效端口/);
  assert.throws(() => assertLocalCdpWsUrl('ws://127.0.0.1:0/devtools/page/1'), /无效的调试端口号/);
  assert.throws(() => assertLocalCdpWsUrl('ws://127.0.0.1:9333/devtools/page/1', { expectedPort: 9222 }), /不一致/);
  assert.throws(() => new CdpSession('ws://evil.example:9222/devtools/page/1'), /非本机回环/);

  // 4. P1-7: MiniWebSocket 分块大帧 O(n) 解码、跨分片总字节上限保护及 httpGetJson 非 200 快速销毁
  const encodeServerFrame = (fin, opcode, payload) => {
    const len = payload.length;
    let hdr;
    if (len < 126) {
      hdr = Buffer.from([(fin ? 0x80 : 0) | opcode, len]);
    } else if (len <= 0xffff) {
      hdr = Buffer.alloc(4);
      hdr[0] = (fin ? 0x80 : 0) | opcode;
      hdr[1] = 126;
      hdr.writeUInt16BE(len, 2);
    } else {
      hdr = Buffer.alloc(10);
      hdr[0] = (fin ? 0x80 : 0) | opcode;
      hdr[1] = 127;
      hdr.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([hdr, payload]);
  };

  const wsSockets = new Set();
  const netServer = createServer((req, res) => {
    if (req.url === '/status-500') {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.write('server error body');
      // 故意不调用 res.end()，验证 httpGetJson 立即 req.destroy() 而不挂起
      return;
    }
    res.writeHead(404);
    res.end();
  });
  netServer.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    if (req.url === '/chunked-frame') {
      const text = '冬雪莲'.repeat(4000);
      const fullFrame = encodeServerFrame(true, 0x1, Buffer.from(text, 'utf8'));
      // 拆成小 TCP 分块依次发送，验证帧头预读与一次拼装
      let pos = 0;
      const sendNext = () => {
        if (socket.destroyed || pos >= fullFrame.length) return;
        const next = Math.min(pos + 512, fullFrame.length);
        socket.write(fullFrame.subarray(pos, next));
        pos = next;
        if (pos < fullFrame.length) setImmediate(sendNext);
      };
      sendNext();
    } else if (req.url === '/fragment-overflow') {
      // 连续发送 5 个 4 MiB 分片（合计 20 MiB > 16 MiB 限制），客户端应立即拒绝并断开
      const fourMb = Buffer.alloc(4 * 1024 * 1024, 0x61);
      socket.write(encodeServerFrame(false, 0x1, fourMb));
      for (let i = 0; i < 4; i++) {
        if (socket.destroyed) break;
        socket.write(encodeServerFrame(i === 3, 0x0, fourMb));
      }
    }
  });
  await new Promise((r) => netServer.listen(0, '127.0.0.1', r));
  const netPort = netServer.address().port;

  try {
    // 非 200 立即拒绝（不应等到 2000ms 超时）
    const t0 = Date.now();
    await assert.rejects(() => httpGetJson(`http://127.0.0.1:${netPort}/status-500`, { timeoutMs: 2000 }), /500/);
    assert.ok(Date.now() - t0 < 800, 'httpGetJson 遇到非 200 应立即销毁 socket 而不等待响应体结束');

    // 小分块 TCP 流完整重组
    const receivedText = await new Promise((resolve, reject) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${netPort}/chunked-frame`);
      ws.addEventListener('message', (ev) => {
        ws.close();
        resolve(ev.data);
      });
      ws.addEventListener('error', (ev) => reject(new Error(ev.message)));
    });
    assert.equal(receivedText, '冬雪莲'.repeat(4000));

    // 跨分片总字节超过 16 MiB 上限拒绝
    const overflowErr = await new Promise((resolve, reject) => {
      const ws = new MiniWebSocket(`ws://127.0.0.1:${netPort}/fragment-overflow`);
      let errMsg = null;
      ws.addEventListener('error', (ev) => {
        errMsg = ev.message;
      });
      ws.addEventListener('close', () => {
        if (errMsg) resolve(errMsg);
        else reject(new Error('跨分片超过 16 MiB 未触发 error'));
      });
    });
    assert.match(overflowErr, /累计长度超出安全上限/);
  } finally {
    for (const sock of wsSockets) sock.destroy();
    await new Promise((r) => netServer.close(r));
  }

  // 5. P1-6: startWatch.stop() 关闭页面会话前应撤销 Page.removeScriptToEvaluateOnNewDocument
  const domMap = new Map();
  const cdpServer = await startMockCdpServer({
    onEvaluate: (pageState, expr) => {
      if (!domMap.has(pageState.id)) domMap.set(pageState.id, createMockAntigravityPage({ light: true }));
      return domMap.get(pageState.id).evaluate(expr);
    },
  });
  const stopDir = mkdtempSync(join(tmpdir(), 'dxl-stop-unreg-'));
  const stopPortFile = join(stopDir, 'DevToolsActivePort');
  const stopPidFile = join(stopDir, '.watch.pid');
  writeFileSync(stopPortFile, `${cdpServer.port}\n`, 'utf8');
  try {
    cdpServer.addPage({ id: 'unreg-win', title: 'Antigravity Unreg' });
    const watcher = await startWatch({
      rootDir: ROOT,
      portFile: stopPortFile,
      pidFile: stopPidFile,
      i18n: false,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    const st = cdpServer.getPageState('unreg-win');
    const regWait = Date.now() + 1000;
    while (st.docScripts.size < 1 && Date.now() < regWait) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(st.docScripts.size, 1, '运行期应存在新文档预注册脚本');
    await watcher.stop();
    assert.equal(st.docScripts.size, 0, 'startWatch.stop() 应撤销所有页面上的新文档预注册脚本');
  } finally {
    await cdpServer.close();
    rmSync(stopDir, { recursive: true, force: true });
  }
});

test('--i18n-only 仅启用离线汉化、绝不污染原生主题 DOM，且在官方中文生效时自动让出还原', async () => {
  const parsed = parseCliArgs(['--i18n-only']);
  assert.equal(parsed.i18nOnly, true);
  assert.equal(parsed.i18n, true);
  assert.equal(parsed.avatar, false);
  assert.equal(parsed.shift, false);
  assert.equal(parsed.snow, false);
  assert.throws(() => parseCliArgs(['--i18n-only', '--no-i18n']), /不能与 --no-i18n 同时使用/);
  assert.throws(() => buildInjectScript('', { enableTheme: false, i18n: false }), /必须启用 i18n/);

  const fpTheme = computePayloadFingerprint({ resolvedRoot: String(ROOT), avatar: false, shift: false, i18n: true, i18nOnly: false, snow: false });
  const fpOnly = computePayloadFingerprint({ resolvedRoot: String(ROOT), avatar: false, shift: false, i18n: true, i18nOnly: true, snow: false });
  assert.notEqual(fpTheme, fpOnly);

  const builtPayload = prepareRuntimePayload({ rootDir: ROOT, i18nOnly: true });
  assert.equal(builtPayload.css, '');
  assert.equal(builtPayload.fastCss, '');
  assert.equal(builtPayload.fastScript, '');
  assert.ok(builtPayload.script.length > 0);

  // 1. 英文页面下仅汉化 UI 文本，不注入任何样式标签、主题属性、舞台、头像或雪花
  const page = createMockAntigravityPage({ light: true });
  page.elements.docEl.setAttribute('lang', 'en');
  const navBtn = page.document.createElement('button');
  const navText = page.document.createTextNode('New Conversation');
  navBtn.appendChild(navText);
  page.elements.sidebar.appendChild(navBtn);

  const script = buildInjectScript('', {
    i18nOnly: true,
    i18nDict: { 'New Conversation': '新建对话' },
    version: '0.1.0-test',
  });
  const res = page.evaluate(script);
  assert.equal(res.injected, true);
  assert.equal(res.mode, 'i18n-only');
  assert.equal(res.hasI18n, true);
  assert.equal(res.i18nYielded, false);
  assert.equal(page.window.__dxlMode, 'i18n-only');
  assert.equal(navText.nodeValue, '新建对话');
  assert.equal(page.document.getElementById('dxl-antigravity-theme'), null);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-theme'), null);
  assert.equal(page.document.querySelector('[data-dxl-stage]'), null);
  assert.equal(page.document.querySelector('[data-dxl-avatar]'), null);
  assert.equal(page.document.querySelector('canvas[data-dxl-snow]'), null);

  // 2. 当官方语言切换到 zh-CN 时，rootObserver 同步立即停译并释放所有权标记，绝不把官方同值中文还原回英文
  navBtn.setAttribute('title', 'New Conversation');
  const titleTrigger = page.observers.find((obs) => !obs.options?.attributeFilter?.includes('lang'));
  if (titleTrigger) titleTrigger.cb([{ type: 'attributes', target: navBtn, attributeName: 'title' }]);
  page.elements.docEl.setAttribute('lang', 'zh-CN');
  // 故意使用延迟的异步 RAF，验证官方中文接管在 MutationObserver 回调中同步停译而非等下一帧
  const queuedRafs = [];
  page.window.requestAnimationFrame = (cb) => {
    queuedRafs.push(cb);
    return queuedRafs.length;
  };
  const rootObs = page.observers.find((obs) => obs.options?.attributeFilter?.includes('lang'));
  assert.ok(rootObs, 'i18n-only 模式应监听 documentElement 的 lang 属性变化');
  rootObs.cb([{ type: 'attributes', target: page.elements.docEl, attributeName: 'lang' }]);
  // 保持官方同值译文不被还原回英文，且所有权追踪标记已清空
  assert.equal(navText.nodeValue, '新建对话');
  assert.equal(navBtn.getAttribute('data-dxl-orig-title'), null);
  // 官方中文接管后新增英文节点也不再被离线控制器翻译
  const lateSpan = page.document.createElement('span');
  const lateText = page.document.createTextNode('New Conversation');
  lateSpan.appendChild(lateText);
  page.elements.sidebar.appendChild(lateSpan);
  for (const obs of page.observers) {
    if (obs !== rootObs && obs.connected) obs.cb([{ type: 'childList', target: page.elements.sidebar, addedNodes: [lateSpan] }]);
  }
  assert.equal(lateText.nodeValue, 'New Conversation');

  // 3. 若语言再次切回英文，离线汉化自动恢复生效
  page.elements.docEl.setAttribute('lang', 'en');
  rootObs.cb([{ type: 'attributes', target: page.elements.docEl, attributeName: 'lang' }]);
  while (queuedRafs.length) queuedRafs.shift()();
  assert.equal(lateText.nodeValue, '新建对话');

  // 4. 卸载表达式彻底清理 __dxlMode / __dxlCleanup 并还原仍归属离线汉化的文本
  const removed = page.evaluate(REMOVE_EXPRESSION);
  assert.equal(removed.removed, true);
  assert.equal(removed.mode, 'i18n-only');
  assert.equal(lateText.nodeValue, 'New Conversation');
  assert.equal(page.window.__dxlMode, undefined);
  assert.equal(page.window.__dxlCleanup, undefined);

  // 4b. P1-01 隔离回归：页面已有主题样式/属性/舞台/头像/雪花时，纯汉化注入、热重载和卸载绝不删除或改动这些 DOM
  const isoPage = createMockAntigravityPage({ light: true });
  isoPage.elements.docEl.setAttribute('lang', 'en');
  isoPage.elements.docEl.setAttribute('data-dxl-theme', 'existing');
  const preStyle = isoPage.document.createElement('style');
  preStyle.id = 'dxl-antigravity-theme';
  preStyle.textContent = 'body { color: inherit; }';
  isoPage.elements.head.appendChild(preStyle);
  isoPage.elements.stage.setAttribute('data-dxl-stage', 'conversation');
  const preAvatar = isoPage.document.createElement('span');
  preAvatar.setAttribute('data-dxl-avatar', 'true');
  isoPage.elements.sidebarHeader.appendChild(preAvatar);
  const preSnow = isoPage.document.createElement('canvas');
  preSnow.setAttribute('data-dxl-snow', 'stage');
  isoPage.elements.stage.appendChild(preSnow);

  isoPage.evaluate(script);
  isoPage.evaluate(script); // 重复热重载
  isoPage.evaluate(REMOVE_EXPRESSION);
  assert.equal(isoPage.document.getElementById('dxl-antigravity-theme'), preStyle);
  assert.equal(isoPage.elements.docEl.getAttribute('data-dxl-theme'), 'existing');
  assert.equal(isoPage.elements.stage.getAttribute('data-dxl-stage'), 'conversation');
  assert.equal(isoPage.document.querySelector('[data-dxl-avatar]'), preAvatar);
  assert.equal(isoPage.document.querySelector('canvas[data-dxl-snow]'), preSnow);

  // 4c. P1-02 回归：不支持 --i18n-only 的命令入口与 API 明确拒绝
  await assert.rejects(() => patchAppAsar({ rootDir: ROOT, i18nOnly: true }), /暂不支持 patch-app/);
  await assert.rejects(() => installPlugin({ rootDir: ROOT, i18nOnly: true }), /暂不支持 install-plugin/);
  const origExitCode = process.exitCode;
  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(String(msg));
  try {
    process.exitCode = 0;
    let called = false;
    await runCli('patch-app', async () => { called = true; }, ['--i18n-only']);
    assert.equal(called, false);
    assert.equal(process.exitCode, 1);
    assert.ok(errors.some((m) => m.includes('--i18n-only')));
  } finally {
    console.error = origError;
    process.exitCode = origExitCode;
  }

  // 5. 若注入瞬间页面已是官方 zh-CN，则立即让出不翻译
  const zhPage = createMockAntigravityPage({ light: true });
  zhPage.elements.docEl.setAttribute('lang', 'zh-CN');
  const zhBtn = zhPage.document.createElement('button');
  const zhText = zhPage.document.createTextNode('New Conversation');
  zhBtn.appendChild(zhText);
  zhPage.elements.sidebar.appendChild(zhBtn);
  const zhRes = zhPage.evaluate(script);
  assert.equal(zhRes.injected, true);
  assert.equal(zhRes.mode, 'i18n-only');
  assert.equal(zhRes.i18nYielded, true);
  assert.equal(zhText.nodeValue, 'New Conversation');
  assert.equal(zhPage.document.getElementById('dxl-antigravity-theme'), null);

  // 6. startWatch({ i18nOnly: true }) 正常挂载并经 I18N_ONLY_PRESENT_EXPRESSION 保持稳定
  const domMap = new Map();
  const cdpServer = await startMockCdpServer({
    onEvaluate: (pageState, expr) => {
      if (!domMap.has(pageState.id)) {
        const p = createMockAntigravityPage({ light: true });
        p.elements.docEl.setAttribute('lang', 'en');
        domMap.set(pageState.id, p);
      }
      return domMap.get(pageState.id).evaluate(expr);
    },
  });
  const watchDir = mkdtempSync(join(tmpdir(), 'dxl-i18n-only-watch-'));
  const portFile = join(watchDir, 'DevToolsActivePort');
  const pidFile = join(watchDir, '.watch.pid');
  writeFileSync(portFile, `${cdpServer.port}\n`, 'utf8');
  try {
    cdpServer.addPage({ id: 'i18n-only-win', title: 'Antigravity Native' });
    const watcher = await startWatch({
      rootDir: ROOT,
      portFile,
      pidFile,
      i18nOnly: true,
      watchCoreAssets: false,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(watcher.getAttachedCount(), 1);
    const mockPage = domMap.get('i18n-only-win');
    assert.equal(mockPage.window.__dxlMode, 'i18n-only');
    assert.equal(mockPage.document.getElementById('dxl-antigravity-theme'), null);
    await watcher.stop();
  } finally {
    await cdpServer.close();
    rmSync(watchDir, { recursive: true, force: true });
  }
});
