import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildThemeCss, loadThemeAssets } from '../src/assets.js';
import { REMOVE_EXPRESSION, buildInjectScript } from '../src/cdp.js';
import { createI18nController, loadI18nDictionary, normalizeOverrideDict, restoreI18nDom } from '../src/i18n.js';
import { injectOnce, parseCliArgs, prepareRuntimePayload, startWatch } from '../src/runner.js';
import { startMockCdpServer } from './helpers/mock-cdp.mjs';
import { createMockAntigravityPage } from './helpers/mock-dom.mjs';

const ROOT = new URL('../', import.meta.url);

function appendText(doc, parent, text) {
  const tn = doc.createTextNode(text);
  parent.appendChild(tn);
  return tn;
}

function createSlicedPage(size = 320) {
  const page = createMockAntigravityPage();
  const { document, window } = page;
  const frames = new Map();
  const timers = new Map();
  let id = 0;
  let now = 0;
  window.performance = { now: () => (now += 7) };
  window.requestAnimationFrame = (cb) => {
    frames.set(++id, cb);
    return id;
  };
  window.cancelAnimationFrame = (key) => frames.delete(key);
  window.setTimeout = (cb, delay) => {
    assert.equal(delay, 80);
    timers.set(++id, cb);
    return id;
  };
  window.clearTimeout = (key) => timers.delete(key);
  page.evaluate('Object.assign(globalThis, window)');
  const controller = page.evaluate(`(${createI18nController})({Settings:"设置"}, "1", ${restoreI18nDom})`);
  const labels = Array.from({ length: size }, () => appendText(document, document.body, 'Settings'));
  const nav = document.createElement('nav');
  nav.setAttribute('role', 'navigation');
  nav.setAttribute('title', 'Settings');
  document.body.appendChild(nav);
  const label = appendText(document, nav, 'Settings');
  return { page, controller, frames, timers, labels, nav, label };
}

test('首次分片优先遍历导航一次，并在后续帧与后台定时器中完成大 DOM', () => {
  const { page, controller, frames, timers, labels, nav, label } = createSlicedPage();
  controller.ensureStarted();
  assert.equal(label.nodeValue, '设置');
  assert.equal(nav.getAttribute('title'), '设置');
  assert.equal(labels.at(-1).nodeValue, 'Settings');
  assert.ok(labels.some((node) => node.nodeValue === '设置'));
  assert.ok(page.observers[0].connected);
  let reads = 0;
  Object.defineProperty(label, 'nodeValue', { get() { reads++; return '设置'; } });
  let slices = 0;
  while (frames.size || timers.size) {
    assert.equal(frames.size, 1);
    assert.equal(timers.size, 1);
    const queue = slices++ % 2 ? timers : frames;
    const [id, resume] = queue.entries().next().value;
    queue.delete(id);
    resume();
    assert.ok(slices < labels.length);
  }
  assert.ok(slices >= 2);
  assert.ok(labels.every((node) => node.nodeValue === '设置'));
  assert.equal(reads, 0);
});

test('首次分片期间 stop 取消回调，还原文本与属性，迟到的回调无效', () => {
  const { controller, frames, timers, labels, nav, label } = createSlicedPage();
  controller.ensureStarted();
  const stale = [...frames.values(), ...timers.values()];
  assert.equal(stale.length, 2);
  assert.equal(label.nodeValue, '设置');
  controller.stop({ restore: true });
  for (const resume of stale) resume();
  assert.equal(frames.size + timers.size, 0);
  assert.ok(labels.every((node) => node.nodeValue === 'Settings'));
  assert.equal(label.nodeValue, 'Settings');
  assert.equal(nav.getAttribute('title'), 'Settings');
  assert.equal(nav.hasAttribute('data-dxl-orig-title'), false);
});

test('首次分片前已挂载观察器，小 DOM 当次完成，换 body 后旧游标失效', () => {
  const { page, controller, frames, timers, labels } = createSlicedPage();
  const { document } = page;
  const originalQuery = document.body.querySelectorAll.bind(document.body);
  document.body.querySelectorAll = (selector) => {
    assert.ok(page.observers[0]?.connected);
    return originalQuery(selector);
  };
  controller.ensureStarted();
  const stale = [...frames.values(), ...timers.values()];
  const before = labels.map((node) => node.nodeValue);
  document.body.remove();
  document.body = document.createElement('body');
  document.documentElement.appendChild(document.body);
  const label = appendText(document, document.body, 'Settings');
  controller.ensureStarted();
  assert.equal(label.nodeValue, '设置');
  assert.equal(page.observers[0].connected, false);
  assert.ok(page.observers[1].connected);
  assert.equal(frames.size + timers.size, 0);
  for (const resume of stale) resume();
  assert.deepEqual(labels.map((node) => node.nodeValue), before);
});

test('首次分片对纯元素列表计时，等待期间新增的导航文本由增量扫描翻译', () => {
  const { page, controller, frames, timers, nav } = createSlicedPage(0);
  const { document } = page;
  const buttons = Array.from({ length: 200 }, () => {
    const button = document.createElement('button');
    button.setAttribute('title', 'Settings');
    document.body.appendChild(button);
    return button;
  });
  controller.ensureStarted();
  assert.equal(buttons[0].getAttribute('title'), '设置');
  assert.equal(buttons.at(-1).getAttribute('title'), 'Settings');
  const added = appendText(document, nav, 'Settings');
  page.observers[0].cb([{ type: 'childList', target: nav, addedNodes: [added] }]);
  assert.equal(frames.size, 2);
  for (const callback of [...frames.values()]) callback();
  assert.equal(added.nodeValue, '设置');
  controller.scanAndTranslate(document.body);
  assert.ok(buttons.every((button) => button.getAttribute('title') === '设置'));
  controller.stop({ restore: false });
  assert.equal(frames.size + timers.size, 0);
});

test('normalizeOverrideDict 与 loadI18nDictionary 正确加载基础词典、跳过注释键并按顺序合并覆盖', () => {
  const loaded = loadI18nDictionary({ rootDir: ROOT });
  assert.ok(loaded.baseCount >= 1600, `基础词条数应不少于 1600（实际 ${loaded.baseCount}）`);
  assert.equal(loaded.dict['New Conversation'], '新建对话');
  assert.equal(loaded.dict.Settings, '系统设置');

  assert.deepEqual(
    normalizeOverrideDict({
      _comment: '注释应忽略',
      exact: {
        _nested: '内部注释也忽略',
        Settings: '偏好设置',
        Custom: '自定义词条',
        invalidNum: 123,
      },
    }),
    Object.assign(Object.create(null), {
      Settings: '偏好设置',
      Custom: '自定义词条',
    }),
  );

  const dir = mkdtempSync(join(tmpdir(), 'dxl-i18n-dict-'));
  try {
    mkdirSync(join(dir, 'assets', 'i18n'), { recursive: true });
    mkdirSync(join(dir, 'user'), { recursive: true });
    writeFileSync(
      join(dir, 'assets', 'i18n', 'zh-CN.json'),
      JSON.stringify({ Settings: '系统设置', Automations: '自动化任务' }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'user', 'i18n.override.json'),
      JSON.stringify({ _comment: 'default user override', Settings: '用户设置' }),
      'utf8',
    );
    const cliOverridePath = join(dir, 'extra-override.json');
    writeFileSync(
      cliOverridePath,
      JSON.stringify({ exact: { Settings: 'CLI覆盖设置', Extra: '额外词条' } }),
      'utf8',
    );

    const merged = loadI18nDictionary({ rootDir: dir, overridePath: cliOverridePath });
    assert.equal(merged.baseCount, 2);
    assert.equal(merged.dict.Automations, '自动化任务');
    assert.equal(merged.dict.Settings, 'CLI覆盖设置');
    assert.equal(merged.dict.Extra, '额外词条');

    assert.throws(
      () => loadI18nDictionary({ rootDir: dir, overridePath: join(dir, 'missing.json') }),
      /未找到指定汉化覆盖词典/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs 与 formatUsage 正确解析 --no-i18n 与 --i18n-override 参数', () => {
  assert.deepEqual(parseCliArgs(['--no-i18n', '--i18n-override', 'custom.json']), {
    port: undefined,
    avatar: true,
    shift: true,
    snow: true,
    i18n: false,
    i18nOnly: false,
    i18nOverride: 'custom.json',
    daemon: false,
    ifNotRunning: false,
    help: false,
  });
  assert.deepEqual(parseCliArgs(['--i18n', '--i18n-override=./user/my.json']), {
    port: undefined,
    avatar: true,
    shift: true,
    snow: true,
    i18n: true,
    i18nOnly: false,
    i18nOverride: './user/my.json',
    daemon: false,
    ifNotRunning: false,
    help: false,
  });
  assert.throws(() => parseCliArgs(['--i18n-override']), /需要传入覆盖词典文件路径/);
  assert.throws(() => parseCliArgs(['--i18n-override=']), /需要传入有效的覆盖词典文件路径/);

  const withI18n = prepareRuntimePayload({ rootDir: ROOT, i18n: true });
  const withoutI18n = prepareRuntimePayload({ rootDir: ROOT, i18n: false });
  assert.ok(withI18n.script.length - withoutI18n.script.length > 50000);
});

test('运行时汉化支持精确词条、动态规则、保护排除区、深色保持及可逆还原', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const { dict } = loadI18nDictionary({ rootDir: ROOT });

  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { sidebar, stage, body, docEl } = elements;

  // 1. 应被汉化的按钮、状态与动态文案
  const btnNew = document.createElement('button');
  const txtNew = appendText(document, btnNew, 'New Conversation');
  sidebar.appendChild(btnNew);

  const btnWithDot = document.createElement('span');
  const txtWithDot = appendText(document, btnWithDot, 'Settings.');
  sidebar.appendChild(btnWithDot);

  const btnLowerCi = document.createElement('span');
  const txtLowerCi = appendText(document, btnLowerCi, 'settings');
  sidebar.appendChild(btnLowerCi);

  const btnCapCi = document.createElement('span');
  const txtCapCi = appendText(document, btnCapCi, 'SETTINGS');
  sidebar.appendChild(btnCapCi);

  const curlySpan = document.createElement('span');
  const txtCurly = appendText(document, curlySpan, 'What\u2019s next');
  stage.appendChild(curlySpan);

  const workedSpan = document.createElement('span');
  const txtWorked = appendText(document, workedSpan, 'Worked for 12s');
  stage.appendChild(workedSpan);

  const agoSpan = document.createElement('span');
  const txtAgo = appendText(document, agoSpan, '3m ago');
  stage.appendChild(agoSpan);

  const filesSpan = document.createElement('span');
  const txtFiles = appendText(document, filesSpan, '5 files changed');
  stage.appendChild(filesSpan);

  const summarySpan = document.createElement('span');
  const txtSummary = appendText(document, summarySpan, 'Explored 3 files, ran 2 commands');
  stage.appendChild(summarySpan);

  // 2. 属性汉化与 aria-label="Cancel" 安全豁免
  const searchInput = document.createElement('input');
  searchInput.setAttribute('placeholder', 'Ask anything');
  searchInput.setAttribute('aria-label', 'Sidebar');
  searchInput.setAttribute('title', 'Settings');
  stage.appendChild(searchInput);

  const modelBtn = document.createElement('button');
  modelBtn.setAttribute('aria-label', 'Model, current: Gemini 4 (High)');
  stage.appendChild(modelBtn);

  const branchBtn = document.createElement('button');
  branchBtn.setAttribute('aria-label', 'Branch, current: Select branch');
  stage.appendChild(branchBtn);

  const loadOlderBtn = document.createElement('button');
  loadOlderBtn.setAttribute('aria-label', 'Load 5 older turns');
  stage.appendChild(loadOlderBtn);

  const cancelBtn = document.createElement('button');
  cancelBtn.setAttribute('aria-label', 'Cancel');
  const txtCancel = appendText(document, cancelBtn, 'Cancel');
  stage.appendChild(cancelBtn);

  // 3. 应严格跳过的排除区域
  const codeEl = document.createElement('code');
  const txtCode = appendText(document, codeEl, 'Settings');
  stage.appendChild(codeEl);

  const preEl = document.createElement('pre');
  const txtPre = appendText(document, preEl, 'New Conversation');
  stage.appendChild(preEl);

  const userMsgEl = document.createElement('div');
  userMsgEl.setAttribute('data-testid', 'user-message-content');
  const txtUserMsg = appendText(document, userMsgEl, 'Worked for 12s');
  stage.appendChild(userMsgEl);

  const mdRootEl = document.createElement('div');
  mdRootEl.setAttribute('data-markdown-root', '');
  mdRootEl.setAttribute('class', 'md-divider-spacing');
  const txtMdRoot = appendText(document, mdRootEl, 'New Conversation');
  stage.appendChild(mdRootEl);

  const monacoEl = document.createElement('div');
  monacoEl.setAttribute('class', 'monaco-editor');
  const txtMonaco = appendText(document, monacoEl, 'Settings');
  stage.appendChild(monacoEl);

  const convRow = document.createElement('div');
  convRow.setAttribute('data-testid', 'conversation-row-sidebar');
  const convLink = document.createElement('a');
  convLink.setAttribute('href', '/c/abc');
  convLink.setAttribute('aria-label', 'Settings');
  const txtConvTitle = appendText(document, convLink, 'Settings');
  convRow.appendChild(convLink);
  sidebar.appendChild(convRow);

  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: true,
    i18nDict: Object.assign({}, dict, { "What's next": '接下来做什么' }),
    version: '0.1.0',
  });

  const res = page.evaluate(script);
  assert.equal(res.injected, true);
  assert.equal(res.hasI18n, true);

  assert.equal(txtNew.nodeValue, '新建对话');
  assert.equal(txtWithDot.nodeValue, '系统设置。');
  assert.equal(txtLowerCi.nodeValue, 'settings', '小写字母开头的普通文本不应大小写模糊匹配');
  assert.equal(txtCapCi.nodeValue, '系统设置');
  assert.equal(txtCurly.nodeValue, '接下来做什么');
  assert.equal(txtWorked.nodeValue, '已工作 12s');
  assert.equal(txtAgo.nodeValue, '3 分钟前');
  assert.equal(txtFiles.nodeValue, '5 个文件变更');
  assert.equal(txtSummary.nodeValue, '已探索 3 个文件、已运行 2 条命令');

  assert.equal(searchInput.getAttribute('placeholder'), '向 Agent 提问');
  assert.equal(searchInput.getAttribute('data-dxl-orig-placeholder'), 'Ask anything');
  assert.equal(searchInput.getAttribute('aria-label'), '侧边栏');
  assert.equal(searchInput.getAttribute('title'), '系统设置');
  assert.equal(modelBtn.getAttribute('aria-label'), '模型，当前：Gemini 4 (高)');
  assert.equal(branchBtn.getAttribute('aria-label'), '分支，当前：选择分支');
  assert.equal(loadOlderBtn.getAttribute('aria-label'), '加载更早的 5 轮对话');

  // 权限编辑器硬编码 aria-label="Cancel" 豁免；按钮内部文本可正常汉化
  assert.equal(cancelBtn.getAttribute('aria-label'), 'Cancel');
  assert.equal(cancelBtn.hasAttribute('data-dxl-orig-aria-label'), false);
  assert.equal(txtCancel.nodeValue, '取消');

  // 排除区域纹丝不动
  assert.equal(txtCode.nodeValue, 'Settings');
  assert.equal(txtPre.nodeValue, 'New Conversation');
  assert.equal(txtUserMsg.nodeValue, 'Worked for 12s');
  assert.equal(txtMdRoot.nodeValue, 'New Conversation');
  assert.equal(txtMonaco.nodeValue, 'Settings');
  assert.equal(txtConvTitle.nodeValue, 'Settings');
  assert.equal(convLink.getAttribute('aria-label'), 'Settings');

  // 切换至深色模式：CSS 舞台撤回，但简体中文界面继续保持生效
  body.classList.remove('theme-light');
  body.classList.add('theme-dark');
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(stage.getAttribute('data-dxl-stage'), null);
  assert.equal(txtNew.nodeValue, '新建对话', '深色模式下仍应保持简体中文汉化');
  assert.equal(searchInput.getAttribute('placeholder'), '向 Agent 提问');

  // 使用 --no-i18n 重新注入应完整还原原文与属性
  const noI18nScript = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    version: '0.1.0',
  });
  const noI18nRes = page.evaluate(noI18nScript);
  assert.equal(noI18nRes.hasI18n, false);
  assert.equal(txtNew.nodeValue, 'New Conversation');
  assert.equal(txtWorked.nodeValue, 'Worked for 12s');
  assert.equal(searchInput.getAttribute('placeholder'), 'Ask anything');
  assert.equal(modelBtn.getAttribute('aria-label'), 'Model, current: Gemini 4 (High)');
  assert.equal(
    document.querySelectorAll('[data-dxl-orig-title], [data-dxl-orig-placeholder], [data-dxl-orig-aria-label]').length,
    0,
  );

  // 切回浅色并重新开启汉化后执行 REMOVE_EXPRESSION，同样应无损还原
  body.classList.remove('theme-dark');
  body.classList.add('theme-light');
  page.evaluate(script);
  assert.equal(txtNew.nodeValue, '新建对话');
  assert.equal(modelBtn.getAttribute('aria-label'), '模型，当前：Gemini 4 (高)');

  const removeRes = page.evaluate(REMOVE_EXPRESSION);
  assert.equal(removeRes.removed, true);
  assert.ok(removeRes.removedI18nAttrs >= 4);
  assert.equal(docEl.getAttribute('data-dxl-theme'), null);
  assert.equal(txtNew.nodeValue, 'New Conversation');
  assert.equal(txtAgo.nodeValue, '3m ago');
  assert.equal(txtSummary.nodeValue, 'Explored 3 files, ran 2 commands');
  assert.equal(searchInput.getAttribute('placeholder'), 'Ask anything');
  assert.equal(searchInput.getAttribute('title'), 'Settings');
  assert.equal(modelBtn.getAttribute('aria-label'), 'Model, current: Gemini 4 (High)');
  assert.equal(
    document.querySelectorAll('[data-dxl-orig-title], [data-dxl-orig-placeholder], [data-dxl-orig-aria-label]').length,
    0,
  );
  assert.equal(page.observers.every((o) => !o.connected), true);
});

test('Mock CDP 端到端验证 --i18n-override 注入与热重载字典更新', async () => {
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

  const dir = mkdtempSync(join(tmpdir(), 'dxl-i18n-e2e-'));
  const portFile = join(dir, 'DevToolsActivePort');
  const pidFile = join(dir, '.watch.pid');
  const overridePath = join(dir, 'override.json');
  writeFileSync(portFile, `${server.port}\n`, 'utf8');
  writeFileSync(overridePath, JSON.stringify({ 'New Conversation': '开始新对话' }), 'utf8');

  try {
    server.addPage({ id: 'win-1', title: 'Antigravity', url: 'https://127.0.0.1:50000/c/1' });
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };

    const injectRes = await injectOnce({ portFile, i18n: true, i18nOverride: overridePath, logger: silentLogger });
    assert.equal(injectRes.injectedCount, 1);
    const page1 = domMap.get('win-1');
    assert.equal(page1.customLabel.textContent, '开始新对话');

    const watcher = await startWatch({
      portFile,
      pidFile,
      i18n: true,
      i18nOverride: overridePath,
      pollIntervalMs: 5000,
      logger: silentLogger,
    });
    try {
      writeFileSync(overridePath, JSON.stringify({ 'New Conversation': '热重载新对话' }), 'utf8');
      const reloaded = await watcher.reinjectNow();
      assert.equal(reloaded, 1);
      assert.equal(page1.customLabel.textContent, '热重载新对话');
    } finally {
      await watcher.stop();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('带前后空白的正则动态文案保留空白并正确汉化与还原，且免疫原型链键污染', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const { dict } = loadI18nDictionary({ rootDir: ROOT });
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const paddedCases = [
    ['  Worked for 12s  ', '  已工作 12s  '],
    ['\n  5 files changed\n', '\n  5 个文件变更\n'],
    ['  +2 attachments  ', '  +2 个附件  '],
    ['  Still thinking, 4 seconds  ', '  仍在思考（4 秒）  '],
    ['  Thought for 3s  ', '  已思考 3s  '],
    ['  See all (8)  ', '  查看全部 (8)  '],
    ['  Weekly limit, resets in 2d 3h  ', '  每周限额，2 天 3 小时后重置  '],
    ['  Deleted 2 recordings (1.5 MB)  ', '  已删除 2 条录音 (1.5 MB)  '],
    ['  Enter Sends immediately  ', '  Enter 立即发送  '],
  ];

  const textNodes = paddedCases.map(([rawText]) => {
    const span = document.createElement('span');
    const tn = appendText(document, span, rawText);
    stage.appendChild(span);
    return tn;
  });

  const protoSpan = document.createElement('span');
  const protoText = appendText(document, protoSpan, 'constructor');
  stage.appendChild(protoSpan);

  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });

  page.evaluate(script);

  paddedCases.forEach(([_, expected], idx) => {
    assert.equal(textNodes[idx].nodeValue, expected);
  });
  assert.equal(protoText.nodeValue, 'constructor', '原型链属性名不应命中词典查找');

  page.evaluate(REMOVE_EXPRESSION);
  paddedCases.forEach(([rawText], idx) => {
    assert.equal(textNodes[idx].nodeValue, rawText);
  });

  // 单独传入带属性的元素根节点给 restoreI18nDom 时，根节点自身属性也应恢复
  const directEl = document.createElement('button');
  directEl.setAttribute('title', '系统设置');
  directEl.setAttribute('data-dxl-orig-title', 'Settings');
  directEl.setAttribute('data-dxl-orig-title-last', '系统设置');
  const origDoc = globalThis.document;
  globalThis.document = document;
  try {
    const restored = restoreI18nDom(directEl);
    assert.equal(restored.restoredAttrs, 1);
    assert.equal(directEl.getAttribute('title'), 'Settings');
    assert.equal(directEl.hasAttribute('data-dxl-orig-title'), false);
  } finally {
    globalThis.document = origDoc;
  }
});

test('新版 Antigravity 词典、动态模板、属性专用动作与文件树/分支/转写排除保护均准确生效且可还原', () => {
  const css = buildThemeCss({ rootDir: ROOT });
  const { baseCount, dict } = loadI18nDictionary({ rootDir: ROOT });
  assert.ok(baseCount >= 3000, `基础词典应至少包含 3000 词条（实际 ${baseCount}）`);

  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const samples = [
    ['Enable', '启用'],
    ['GitHub Policies', 'GitHub 访问策略'],
    ['Match Condition (CEL)', '匹配条件 (CEL)'],
    ['Commit staged changes', '提交已暂存更改'],
    ['Generation Steps (', '生成步骤 ('],
    ['  tokens (', '  Token ('],
    ['Unfold lines 12-48', '展开第 12–48 行'],
    ['Started "playwright".', '已启动“playwright”。'],
    ['Failed to save project settings: permission denied', '保存项目设置失败：permission denied'],
    ['Playback speed 1.5x', '播放速度 1.5x'],
    ['Zoom 125%, reset to fit', '缩放 125%，点击恢复适应窗口'],
    ['Build with Gemini Plugins', '使用 Gemini 插件构建'],
    ['This window\'s agents, files, and terminals are on devbox.', '此窗口中的 Agent、文件与终端均运行于 devbox。'],
  ];

  const nodes = samples.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    stage.appendChild(sp);
    return tn;
  });

  // 通用属性动作规则与正文区别验证：按钮属性应翻译，正文句子不误翻
  const openBtn = document.createElement('button');
  openBtn.setAttribute('aria-label', 'Open README.md');
  openBtn.setAttribute('title', 'Delete legacy-cache');
  const openBtnSkill = document.createElement('button');
  openBtnSkill.setAttribute('aria-label', 'Open ppt-master skill');
  const openProse = document.createElement('span');
  const openProseText = appendText(document, openProse, 'Open Source Contribution');
  stage.appendChild(openBtn);
  stage.appendChild(openBtnSkill);
  stage.appendChild(openProse);

  // 文件树、文件标题、Git 分支名、语音实时转写应严格排除，不得把同名单词误翻
  const treeRow = document.createElement('div');
  const treeIcon = document.createElement('div');
  treeIcon.setAttribute('data-testid', 'file-tree-node-icon');
  const treeLabel = document.createElement('div');
  const treeText = appendText(document, treeLabel, 'Enable');
  treeRow.appendChild(treeIcon);
  treeRow.appendChild(treeLabel);
  stage.appendChild(treeRow);

  const fileTitle = document.createElement('span');
  fileTitle.setAttribute('data-testid', 'file-title-name');
  const fileTitleText = appendText(document, fileTitle, 'Settings');
  stage.appendChild(fileTitle);

  const branchOpt = document.createElement('div');
  branchOpt.setAttribute('data-testid', 'branch-option');
  const branchText = appendText(document, branchOpt, 'Active');
  stage.appendChild(branchOpt);

  const transcript = document.createElement('ol');
  transcript.setAttribute('data-testid', 'live-transcript');
  const transcriptText = appendText(document, transcript, 'Commit');
  stage.appendChild(transcript);

  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);

  samples.forEach(([, expected], idx) => {
    assert.equal(nodes[idx].nodeValue, expected);
  });
  assert.equal(openBtn.getAttribute('aria-label'), '打开 README.md');
  assert.equal(openBtn.getAttribute('title'), '删除 legacy-cache');
  assert.equal(openBtnSkill.getAttribute('aria-label'), '打开 ppt-master 技能');
  assert.equal(openProseText.nodeValue, 'Open Source Contribution', '正文内普通 Open 开头文本不应套用属性兜底规则');

  assert.equal(treeText.nodeValue, 'Enable', '文件树节点名应保持原文');
  assert.equal(fileTitleText.nodeValue, 'Settings', '文件标题名应保持原文');
  assert.equal(branchText.nodeValue, 'Active', 'Git 分支名应保持原文');
  assert.equal(transcriptText.nodeValue, 'Commit', '实时语音转写文本应保持原文');

  page.evaluate(REMOVE_EXPRESSION);
  samples.forEach(([raw], idx) => {
    assert.equal(nodes[idx].nodeValue, raw);
  });
  assert.equal(openBtn.getAttribute('aria-label'), 'Open README.md');
  assert.equal(openBtn.getAttribute('title'), 'Delete legacy-cache');
  assert.equal(openBtnSkill.getAttribute('aria-label'), 'Open ppt-master skill');
});

test('内置浏览器地址栏与下拉排除区保持原文，且双计数临时摘要正确翻译并可还原', () => {
  const css = buildThemeCss({ rootDir: ROOT });
  const { dict } = loadI18nDictionary({ rootDir: ROOT });
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const urlDisplay = document.createElement('span');
  urlDisplay.setAttribute('data-testid', 'browser-url-display');
  const urlText = appendText(document, urlDisplay, 'Settings');
  stage.appendChild(urlDisplay);

  const secOrigin = document.createElement('span');
  secOrigin.setAttribute('data-testid', 'url-security-origin');
  const originText = appendText(document, secOrigin, 'Open');
  stage.appendChild(secOrigin);

  const autoOpt = document.createElement('div');
  autoOpt.setAttribute('data-testid', 'browser-autocomplete-option');
  const optText = appendText(document, autoOpt, 'Done');
  stage.appendChild(autoOpt);

  const dual1 = document.createElement('span');
  const dual1Text = appendText(document, dual1, 'Explored 2 files and 1 artifact');
  stage.appendChild(dual1);

  const dual2 = document.createElement('span');
  const dual2Text = appendText(document, dual2, 'Edited 3 files and 2 artifacts');
  stage.appendChild(dual2);

  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);

  assert.equal(urlText.nodeValue, 'Settings');
  assert.equal(originText.nodeValue, 'Open');
  assert.equal(optText.nodeValue, 'Done');
  assert.equal(dual1Text.nodeValue, '已探索 2 个文件与 1 个 Artifact');
  assert.equal(dual2Text.nodeValue, '已编辑 3 个文件与 2 个 Artifact');

  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(dual1Text.nodeValue, 'Explored 2 files and 1 artifact');
  assert.equal(dual2Text.nodeValue, 'Edited 3 files and 2 artifacts');
});

test('Antigravity 2.35.0 新增词典、动态模板、属性文案与高危防误译保护区回归验证', () => {
  const css = buildThemeCss({ rootDir: ROOT });
  const { baseCount, dict } = loadI18nDictionary({ rootDir: ROOT });
  assert.ok(baseCount >= 3400, `基础词典应至少包含 3400 词条（实际 ${baseCount}）`);

  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const samples = [
    ['Plugin permissions', '插件权限'],
    ['Dictation languages', '听写语言'],
    ['Reset to auto', '重置为自动'],
    ['Yes, allow for this task', '是，在当前任务中允许'],
    ['Orchestrator Settings', 'Orchestrator 设置'],
    ['Inbox Mode', '收件箱模式'],
    ['Fold Working', '折叠进行中'],
    ['Auto-detect (browser defaults)', '自动检测（浏览器默认）'],
    ['Right-click image to save, or open in a new tab.', '右键点击图片即可保存，或在新标签页中打开。'],
    ['Working · 12s', '正在处理 · 12s'],
    ['Using browser · Clicking button (9s)', '正在操作浏览器 · Clicking button (9s)'],
    ['Waiting for approval to read: /etc/hosts', '正在等待批准读取：/etc/hosts'],
    ['Allowed in my-project', '已在 my-project 中允许'],
    ['Your plan: Google AI Pro', '当前方案：Google AI Pro'],
    ['Set up GitHub', '设置 GitHub'],
    ['My Project archived', 'My Project 已归档'],
    ['Allow GitHub?', '是否允许 GitHub？'],
    ['Set up your API key in Settings to continue.', 'Set up your API key in Settings to continue.'],
    ['Allow this plugin to read your files?', 'Allow this plugin to read your files?'],
    ['This project has been archived', 'This project has been archived'],
    ['All 3 will be revoked. The plugin will ask before doing this again.', '全部 3 项权限将被撤销。此后该插件执行相关操作前将重新询问您。'],
    ['Loading earlier posts… (15 older)', '正在加载更早的发言…（还有 15 条）'],
    ['Show 10 earlier posts (25 older)', '显示前 10 条更早发言（共 25 条）'],
  ];

  const textNodes = samples.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    stage.appendChild(sp);
    return tn;
  });

  // 2.35.0 新增属性（aria-label / title / placeholder）
  const orchSel = document.createElement('button');
  orchSel.setAttribute('aria-label', 'Orchestrator model selection');
  const revokeAllBtn = document.createElement('button');
  revokeAllBtn.setAttribute('aria-label', 'Revoke all: github');
  const revokeOneBtn = document.createElement('button');
  revokeOneBtn.setAttribute('aria-label', 'Revoke: Read files');
  const applyThemeBtn = document.createElement('button');
  applyThemeBtn.setAttribute('aria-label', 'Applied Dark Paper');
  const dismissBtn = document.createElement('button');
  dismissBtn.setAttribute('aria-label', 'Dismiss: Confirm action');
  const stopRowBtn = document.createElement('button');
  stopRowBtn.setAttribute('data-testid', 'running-row-stop');
  stopRowBtn.setAttribute('aria-label', 'Stop worker-1');
  const permHeading = document.createElement('div');
  permHeading.setAttribute('title', 'Plugin permissions');
  const reconnectHeading = document.createElement('div');
  reconnectHeading.setAttribute('title', 'Reconnecting to devbox…');
  const customInput = document.createElement('input');
  customInput.setAttribute('placeholder', 'Type your own answer');
  const identityInput = document.createElement('input');
  identityInput.setAttribute('placeholder', 'Search by name or username');
  stage.appendChild(orchSel);
  stage.appendChild(revokeAllBtn);
  stage.appendChild(revokeOneBtn);
  stage.appendChild(applyThemeBtn);
  stage.appendChild(dismissBtn);
  stage.appendChild(stopRowBtn);
  stage.appendChild(permHeading);
  stage.appendChild(reconnectHeading);
  stage.appendChild(customInput);
  stage.appendChild(identityInput);

  // 1) conversation-row-history（动态前缀 conversation-row-*）及同级非 truncate 文案
  const histRow = document.createElement('div');
  histRow.setAttribute('data-testid', 'conversation-row-history');
  const histLink = document.createElement('a');
  histLink.setAttribute('href', '/c/hist-1');
  histLink.setAttribute('aria-label', 'Settings');
  const histLinkText = appendText(document, histLink, 'Settings');
  const histTrunc = document.createElement('span');
  histTrunc.setAttribute('class', 'truncate');
  const histTruncText = appendText(document, histTrunc, 'Open');
  const histAction = document.createElement('span');
  const histActionText = appendText(document, histAction, 'Archive');
  histRow.appendChild(histLink);
  histRow.appendChild(histTrunc);
  histRow.appendChild(histAction);
  stage.appendChild(histRow);

  // 2) 面包屑仅保护 /c/ 对话链接，固定页如 /settings 正常汉化
  const convBreadcrumb = document.createElement('a');
  convBreadcrumb.setAttribute('data-testid', 'breadcrumb-segment');
  convBreadcrumb.setAttribute('href', '/c/conv-1');
  convBreadcrumb.setAttribute('aria-label', 'Settings');
  const convBreadcrumbText = appendText(document, convBreadcrumb, 'Settings');
  const settingsBreadcrumb = document.createElement('a');
  settingsBreadcrumb.setAttribute('data-testid', 'breadcrumb-segment');
  settingsBreadcrumb.setAttribute('href', '/settings');
  const settingsBreadcrumbText = appendText(document, settingsBreadcrumb, 'Settings');
  stage.appendChild(convBreadcrumb);
  stage.appendChild(settingsBreadcrumb);

  // 3) 精确子选择器保护与同级可汉化 UI 共存验证
  const siteItem = document.createElement('li');
  siteItem.setAttribute('data-testid', 'browser-site-data-site');
  const siteDomain = document.createElement('span');
  siteDomain.setAttribute('class', 'truncate');
  const siteDomainText = appendText(document, siteDomain, 'Settings');
  const siteCookies = document.createElement('span');
  const siteCookiesText = appendText(document, siteCookies, '3 cookies');
  siteItem.appendChild(siteDomain);
  siteItem.appendChild(siteCookies);
  stage.appendChild(siteItem);

  const sidecarLogs = document.createElement('div');
  sidecarLogs.setAttribute('data-testid', 'sidecar-logs-content');
  const logsLoading = document.createElement('p');
  const logsLoadingText = appendText(document, logsLoading, 'Loading logs...');
  const logsPre = document.createElement('pre');
  const logsPreText = appendText(document, logsPre, 'Settings');
  sidecarLogs.appendChild(logsLoading);
  sidecarLogs.appendChild(logsPre);
  stage.appendChild(sidecarLogs);

  const termSurface = document.createElement('div');
  termSurface.setAttribute('data-testid', 'terminal-surface');
  const xtermDiv = document.createElement('div');
  xtermDiv.setAttribute('class', 'xterm');
  const xtermText = appendText(document, xtermDiv, 'Settings');
  const termCwd = document.createElement('span');
  termCwd.setAttribute('data-testid', 'terminal-cwd-1');
  const termCwdText = appendText(document, termCwd, 'Open');
  const termEmpty = document.createElement('div');
  termEmpty.setAttribute('data-testid', 'terminal-empty');
  const termEmptyText = appendText(document, termEmpty, 'No active terminals');
  termSurface.appendChild(xtermDiv);
  termSurface.appendChild(termCwd);
  termSurface.appendChild(termEmpty);
  stage.appendChild(termSurface);

  const permTriggerCmd = document.createElement('div');
  permTriggerCmd.setAttribute('data-testid', 'permission-trigger-command');
  const permCmdPrefix = appendText(document, permTriggerCmd, 'Command: ');
  const permCmdMono = document.createElement('span');
  permCmdMono.setAttribute('class', 'font-mono');
  const permCmdMonoText = appendText(document, permCmdMono, 'Settings');
  permTriggerCmd.appendChild(permCmdMono);
  stage.appendChild(permTriggerCmd);

  const mcpRow = document.createElement('div');
  mcpRow.setAttribute('data-testid', 'mcp-server-row');
  const mcpName = document.createElement('span');
  mcpName.setAttribute('class', 'font-medium');
  const mcpNameText = appendText(document, mcpName, 'Settings');
  const mcpCfgBtn = document.createElement('button');
  const mcpCfgBtnText = appendText(document, mcpCfgBtn, 'Configure');
  mcpRow.appendChild(mcpName);
  mcpRow.appendChild(mcpCfgBtn);
  stage.appendChild(mcpRow);

  // 4) 其余高危保护容器全保持原文
  const protectedCases = [
    ['div', { 'data-testid': 'external-link-confirm-uri' }, 'Settings'],
    ['span', { 'data-testid': 'url-security-host' }, 'Open'],
    ['span', { 'data-testid': 'webview-prompt-origin' }, 'Done'],
    ['p', { 'data-testid': 'webview-prompt-message' }, 'Cancel'],
    ['div', { 'data-testid': 'pdf-text-layer' }, 'Settings'],
    ['td', { 'data-testid': 'csv-data-row-0' }, 'Open'],
    ['th', { 'data-testid': 'csv-header-0' }, 'Done'],
    ['div', { 'data-testid': 'voice-user-message' }, 'Archive'],
    ['div', { 'data-testid': 'side-question-followup-user' }, 'Cancel'],
    ['div', { 'data-testid': 'project-selector-github-repo-item' }, 'Open'],
    ['span', { 'data-testid': 'jj-worktree-selector-label' }, 'Settings'],
    ['pre', { 'data-testid': 'setup-script-output' }, 'Done'],
    ['div', { 'data-testid': 'markdown-frontmatter' }, 'Draft'],
    ['div', { 'data-testid': 'swarm-member-chip' }, 'Running'],
  ].map(([tag, attrs, raw]) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, v);
    }
    const tn = appendText(document, el, raw);
    stage.appendChild(el);
    return [tn, raw];
  });

  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);

  samples.forEach(([, expected], idx) => {
    assert.equal(textNodes[idx].nodeValue, expected);
  });

  assert.equal(orchSel.getAttribute('aria-label'), 'Orchestrator 模型选择');
  assert.equal(revokeAllBtn.getAttribute('aria-label'), '全部撤销：github');
  assert.equal(revokeOneBtn.getAttribute('aria-label'), '撤销：Read files');
  assert.equal(applyThemeBtn.getAttribute('aria-label'), '已应用 Dark Paper');
  assert.equal(dismissBtn.getAttribute('aria-label'), '忽略：Confirm action');
  assert.equal(stopRowBtn.getAttribute('aria-label'), '停止 worker-1');
  assert.equal(permHeading.getAttribute('title'), '插件权限');
  assert.equal(reconnectHeading.getAttribute('title'), '正在重新连接至 devbox…');
  assert.equal(customInput.getAttribute('placeholder'), '输入自定义回答');
  assert.equal(identityInput.getAttribute('placeholder'), '按姓名或用户名搜索');

  assert.equal(histLinkText.nodeValue, 'Settings');
  assert.equal(histLink.getAttribute('aria-label'), 'Settings');
  assert.equal(histTruncText.nodeValue, 'Open');
  assert.equal(histActionText.nodeValue, '归档');

  assert.equal(convBreadcrumbText.nodeValue, 'Settings');
  assert.equal(convBreadcrumb.getAttribute('aria-label'), 'Settings');
  assert.equal(settingsBreadcrumbText.nodeValue, '系统设置');

  assert.equal(siteDomainText.nodeValue, 'Settings');
  assert.equal(siteCookiesText.nodeValue, '3 个 Cookie');

  assert.equal(logsLoadingText.nodeValue, '正在加载日志...');
  assert.equal(logsPreText.nodeValue, 'Settings');

  assert.equal(xtermText.nodeValue, 'Settings');
  assert.equal(termCwdText.nodeValue, 'Open');
  assert.equal(termEmptyText.nodeValue, '暂无活动终端');

  assert.equal(permCmdPrefix.nodeValue, '命令： ');
  assert.equal(permCmdMonoText.nodeValue, 'Settings');

  assert.equal(mcpNameText.nodeValue, 'Settings');
  assert.equal(mcpCfgBtnText.nodeValue, '配置');

  protectedCases.forEach(([tn, raw]) => {
    assert.equal(tn.nodeValue, raw, `高危保护区域应保持原文：${raw}`);
  });

  page.evaluate(REMOVE_EXPRESSION);
  samples.forEach(([raw], idx) => {
    assert.equal(textNodes[idx].nodeValue, raw);
  });
  assert.equal(orchSel.getAttribute('aria-label'), 'Orchestrator model selection');
  assert.equal(revokeAllBtn.getAttribute('aria-label'), 'Revoke all: github');
  assert.equal(reconnectHeading.getAttribute('title'), 'Reconnecting to devbox…');
  assert.equal(customInput.getAttribute('placeholder'), 'Type your own answer');
  assert.equal(siteCookiesText.nodeValue, '3 cookies');
  assert.equal(termEmptyText.nodeValue, 'No active terminals');
});

test('审计回归：React 文本节点复用清理、单数删除提示与动态模板防误拼', () => {
  const css = buildThemeCss({ rootDir: ROOT });
  const { dict } = loadI18nDictionary({ rootDir: ROOT });
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  // 1. React 复用同一 Text 节点（更新为非翻译值 / 清空）后不应残留旧 origTextMap 记录导致 restoreI18nDom 误篡改
  const reusedUpdateEl = document.createElement('span');
  const reusedUpdateText = appendText(document, reusedUpdateEl, 'Settings');
  const reusedClearEl = document.createElement('span');
  const reusedClearText = appendText(document, reusedClearEl, 'Settings');
  stage.appendChild(reusedUpdateEl);
  stage.appendChild(reusedClearEl);

  // 2. 单数活跃对话删除提示与常见会话操作模板、泛指代词/介词防误拼
  const cases = [
    ['Permanently delete MyProject including 1 active conversation.', '永久删除 MyProject 及 1 个进行中的对话。'],
    ['Failed to archive conversation', '归档对话失败'],
    ['Failed to archive MyProject', '归档 MyProject 失败'],
    ['Couldn\u2019t pin conversation', '无法置顶对话'],
    ["Couldn't archive conversation", '无法归档对话'],
    ['Failed to pin conversation', '置顶对话失败'],
    ['Failed to delete cache-dir: EBUSY', '删除 cache-dir 失败：EBUSY'],
    ['Allow this?', 'Allow this?'],
    ['Allow access?', 'Allow access?'],
    ['Set up in Settings', 'Set up in Settings'],
    ['Allow GitHub?', '是否允许 GitHub？'],
    ['Set up GitHub', '设置 GitHub'],
  ];
  const caseNodes = cases.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    stage.appendChild(sp);
    return tn;
  });

  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);

  assert.equal(reusedUpdateText.nodeValue, '系统设置');
  assert.equal(reusedClearText.nodeValue, '系统设置');
  cases.forEach(([, expected], idx) => {
    assert.equal(caseNodes[idx].nodeValue, expected);
  });

  // 模拟 React 先更新为不可翻译内容 / 清空为空串，再复用到与旧译文相同的字面量
  reusedUpdateText.nodeValue = 'my-branch';
  reusedClearText.nodeValue = '';
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(reusedUpdateText.nodeValue, 'my-branch');
  assert.equal(reusedClearText.nodeValue, '');

  reusedUpdateText.nodeValue = '系统设置';
  reusedClearText.nodeValue = '系统设置';
  for (const obs of page.observers) {
    obs.trigger();
  }

  // 卸载还原时，已被 React 复用覆写过的节点不得被旧记录误改回 "Settings"
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(reusedUpdateText.nodeValue, '系统设置');
  assert.equal(reusedClearText.nodeValue, '系统设置');
  cases.forEach(([raw], idx) => {
    assert.equal(caseNodes[idx].nodeValue, raw);
  });
});

test('Antigravity 2.36.0 新增词典、动态模板、属性文案、防误译保护区与同级可汉化 UI 回归验证', () => {
  const css = buildThemeCss({ rootDir: ROOT });
  const { baseCount, dict } = loadI18nDictionary({ rootDir: ROOT });
  assert.ok(baseCount >= 3870, `基础词典应至少包含 3870 词条（实际 ${baseCount}）`);
  for (const [k, v] of Object.entries(dict)) {
    assert.notEqual(k, v, `词典禁止包含 key === value 的空操作词条：${k}`);
  }

  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const samples = [
    ['Feeds', '动态'],
    ['Everything here is handled. Switch back to All to see the rest of your stream.', '此处内容已全部处理完毕。切换回“全部”即可查看动态流中的其余内容。'],
    ['Environment Variable', '环境变量'],
    ['Network Secret', '网络密钥'],
    ['Parse .env', '解析 .env'],
    ['Paste .env', '粘贴 .env'],
    ['Not available on your plan', '当前方案暂不可用'],
    ['You have exhausted your quota on this model.', '您在该模型上的配额已耗尽。'],
    ['Fork in New Git Worktree', '在新建 Git Worktree 中分叉'],
    ['Reply in thread', '在线程中回复'],
    ['Subagent worker', '子 Agent Worker'],
    ['Non-admin', '非管理员'],
    ['1 reply', '1 条回复'],
    ['5 replies', '5 条回复'],
    ['12 results', '12 条结果'],
    ['2 hidden hosts', '2 个已隐藏主机'],
    ['3 tasks running', '3 个任务运行中'],
    ['— older history available', '— 存在更早历史消息'],
    ['No settings match “', '没有设置匹配“'],
    ['No messages matching “', '未找到匹配“'],
    ['in loaded messages.', '的已加载消息。'],
    ['· +3 more', '· +3 更多'],
    ['Looks good on Design Doc — go ahead and proceed.', '关于 Design Doc 的方案没问题 —— 请继续执行。'],
    ['An automation with the ID “daily-sync” already exists.', '已存在 ID 为“daily-sync”的自动化任务。'],
    ['Automation error: timeout', '自动化错误：timeout'],
    ['Run failed: exit 1', '运行失败：exit 1'],
    ['No deliverables yet', '暂无交付物'],
    ['No agents yet', '暂无 Agent'],
    [
      'Credentials expire in 2 days. Refresh credentials to keep this automation running.',
      '凭据将在 2 days 后过期。请刷新凭据以保持此自动化任务运行。',
    ],
    ['Add environment variable: API_KEY', '添加环境变量：API_KEY'],
    ['Add network secret: Stripe', '添加网络密钥：Stripe'],
    [
      'Environment variable "PORT" is already used by "Web" in this scope. Choose a different key or replace the existing credential.',
      '环境变量“PORT”在此作用域已被 "Web" 使用。请更换其他键名或替换现有凭据。',
    ],
    [
      'Environment variable "PATH" is reserved by the system and cannot be used. Choose a different name.',
      '环境变量“PATH”为系统保留名称，无法使用。请更换其他名称。',
    ],
    ['Replace environment variable: API_KEY', '替换环境变量：API_KEY'],
    ['Replace secret: GitHub', '替换密钥：GitHub'],
    ['Answered: “Yes, proceed”', '已回答：“Yes, proceed”'],
    ['Hide non-admin (4)', '隐藏非管理员 (4)'],
    ['Reset (3 cleared)', '重置（已清理 3 项）'],
    ['Screenshot for preview', 'preview 的截图'],
    ['Scroll to Bottom (5 unread)', '滚动至底部（5 条未读）'],
    ['Show all (12)', '显示全部 (12)'],
    ['Show all (4 hidden)', '显示全部（已隐藏 4 项）'],
    ['Show in Sidebar (3/8)', '在侧边栏中显示 (3/8)'],
    ['Topic topic-42', '主题 topic-42'],
    ['Topic modeling in NLP', 'Topic modeling in NLP'],
    ['WSL: Ubuntu-24.04', 'WSL：Ubuntu-24.04'],
    ['You reacted with 👍', '您回应了 👍'],
    ["Couldn't load plugin configuration: timeout", '无法加载插件配置：timeout'],
    ['No settings match “telemetry”', '没有设置匹配“telemetry”'],
    ['No settings match telemetry', '没有设置匹配 telemetry'],
    ['Hid Helper Agent from sidebar', '已从侧边栏隐藏 Helper Agent'],
    ['Voice open timed out after 5000ms', '语音开启超时（5000ms）'],
  ];

  const textNodes = samples.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    stage.appendChild(sp);
    return tn;
  });

  // 2.36.0 属性文案与动态模板
  const imgPreviewBtn = document.createElement('button');
  imgPreviewBtn.setAttribute('aria-label', 'View architecture.png full screen');
  const replyThreadBtn = document.createElement('button');
  replyThreadBtn.setAttribute('aria-label', 'Reply in thread to Alice');
  const retryUploadBtn = document.createElement('button');
  retryUploadBtn.setAttribute('aria-label', 'Retry uploading report.pdf');
  const copiedLinkBtn = document.createElement('button');
  copiedLinkBtn.setAttribute('aria-label', 'Copied link to Thread 1');
  const copyLinkBtn = document.createElement('button');
  copyLinkBtn.setAttribute('aria-label', 'Copy link to Thread 1');
  const threadBadge = document.createElement('span');
  threadBadge.setAttribute('title', 'Thread: Root discussion');
  const uploadErrIcon = document.createElement('span');
  uploadErrIcon.setAttribute('aria-label', 'Upload failed for video.mp4');
  const createPluginBtn = document.createElement('button');
  createPluginBtn.setAttribute('aria-label', 'Create plugin, weather helper');
  const filterAgentsInput = document.createElement('input');
  filterAgentsInput.setAttribute('placeholder', 'Filter agents…');
  const settingsSearchInput = document.createElement('input');
  settingsSearchInput.setAttribute('aria-label', 'Search settings');
  const fyiBadge = document.createElement('div');
  fyiBadge.setAttribute('title', 'Sent as a quiet FYI (delivered on next turn without waking agent)');
  for (const el of [
    imgPreviewBtn,
    replyThreadBtn,
    retryUploadBtn,
    copiedLinkBtn,
    copyLinkBtn,
    threadBadge,
    uploadErrIcon,
    createPluginBtn,
    filterAgentsInput,
    settingsSearchInput,
    fyiBadge,
  ]) {
    stage.appendChild(el);
  }

  // 高危防误译保护区 + 同级可汉化 UI 共存验证
  // A. 对话气泡、@提及与远程线程引用
  const agentWrap = document.createElement('div');
  const agentBubble = document.createElement('div');
  agentBubble.setAttribute('data-testid', 'agent-message-bubble');
  const agentBubbleText = appendText(document, agentBubble, 'Settings');
  const agentReplyBtn = document.createElement('button');
  const agentReplyText = appendText(document, agentReplyBtn, 'Reply');
  agentWrap.appendChild(agentBubble);
  agentWrap.appendChild(agentReplyBtn);
  stage.appendChild(agentWrap);

  const teammateWrap = document.createElement('div');
  const teammateContent = document.createElement('div');
  teammateContent.setAttribute('data-testid', 'teammate-message-content');
  const teammateText = appendText(document, teammateContent, 'Open');
  const teammateBadge = document.createElement('span');
  const teammateBadgeText = appendText(document, teammateBadge, '1 reply');
  teammateWrap.appendChild(teammateContent);
  teammateWrap.appendChild(teammateBadge);
  stage.appendChild(teammateWrap);

  const mentionOpt = document.createElement('div');
  mentionOpt.setAttribute('data-testid', 'chat-mention-option-helper');
  const mentionName = document.createElement('span');
  mentionName.setAttribute('class', 'truncate');
  const mentionNameText = appendText(document, mentionName, 'Settings');
  const mentionRole = document.createElement('span');
  const mentionRoleText = appendText(document, mentionRole, 'Non-admin');
  mentionOpt.appendChild(mentionName);
  mentionOpt.appendChild(mentionRole);
  stage.appendChild(mentionOpt);

  const refPill = document.createElement('button');
  refPill.setAttribute('data-testid', 'session-ref-pill');
  const refPillTitle = document.createElement('span');
  refPillTitle.setAttribute('class', 'max-w-52 truncate');
  const refPillTitleText = appendText(document, refPillTitle, 'Done');
  const refPillCount = document.createElement('span');
  const refPillCountText = appendText(document, refPillCount, '3 replies');
  refPill.appendChild(refPillTitle);
  refPill.appendChild(refPillCount);
  stage.appendChild(refPill);

  const hoverPopover = document.createElement('div');
  hoverPopover.setAttribute('data-testid', 'session-ref-hover-popover');
  const hoverHdr = document.createElement('div');
  hoverHdr.setAttribute('class', 'border-b');
  const hoverTitle = document.createElement('span');
  hoverTitle.setAttribute('class', 'truncate');
  const hoverTitleText = appendText(document, hoverTitle, 'Settings');
  hoverHdr.appendChild(hoverTitle);
  const hoverMsgs = document.createElement('div');
  hoverMsgs.setAttribute('data-testid', 'session-ref-hover-messages');
  const hoverMsgsText = appendText(document, hoverMsgs, 'Open');
  const hoverUnavail = document.createElement('p');
  hoverUnavail.setAttribute('data-testid', 'session-ref-hover-unavailable');
  const hoverUnavailText = appendText(document, hoverUnavail, 'Cancel');
  const hoverCopyBtn = document.createElement('button');
  const hoverCopyText = appendText(document, hoverCopyBtn, 'Copy link');
  hoverPopover.appendChild(hoverHdr);
  hoverPopover.appendChild(hoverMsgs);
  hoverPopover.appendChild(hoverUnavail);
  hoverPopover.appendChild(hoverCopyBtn);
  stage.appendChild(hoverPopover);

  // B. 远程搜索报错避开 Retry 按钮
  const remoteErr = document.createElement('div');
  remoteErr.setAttribute('data-testid', 'agent-remote-session-search-error');
  const remoteErrSpan = document.createElement('span');
  remoteErrSpan.setAttribute('class', 'truncate');
  const remoteErrText = appendText(document, remoteErrSpan, 'Settings');
  const remoteRetryBtn = document.createElement('button');
  const remoteRetryText = appendText(document, remoteRetryBtn, 'Retry');
  remoteErr.appendChild(remoteErrSpan);
  remoteErr.appendChild(remoteRetryBtn);
  stage.appendChild(remoteErr);

  // C. 凭据管理保护与同级按钮
  const dotenvArea = document.createElement('textarea');
  dotenvArea.setAttribute('data-testid', 'credential-dotenv-textarea');
  dotenvArea.setAttribute('placeholder', 'Search settings');
  stage.appendChild(dotenvArea);

  const credRow = document.createElement('div');
  credRow.setAttribute('data-testid', 'credential-row-1');
  const credLabel = document.createElement('span');
  credLabel.setAttribute('class', 'font-medium');
  const credLabelText = appendText(document, credLabel, 'Settings');
  const credScope = document.createElement('span');
  const credScopeText = appendText(document, credScope, 'Global');
  credRow.appendChild(credLabel);
  credRow.appendChild(credScope);
  stage.appendChild(credRow);

  const chatCredCard = document.createElement('div');
  chatCredCard.setAttribute('data-testid', 'chat-credential-card');
  const chatCredTitle = document.createElement('span');
  chatCredTitle.setAttribute('class', 'font-medium');
  const chatCredTitleText = appendText(document, chatCredTitle, 'Default');
  const chatCredBtn = document.createElement('button');
  const chatCredBtnText = appendText(document, chatCredBtn, 'Configure');
  chatCredCard.appendChild(chatCredTitle);
  chatCredCard.appendChild(chatCredBtn);
  stage.appendChild(chatCredCard);

  const delModal = document.createElement('div');
  delModal.setAttribute('data-testid', 'delete-credential-modal');
  const delStrong = document.createElement('strong');
  const delStrongText = appendText(document, delStrong, 'Settings');
  const delNote = document.createElement('span');
  const delNoteText = appendText(document, delNote, 'Deleted secrets cannot be recovered.');
  delModal.appendChild(delStrong);
  delModal.appendChild(delNote);
  stage.appendChild(delModal);

  const credBanner = document.createElement('div');
  credBanner.setAttribute('data-testid', 'credentials-error-banner');
  const credBannerInner = document.createElement('div');
  const credBannerHead = document.createElement('span');
  credBannerHead.setAttribute('class', 'font-medium');
  const credBannerHeadText = appendText(document, credBannerHead, 'Environment error');
  const credBannerBody = document.createElement('span');
  const credBannerBodyText = appendText(document, credBannerBody, 'Settings');
  credBannerInner.appendChild(credBannerHead);
  credBannerInner.appendChild(credBannerBody);
  credBanner.appendChild(credBannerInner);
  stage.appendChild(credBanner);

  // D. Feeds、侧栏 Agent 与投递错误
  const feedBody = document.createElement('div');
  feedBody.setAttribute('data-testid', 'feed-card-body');
  const feedH3 = document.createElement('h3');
  const feedH3Text = appendText(document, feedH3, 'Settings');
  const feedTag = document.createElement('span');
  const feedTagText = appendText(document, feedTag, 'Ready to review');
  feedBody.appendChild(feedH3);
  feedBody.appendChild(feedTag);
  stage.appendChild(feedBody);

  const feedDetails = document.createElement('aside');
  feedDetails.setAttribute('data-testid', 'feed-details');
  const feedHdr = document.createElement('header');
  const feedH2 = document.createElement('h2');
  const feedH2Text = appendText(document, feedH2, 'Open');
  const feedParent = document.createElement('span');
  feedParent.setAttribute('class', 'truncate');
  const feedParentText = appendText(document, feedParent, 'Archive');
  feedHdr.appendChild(feedH2);
  feedHdr.appendChild(feedParent);
  const feedOpenParentBtn = document.createElement('button');
  const feedOpenParentText = appendText(document, feedOpenParentBtn, 'Open parent conversation');
  feedDetails.appendChild(feedHdr);
  feedDetails.appendChild(feedOpenParentBtn);
  stage.appendChild(feedDetails);

  const sidebarAgentItem = document.createElement('div');
  sidebarAgentItem.setAttribute('data-testid', 'sidebar-agents-show-item');
  const sidebarAgentName = document.createElement('span');
  sidebarAgentName.setAttribute('class', 'truncate');
  const sidebarAgentNameText = appendText(document, sidebarAgentName, 'Settings');
  const sidebarAgentBadge = document.createElement('span');
  const sidebarAgentBadgeText = appendText(document, sidebarAgentBadge, 'Non-admin');
  sidebarAgentItem.appendChild(sidebarAgentName);
  sidebarAgentItem.appendChild(sidebarAgentBadge);
  stage.appendChild(sidebarAgentItem);

  const deliveryErr = document.createElement('div');
  deliveryErr.setAttribute('data-testid', 'session-card-delivery-error');
  const deliveryErrSpan = document.createElement('span');
  deliveryErrSpan.setAttribute('class', 'min-w-0 break-words');
  const deliveryErrText = appendText(document, deliveryErrSpan, 'Settings');
  const deliveryRetryBtn = document.createElement('button');
  deliveryRetryBtn.setAttribute('data-testid', 'session-card-retry');
  const deliveryRetryText = appendText(document, deliveryRetryBtn, 'Retry');
  deliveryErr.appendChild(deliveryErrSpan);
  deliveryErr.appendChild(deliveryRetryBtn);
  stage.appendChild(deliveryErr);

  const directProtected = [
    ['span', { 'data-testid': 'session-speaker-label' }, 'Settings'],
    ['span', { 'data-testid': 'chat-mention-chip' }, 'Open'],
    ['span', { 'data-testid': 'session-ref-title' }, 'Done'],
    ['span', { 'data-testid': 'session-ref-snippet' }, 'Archive'],
    ['button', { 'data-testid': 'agent-remote-session-search-result' }, 'Settings'],
    ['span', { 'data-testid': 'agent-remote-session-search-older-error' }, 'Retry'],
    ['div', { 'data-testid': 'credential-host-chips' }, 'Settings'],
    ['div', { 'data-testid': 'chat-credential-card-hosts' }, 'Open'],
    ['div', { 'data-testid': 'credential-modal-error' }, 'Cancel'],
    ['p', { 'data-testid': 'feed-card-latest-reply' }, 'Done'],
    ['span', { 'data-testid': 'feed-card-now-doing' }, 'Working…'],
    ['div', { 'data-testid': 'plugin-detail-blocked' }, 'Settings'],
  ].map(([tag, attrs, raw]) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    const tn = appendText(document, el, raw);
    stage.appendChild(el);
    return [tn, raw];
  });

  const mediaTile = document.createElement('button');
  mediaTile.setAttribute('data-testid', 'media-link-preview-tile');
  const mediaTileFallback = document.createElement('span');
  mediaTileFallback.setAttribute('class', 'truncate');
  const mediaTileFallbackText = appendText(document, mediaTileFallback, 'Settings');
  mediaTile.appendChild(mediaTileFallback);
  stage.appendChild(mediaTile);

  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);

  samples.forEach(([, expected], idx) => {
    assert.equal(textNodes[idx].nodeValue, expected);
  });

  assert.equal(imgPreviewBtn.getAttribute('aria-label'), '全屏查看 architecture.png');
  assert.equal(replyThreadBtn.getAttribute('aria-label'), '在线程中回复 Alice');
  assert.equal(retryUploadBtn.getAttribute('aria-label'), '重试上传 report.pdf');
  assert.equal(copiedLinkBtn.getAttribute('aria-label'), '已复制 Thread 1 的链接');
  assert.equal(copyLinkBtn.getAttribute('aria-label'), '复制 Thread 1 的链接');
  assert.equal(threadBadge.getAttribute('title'), '线程：Root discussion');
  assert.equal(uploadErrIcon.getAttribute('aria-label'), '上传 video.mp4 失败');
  assert.equal(createPluginBtn.getAttribute('aria-label'), '创建插件，weather helper');
  assert.equal(filterAgentsInput.getAttribute('placeholder'), '筛选 Agent…');
  assert.equal(settingsSearchInput.getAttribute('aria-label'), '搜索设置');
  assert.equal(fyiBadge.getAttribute('title'), '以静默 FYI 发送（将在下一轮次送达，不会唤醒 Agent）');

  // 保护区与同级可汉化 UI 验证
  assert.equal(agentBubbleText.nodeValue, 'Settings');
  assert.equal(agentReplyText.nodeValue, '回复');
  assert.equal(teammateText.nodeValue, 'Open');
  assert.equal(teammateBadgeText.nodeValue, '1 条回复');
  assert.equal(mentionNameText.nodeValue, 'Settings');
  assert.equal(mentionRoleText.nodeValue, '非管理员');
  assert.equal(refPillTitleText.nodeValue, 'Done');
  assert.equal(refPillCountText.nodeValue, '3 条回复');
  assert.equal(hoverTitleText.nodeValue, 'Settings');
  assert.equal(hoverMsgsText.nodeValue, 'Open');
  assert.equal(hoverUnavailText.nodeValue, 'Cancel');
  assert.equal(hoverCopyText.nodeValue, '复制链接');
  assert.equal(remoteErrText.nodeValue, 'Settings');
  assert.equal(remoteRetryText.nodeValue, '重试');
  assert.equal(dotenvArea.getAttribute('placeholder'), 'Search settings');
  assert.equal(credLabelText.nodeValue, 'Settings');
  assert.equal(credScopeText.nodeValue, '全局');
  assert.equal(chatCredTitleText.nodeValue, 'Default');
  assert.equal(chatCredBtnText.nodeValue, '配置');
  assert.equal(delStrongText.nodeValue, 'Settings');
  assert.equal(delNoteText.nodeValue, '已删除的密钥无法恢复。');
  assert.equal(credBannerHeadText.nodeValue, '运行环境错误');
  assert.equal(credBannerBodyText.nodeValue, 'Settings');
  assert.equal(feedH3Text.nodeValue, 'Settings');
  assert.equal(feedTagText.nodeValue, '待审阅');
  assert.equal(feedH2Text.nodeValue, 'Open');
  assert.equal(feedParentText.nodeValue, 'Archive');
  assert.equal(feedOpenParentText.nodeValue, '打开父对话');
  assert.equal(sidebarAgentNameText.nodeValue, 'Settings');
  assert.equal(sidebarAgentBadgeText.nodeValue, '非管理员');
  assert.equal(deliveryErrText.nodeValue, 'Settings');
  assert.equal(deliveryRetryText.nodeValue, '重试');
  assert.equal(mediaTileFallbackText.nodeValue, 'Settings');

  directProtected.forEach(([tn, raw]) => {
    assert.equal(tn.nodeValue, raw, `2.36.0 高危保护区域应保持原文：${raw}`);
  });

  page.evaluate(REMOVE_EXPRESSION);
  samples.forEach(([raw], idx) => {
    assert.equal(textNodes[idx].nodeValue, raw);
  });
  assert.equal(imgPreviewBtn.getAttribute('aria-label'), 'View architecture.png full screen');
  assert.equal(copyLinkBtn.getAttribute('aria-label'), 'Copy link to Thread 1');
  assert.equal(agentReplyText.nodeValue, 'Reply');
  assert.equal(credBannerHeadText.nodeValue, 'Environment error');
  assert.equal(deliveryRetryText.nodeValue, 'Retry');
});

test('低占用优化：词典小写键大写文本查找一致性与属性负向缓存跳过重复匹配', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const btnUpper = document.createElement('button');
  const txtLowerDict = document.createTextNode('NEW');
  btnUpper.appendChild(txtLowerDict);

  const btnCaseDict = document.createElement('button');
  const txtUpperCase = document.createTextNode('OPEN PANEL');
  btnCaseDict.appendChild(txtUpperCase);

  const plainSpan = document.createElement('span');
  let titleReadCount = 0;
  plainSpan.setAttribute('title', 'NotTranslatedCustomBadge');
  const origGetAttribute = plainSpan.getAttribute.bind(plainSpan);
  plainSpan.getAttribute = (name) => {
    if (name === 'title') titleReadCount += 1;
    return origGetAttribute(name);
  };

  elements.sidebar.appendChild(btnUpper);
  elements.sidebar.appendChild(btnCaseDict);
  elements.sidebar.appendChild(plainSpan);

  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: {
      new: '新建',
      'Open Panel': '打开面板',
    },
    version: '0.1.0',
  });
  page.evaluate(script);
  assert.equal(txtLowerDict.nodeValue, '新建');
  assert.equal(txtUpperCase.nodeValue, '打开面板');
  assert.equal(plainSpan.getAttribute('title'), 'NotTranslatedCustomBadge');

  // 再次触发整页重扫时，未命中翻译的属性应命中 checkedAttrCache 快速路径且不产生异常还原残留
  titleReadCount = 0;
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.ok(titleReadCount >= 1);
  assert.equal(plainSpan.getAttribute('data-dxl-orig-title'), null);

  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(txtLowerDict.nodeValue, 'NEW');
  assert.equal(txtUpperCase.nodeValue, 'OPEN PANEL');
});

test('启动与渲染优化：未命中文本增量负向缓存跳过重复计算、文本与父节点变化自动失效，且单趟词典建表一致', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;

  const hostDiv = document.createElement('div');
  let closestCalls = 0;
  const origClosest = hostDiv.closest.bind(hostDiv);
  hostDiv.closest = (selector) => {
    closestCalls += 1;
    return origClosest(selector);
  };
  // 以 'R' 开头且未命中词典/动态规则的文本在首扫时会进入 isInHeaderOrBreadcrumb -> contextEl.closest(...)
  const unmappedText = document.createTextNode('Random unmapped status text');
  hostDiv.appendChild(unmappedText);

  const btnCurly = document.createElement('button');
  const curlyText = document.createTextNode("Don't save");
  btnCurly.appendChild(curlyText);

  const btnCase = document.createElement('button');
  const upperText = document.createTextNode('OPEN PANEL');
  btnCase.appendChild(upperText);

  elements.sidebar.appendChild(hostDiv);
  elements.sidebar.appendChild(btnCurly);
  elements.sidebar.appendChild(btnCase);

  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: {
      'Don\u2019t save': '不保存（弯引号别名）',
      'Open Panel': '打开面板',
      'open panel': '小写优先',
      Settings: '系统设置',
    },
    version: '0.1.0',
  });
  page.evaluate(script);

  assert.equal(curlyText.nodeValue, '不保存（弯引号别名）');
  assert.equal(upperText.nodeValue, '小写优先', '单趟建表应与原逻辑一致：已存在小写精确键时优先命中');
  assert.equal(unmappedText.nodeValue, 'Random unmapped status text');
  assert.ok(closestCalls >= 1, '首扫未命中文本应正常走完整检测');

  // 二次整页重扫时，未变化且父节点未变的文本节点应命中 missTextCache，不再触发 closest()
  closestCalls = 0;
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(closestCalls, 0, '未命中文本二次重扫应命中增量负向缓存并跳过重复规则匹配');

  // 文本节点内容变更为可翻译文案时，负向缓存应自动失效并正常翻译
  unmappedText.nodeValue = 'Settings';
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(unmappedText.nodeValue, '系统设置', '文本变更后负向缓存应失效并翻译');

  // 父节点切换场景：文本先作为未命中节点缓存于 div，再变更为 'New' 并迁入 button 时应按新上下文翻译为 '新建'
  unmappedText.nodeValue = 'Random unmapped again';
  for (const obs of page.observers) {
    obs.trigger();
  }
  const actionBtn = document.createElement('button');
  unmappedText.nodeValue = 'New';
  actionBtn.appendChild(unmappedText);
  elements.sidebar.appendChild(actionBtn);
  for (const obs of page.observers) {
    obs.trigger();
  }
  assert.equal(unmappedText.nodeValue, '新建');

  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(curlyText.nodeValue, "Don't save");
  assert.equal(upperText.nodeValue, 'OPEN PANEL');
  assert.equal(unmappedText.nodeValue, 'New');
});

test('Antigravity 2.37.0 专项回归：Plan 步骤进度、自定义项 Token 预算、远程自动化与新增高风险容器保护及可逆还原', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { dict } = loadI18nDictionary({ rootDir: ROOT });

  const box = document.createElement('div');
  elements.sidebar.appendChild(box);

  // 1. 静态词条与 2.37.0 实时 DOM 新增项
  const tOpenNew = appendText(document, box, 'Opens the New Conversation screen for this project');
  const tRemoteAuto = appendText(document, box, 'Set up or change a remote automation in chat');
  const tCreds = appendText(document, box, 'Credentials');
  const tDraft = appendText(document, box, '1 Draft');
  const tVoice = appendText(document, box, "Choose Antigravity's Voice");

  // 2. 数字开头动态模板（Plan 步骤条、Token 预算、工具启用/禁用、表格行数、Diff 行数、后台 Agent）
  const tStepsPlain = appendText(document, box, '4/4 steps');
  const tStepsMixed = appendText(document, box, '3/5 steps · 1 failed · 1 skipped');
  const tStepsDone = appendText(document, box, '2 of 4 steps done');
  const tRuleBudget = appendText(
    document,
    box,
    '2 rules exceeded the rules budget and were demoted from full inline content to a file-path pointer.',
  );
  const tItemBudget = appendText(
    document,
    box,
    '3 items in Skills exceeded the customization budget and were excluded from context.',
  );
  const tMcpToolsBudget = appendText(
    document,
    box,
    '5 tools in this MCP server (1,240 tokens) exceeded the customization budget and were excluded from context.',
  );
  const tToolsEnabled = appendText(document, box, '12 tools enabled');
  const tToolsDisabled = appendText(document, box, '1 tool disabled');
  const tRowsRange = appendText(document, box, '25 / 100 rows');
  const tDiffLines = appendText(document, box, '14 lines added, 3 lines removed');
  const tBgAgents = appendText(
    document,
    box,
    '2 agents are working quietly in the background. Anything that needs your input will show up here.',
  );

  // 3. 通用动态模板（Token 预算单句、括号步数、行号、插件/合集包、SSH、远程登录、精确名词白名单）
  const tRuleExceed = appendText(
    document,
    box,
    'Exceeded the rules token budget. Full rule content (4,200 tokens) was replaced with a lightweight file-path pointer in context.',
  );
  const tParenSteps = appendText(document, box, '(6 steps)');
  const tLineRange = appendText(document, box, 'Line 10 → 24');
  const tTurnNum = appendText(document, box, 'Turn 3');
  const tSshSignIn = appendText(document, box, "You're signing in on devbox-01. Your sign-in stays on that machine.");
  const tSeeMorePlugins = appendText(document, box, 'See 4 more plugins');
  const tLoadingSkills = appendText(document, box, 'Loading skills...');
  const tNoRemote = appendText(document, box, 'No remote workspaces');
  const tExpLower = appendText(document, box, 'Canvas Mode (experimental)');

  // 4. 属性动态规则（Plan 按钮、Conversation/Workspace 前缀、Header 栏、工具开关、配色、标签页）
  const planBtn = document.createElement('button');
  planBtn.setAttribute('aria-label', '4/4 steps. Show plan');
  planBtn.setAttribute('title', 'Review header');
  box.appendChild(planBtn);

  const planHideBtn = document.createElement('button');
  planHideBtn.setAttribute('aria-label', '2/5 steps · 1 failed. Hide plan');
  box.appendChild(planHideBtn);

  const convRow = document.createElement('a');
  convRow.setAttribute('aria-label', 'Conversation: Local ChatGPT Integration Control');
  box.appendChild(convRow);

  const toolToggle = document.createElement('button');
  toolToggle.setAttribute('aria-label', 'Disable search_web tool for github');
  box.appendChild(toolToggle);

  const tabBtn = document.createElement('button');
  tabBtn.setAttribute('aria-label', 'Terminal tab, Running');
  box.appendChild(tabBtn);

  const sideQBtn = document.createElement('button');
  sideQBtn.setAttribute('aria-label', 'Edit side question title: Why did build fail?');
  box.appendChild(sideQBtn);

  const editChatBtn = document.createElement('button');
  editChatBtn.setAttribute('aria-label', 'Edit Daily Sync in chat');
  box.appendChild(editChatBtn);

  const nameInput = document.createElement('input');
  nameInput.setAttribute('placeholder', 'Enter Workspace name...');
  box.appendChild(nameInput);

  // 5. 新增高风险用户/Agent 内容容器保护（绝不可被翻译）
  const protectedNodes = [
    ['step-plan-item', 'Settings'],
    ['session-live-thinking-body', 'Loading skills...'],
    ['ask-question-header-text', 'Move Conversation'],
    ['ask-question-option-text', 'Credentials'],
    ['context-provider-hover-card-title', 'Task Log'],
    ['context-provider-hover-card-description', 'Not running'],
    ['context-provider-hover-card-link', 'Open in Remote'],
    ['running-group-title', 'Review'],
    ['doc-row-title', 'History'],
    ['voice-picker-name', 'Preview'],
    ['plugin-detail-footer-author', 'Settings'],
    ['session-reaction-reactor-row', 'Agent'],
  ].map(([testId, text]) => {
    const el = document.createElement('div');
    el.setAttribute('data-testid', testId);
    const tn = appendText(document, el, text);
    box.appendChild(el);
    return { testId, text, tn };
  });

  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '2.37.0-test',
  });
  page.evaluate(script);

  // 校验静态词条
  assert.equal(tOpenNew.nodeValue, '打开此项目的新建对话界面');
  assert.equal(tRemoteAuto.nodeValue, '在对话中配置或修改远程自动化');
  assert.equal(tCreds.nodeValue, '凭据');
  assert.equal(tDraft.nodeValue, '1 个草稿');
  assert.equal(tVoice.nodeValue, '选择 Antigravity 语音');

  // 校验数字动态规则
  assert.equal(tStepsPlain.nodeValue, '4/4 步');
  assert.equal(tStepsMixed.nodeValue, '3/5 步 · 1 项失败 · 1 项已跳过');
  assert.equal(tStepsDone.nodeValue, '已完成 2 / 4 步');
  assert.equal(tRuleBudget.nodeValue, '2 条规则超出规则预算，已从完整内联内容降级为文件路径指针。');
  assert.equal(tItemBudget.nodeValue, 'Skills 中的 3 项超出自定义预算，已从上下文中排除。');
  assert.equal(tMcpToolsBudget.nodeValue, '此 MCP 服务器中的 5 个工具（1,240 tokens）超出自定义预算，已从上下文中排除。');
  assert.equal(tToolsEnabled.nodeValue, '已启用 12 个工具');
  assert.equal(tToolsDisabled.nodeValue, '已禁用 1 个工具');
  assert.equal(tRowsRange.nodeValue, '25 / 100 行');
  assert.equal(tDiffLines.nodeValue, '新增 14 行，删除 3 行');
  assert.equal(tBgAgents.nodeValue, '2 个 Agent 正在后台静默运行。需要您输入的内容将显示在这里。');

  // 校验通用动态规则
  assert.equal(
    tRuleExceed.nodeValue,
    '超出规则 Token 预算。完整规则内容（4,200 tokens）已替换为上下文中的轻量文件路径指针。',
  );
  assert.equal(tParenSteps.nodeValue, '（6 步）');
  assert.equal(tLineRange.nodeValue, '第 10 → 24 行');
  assert.equal(tTurnNum.nodeValue, '第 3 轮');
  assert.equal(tSshSignIn.nodeValue, '您正在 devbox-01 上登录，登录状态仅保留在该机器上。');
  assert.equal(tSeeMorePlugins.nodeValue, '再查看 4 项插件');
  assert.equal(tLoadingSkills.nodeValue, '正在加载技能…');
  assert.equal(tNoRemote.nodeValue, '暂无远程工作区');
  assert.equal(tExpLower.nodeValue, 'Canvas Mode（实验性）');

  // 校验属性动态规则
  assert.equal(planBtn.getAttribute('aria-label'), '4/4 步。展开计划');
  assert.equal(planBtn.getAttribute('title'), '审阅标题栏');
  assert.equal(planHideBtn.getAttribute('aria-label'), '2/5 步 · 1 项失败。隐藏计划');
  assert.equal(convRow.getAttribute('aria-label'), '对话：Local ChatGPT Integration Control');
  assert.equal(toolToggle.getAttribute('aria-label'), '禁用 github 的 search_web 工具');
  assert.equal(tabBtn.getAttribute('aria-label'), '终端标签页，运行中');
  assert.equal(sideQBtn.getAttribute('aria-label'), '编辑顺便提问标题：Why did build fail?');
  assert.equal(editChatBtn.getAttribute('aria-label'), '在对话中编辑 Daily Sync');
  assert.equal(nameInput.getAttribute('placeholder'), '输入工作区名称…');

  // 校验高风险容器保持原文不被汉化
  for (const item of protectedNodes) {
    assert.equal(item.tn.nodeValue, item.text, `高风险容器 [data-testid="${item.testId}"] 不应被汉化`);
  }

  // 校验卸载后 100% 完整还原
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(tOpenNew.nodeValue, 'Opens the New Conversation screen for this project');
  assert.equal(tStepsMixed.nodeValue, '3/5 steps · 1 failed · 1 skipped');
  assert.equal(planBtn.getAttribute('aria-label'), '4/4 steps. Show plan');
  assert.equal(planBtn.getAttribute('title'), 'Review header');
  assert.equal(convRow.getAttribute('aria-label'), 'Conversation: Local ChatGPT Integration Control');
  assert.equal(nameInput.getAttribute('placeholder'), 'Enter Workspace name...');
});

test('Antigravity 2.38.0 专项回归：模型档位前导空格保留、季节彩蛋与 2.38 新增词条/动态规则/防误译保护及 100% 还原', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { baseCount, dict } = loadI18nDictionary({ rootDir: ROOT });
  assert.ok(baseCount >= 4300, `基础词典应至少包含 4300 词条（实际 ${baseCount}）`);

  const box = document.createElement('div');
  elements.sidebar.appendChild(box);

  // 1. 真实 2.38.0 模型选择器按钮结构：Gemini 4 Neon + <span class="opacity-70"> High</span>
  const effortCases = [
    [' High', 'Gemini 4 Neon 高', ' 高'],
    [' Medium', 'Gemini 4 Neon 中', ' 中'],
    [' Low', 'Gemini 4 Neon 低', ' 低'],
    [' Extra', 'Gemini 4 Neon 超高', ' 超高'],
    [' Extra High', 'Gemini 4 Neon 超高', ' 超高'],
    [' Max', 'Gemini 4 Neon 最高', ' 最高'],
    [' High · 1M', 'Gemini 4 Neon 高 · 1M', ' 高 · 1M'],
  ];
  const modelButtons = effortCases.map(([rawEffort]) => {
    const btn = document.createElement('button');
    btn.setAttribute('data-testid', 'model-selector-trigger');
    btn.setAttribute('aria-label', `Select model, current: Gemini 4 Neon${rawEffort}`);
    const labelSpan = document.createElement('span');
    appendText(document, labelSpan, 'Gemini 4 Neon');
    const effortSpan = document.createElement('span');
    effortSpan.setAttribute('class', 'opacity-70');
    const effortNode = appendText(document, effortSpan, rawEffort);
    labelSpan.appendChild(effortSpan);
    btn.appendChild(labelSpan);
    box.appendChild(btn);
    return { btn, labelSpan, effortNode, rawEffort };
  });

  // 2. 兼容普通无空白纯字母与带两侧空白词条
  const plainHigh = appendText(document, box, 'High');
  const paddedSettings = appendText(document, box, '  Settings  ');

  // 3. 2.38.0 新增静态词条（季节彩蛋、实时浏览器、预存重置、API 密钥、受限模式、操控电脑权限、上下文窗口、语音反馈）
  const staticCases = [
    ['Hide snow', '隐藏雪效'],
    ['Hide Seasonal Touches', '隐藏季节彩蛋'],
    ['Seasonal touches', '季节彩蛋'],
    ['Small holiday details through Jan 1', '持续至 1 月 1 日的节日小细节'],
    ['Live browser', '实时浏览器'],
    ['Take control', '接管控制'],
    ['The browser was restarted. Pages that were open, text typed into them and sign-ins from before are gone.', '浏览器已重启。此前打开的页面、输入的文本及登录状态已清除。'],
    ['Approved Sites', '已批准的网站'],
    ['Browser File Downloads', '浏览器文件下载'],
    ['Select Chrome profile', '选择 Chrome 配置文件'],
    ['Agent sound playback blocked.', 'Agent 提示音播放已被阻止。'],
    ['Banked Resets', '预存重置次数'],
    ['Covered by Banked Resets', '支持预存重置'],
    ['Use 1 banked reset?', '是否使用 1 次预存重置？'],
    ['Gemini API Key', 'Gemini API 密钥'],
    ['Using your Gemini API key', '当前正在使用您的 Gemini API 密钥'],
    ['This project is in Restricted Mode', '此项目处于受限模式'],
    ['Stay restricted', '保持受限'],
    ['Computer use: app permissions', '操控电脑：应用权限'],
    ['Sensitive action confirmation', '敏感操作确认'],
    ['Context Window', '上下文窗口'],
    ['Instructions and tools', '指令与工具'],
    ['Free', '剩余空间'],
    ['Rate call', '评价本次通话'],
    ['Plugin panel is stopped.', '插件面板已停止。'],
    ['Hide name and email', '隐藏姓名和邮箱'],
    ['Same conversation each run', '每次运行复用同一对话'],
    ['Queued for delivery to the agent', '已排队，等待发送给 Agent'],
  ];
  const staticNodes = staticCases.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    box.appendChild(sp);
    return tn;
  });

  // 4. 2.38.0 新增动态规则（文本 + 属性）
  const dynCases = [
    ['2 banked resets available', '2 次预存重置可用'],
    ['3 banked resets', '3 次预存重置'],
    ['Use banked reset (2 left)', '使用预存重置（剩余 2 次）'],
    ['Changes take effect after restarting Antigravity.', '重启 Antigravity 后更改生效。'],
    ['Saved Gemini API key ending in ab12', '已保存尾号为 ab12 的 Gemini API 密钥'],
    ['Trust folders in demo-repo?', '是否信任 demo-repo 中的文件夹？'],
    ['Live browser view unavailable: disconnected', '实时浏览器视图不可用：disconnected'],
    ['Redeemed Weekly Reset! Gemini limits are back to 100%.', '已兑换 Weekly Reset！Gemini limits 已恢复至 100%。'],
  ];
  const dynNodes = dynCases.map(([raw]) => {
    const sp = document.createElement('span');
    const tn = appendText(document, sp, raw);
    box.appendChild(sp);
    return tn;
  });

  const holidayDismissBtn = document.createElement('button');
  holidayDismissBtn.setAttribute('aria-label', 'Hide Seasonal Touches');
  box.appendChild(holidayDismissBtn);

  const ctxBtn = document.createElement('button');
  ctxBtn.setAttribute('aria-label', 'Context window 42% full');
  box.appendChild(ctxBtn);

  const ctxCompactBtn = document.createElement('button');
  ctxCompactBtn.setAttribute('aria-label', 'Context window about 68% full, compacted since the last response');
  box.appendChild(ctxCompactBtn);

  const ctxBar = document.createElement('div');
  ctxBar.setAttribute('aria-label', '42% of the context window used');
  box.appendChild(ctxBar);

  const liveCanvas = document.createElement('canvas');
  liveCanvas.setAttribute('aria-label', 'Live tab of Research Agent');
  box.appendChild(liveCanvas);

  const appPermSelect = document.createElement('button');
  appPermSelect.setAttribute('aria-label', 'Permission for Finder');
  box.appendChild(appPermSelect);

  const muteAgentBtn = document.createElement('button');
  muteAgentBtn.setAttribute('aria-label', 'Mute Antigravity');
  box.appendChild(muteAgentBtn);

  const unmuteAgentBtn = document.createElement('button');
  unmuteAgentBtn.setAttribute('aria-label', 'Unmute Antigravity');
  box.appendChild(unmuteAgentBtn);

  // 5. 2.38.0 新增高风险内容容器保护（不可被翻译）
  const folderItem = document.createElement('li');
  folderItem.setAttribute('data-testid', 'workspace-trust-folder');
  const folderText = appendText(document, folderItem, 'Settings');
  box.appendChild(folderItem);

  const liveAddr = document.createElement('div');
  liveAddr.setAttribute('data-testid', 'live-browser-tab-address');
  const liveAddrText = appendText(document, liveAddr, 'Open');
  box.appendChild(liveAddr);

  const liveTab = document.createElement('button');
  liveTab.setAttribute('data-testid', 'live-browser-tab');
  const liveTabName = document.createElement('span');
  liveTabName.setAttribute('class', 'truncate font-medium');
  const liveTabText = appendText(document, liveTabName, 'Settings');
  liveTab.appendChild(liveTabName);
  box.appendChild(liveTab);

  const autoCmd = document.createElement('code');
  autoCmd.setAttribute('data-testid', 'automation-command-text');
  const autoCmdText = appendText(document, autoCmd, 'Open');
  box.appendChild(autoCmd);

  const css = buildThemeCss({ rootDir: ROOT });
  const script = buildInjectScript(css, {
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '2.38.0-test',
  });
  page.evaluate(script);

  // 校验模型档位前导空格不粘连
  effortCases.forEach(([, expectedFull, expectedEffort], idx) => {
    const item = modelButtons[idx];
    assert.equal(item.effortNode.nodeValue, expectedEffort);
    assert.equal(item.labelSpan.textContent, expectedFull);
  });
  assert.equal(plainHigh.nodeValue, '高');
  assert.equal(paddedSettings.nodeValue, '  系统设置  ');

  // 校验 2.38.0 静态词条与动态规则
  staticCases.forEach(([, expected], idx) => {
    assert.equal(staticNodes[idx].nodeValue, expected);
  });
  dynCases.forEach(([, expected], idx) => {
    assert.equal(dynNodes[idx].nodeValue, expected);
  });
  assert.equal(holidayDismissBtn.getAttribute('aria-label'), '隐藏季节彩蛋');
  assert.equal(ctxBtn.getAttribute('aria-label'), '上下文窗口已占用 42%');
  assert.equal(ctxCompactBtn.getAttribute('aria-label'), '上下文窗口约占用 68%（自上次回复后已压缩）');
  assert.equal(ctxBar.getAttribute('aria-label'), '上下文窗口已使用 42%');
  assert.equal(liveCanvas.getAttribute('aria-label'), 'Research Agent 的实时标签页');
  assert.equal(appPermSelect.getAttribute('aria-label'), 'Finder 的权限');
  assert.equal(muteAgentBtn.getAttribute('aria-label'), '静音 Antigravity');
  assert.equal(unmuteAgentBtn.getAttribute('aria-label'), '取消静音 Antigravity');

  // 校验高风险容器保持原文
  assert.equal(folderText.nodeValue, 'Settings');
  assert.equal(liveAddrText.nodeValue, 'Open');
  assert.equal(liveTabText.nodeValue, 'Settings');
  assert.equal(autoCmdText.nodeValue, 'Open');

  // 校验卸载后 100% 完整还原（包含前导空格）
  page.evaluate(REMOVE_EXPRESSION);
  effortCases.forEach(([rawEffort], idx) => {
    const item = modelButtons[idx];
    assert.equal(item.effortNode.nodeValue, rawEffort);
    assert.equal(item.labelSpan.textContent, `Gemini 4 Neon${rawEffort}`);
  });
  assert.equal(plainHigh.nodeValue, 'High');
  assert.equal(paddedSettings.nodeValue, '  Settings  ');
  assert.equal(staticNodes[0].nodeValue, 'Hide snow');
  assert.equal(dynNodes[0].nodeValue, '2 banked resets available');
  assert.equal(holidayDismissBtn.getAttribute('aria-label'), 'Hide Seasonal Touches');
  assert.equal(ctxBtn.getAttribute('aria-label'), 'Context window 42% full');
  assert.equal(muteAgentBtn.getAttribute('aria-label'), 'Mute Antigravity');
});

test('审计回归：保护区双向迁移（移出可译、移入自动还原）、contenteditable 切换与首字母分桶动态规则一致性', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const { dict } = loadI18nDictionary({ rootDir: ROOT });
  const page = createMockAntigravityPage({ light: true });
  const { document, elements } = page;
  const { stage } = elements;

  const codeBox = document.createElement('code');
  const movingOutSpan = document.createElement('span');
  const txtMovingOut = document.createTextNode('Settings');
  movingOutSpan.appendChild(txtMovingOut);
  codeBox.appendChild(movingOutSpan);
  stage.appendChild(codeBox);

  const normalBox = document.createElement('div');
  const movingInSpan = document.createElement('span');
  const txtMovingIn = document.createTextNode('New Conversation');
  movingInSpan.appendChild(txtMovingIn);
  normalBox.appendChild(movingInSpan);
  stage.appendChild(normalBox);

  const editableHost = document.createElement('div');
  editableHost.setAttribute('contenteditable', 'false');
  const txtEditable = document.createTextNode('Settings');
  editableHost.appendChild(txtEditable);
  stage.appendChild(editableHost);

  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: true,
    i18nDict: dict,
    version: '0.1.0',
  });
  page.evaluate(script);
  const i18nObs = page.observers.find((o) => o.connected && o.options?.characterData);
  assert.ok(i18nObs, '应存在已连接的汉化 MutationObserver');

  // 初始态：code 内保持原文，普通容器与非编辑容器已翻译
  assert.equal(txtMovingOut.nodeValue, 'Settings');
  assert.equal(txtMovingIn.nodeValue, '新建对话');
  assert.equal(txtEditable.nodeValue, '系统设置');

  // 1. 节点从 <code> 移出至普通容器：先前保护态不得被永久缓存锁死，应立刻翻译
  normalBox.appendChild(movingOutSpan);
  i18nObs.cb([{ type: 'childList', target: normalBox, addedNodes: [movingOutSpan] }]);
  assert.equal(txtMovingOut.nodeValue, '系统设置', '移出保护区后的节点应能正常翻译');

  // 2. 已译节点移入 <code> 保护区：应自动安全还原为原文
  codeBox.appendChild(movingInSpan);
  i18nObs.cb([{ type: 'childList', target: codeBox, addedNodes: [movingInSpan] }]);
  assert.equal(txtMovingIn.nodeValue, 'New Conversation', '移入保护区的已译节点应自动还原原文');

  // 3. 容器动态切换为 contenteditable="true" 时自动还原，切回 false 时恢复翻译
  editableHost.setAttribute('contenteditable', 'true');
  i18nObs.cb([{ type: 'attributes', target: editableHost, attributeName: 'contenteditable' }]);
  assert.equal(txtEditable.nodeValue, 'Settings', '切入 contenteditable="true" 时应还原原文');

  editableHost.setAttribute('contenteditable', 'false');
  i18nObs.cb([{ type: 'attributes', target: editableHost, attributeName: 'contenteditable' }]);
  assert.equal(txtEditable.nodeValue, '系统设置', '退出 contenteditable 后应重新翻译');

  // 3b. contenteditable="plaintext-only" 必须受保护，且编辑区中宿主显式写入旧译文后绝不被误还原
  const plainHost = document.createElement('div');
  plainHost.setAttribute('contenteditable', 'plaintext-only');
  const txtPlain = document.createTextNode('Settings');
  plainHost.appendChild(txtPlain);
  stage.appendChild(plainHost);
  i18nObs.cb([{ type: 'childList', target: stage, addedNodes: [plainHost] }]);
  assert.equal(txtPlain.nodeValue, 'Settings', 'contenteditable="plaintext-only" 内正文不得被汉化改写');

  editableHost.setAttribute('contenteditable', 'plaintext-only');
  // 模拟用户/宿主在可编辑区显式写入与旧译文同值的文本，触发 characterData 后应放弃翻译器所有权
  txtEditable.nodeValue = '系统设置';
  i18nObs.cb([{ type: 'characterData', target: txtEditable }]);
  assert.equal(txtEditable.nodeValue, '系统设置', '编辑区宿主显式写入的同值中文不得被误还原为英文');
  i18nObs.cb([{ type: 'attributes', target: editableHost, attributeName: 'contenteditable' }]);
  assert.equal(txtEditable.nodeValue, '系统设置', '放弃所有权后即使再次同步也不得覆盖用户编辑内容');

  // 3c. 同批移入保护区 + 宿主显式写入同值文本时，不得抢先还原覆盖宿主值；父容器切入编辑态后普通子元素属性应还原
  const sameBatchSpan = document.createElement('span');
  const txtSameBatch = document.createTextNode('New Conversation');
  sameBatchSpan.appendChild(txtSameBatch);
  normalBox.appendChild(sameBatchSpan);
  i18nObs.cb([{ type: 'childList', target: normalBox, addedNodes: [sameBatchSpan] }]);
  assert.equal(txtSameBatch.nodeValue, '新建对话');
  codeBox.appendChild(sameBatchSpan);
  txtSameBatch.nodeValue = '新建对话';
  i18nObs.cb([
    { type: 'childList', target: codeBox, addedNodes: [sameBatchSpan] },
    { type: 'characterData', target: txtSameBatch },
  ]);
  assert.equal(txtSameBatch.nodeValue, '新建对话', '同批移入保护区且宿主显式写入同值时不得覆盖宿主值');

  const editParent = document.createElement('div');
  const editChild = document.createElement('span');
  editChild.setAttribute('title', 'Settings');
  editParent.appendChild(editChild);
  normalBox.appendChild(editParent);
  i18nObs.cb([{ type: 'childList', target: normalBox, addedNodes: [editParent] }]);
  assert.equal(editChild.getAttribute('title'), '系统设置');
  editParent.setAttribute('contenteditable', 'true');
  editChild.isContentEditable = true;
  i18nObs.cb([{ type: 'attributes', target: editParent, attributeName: 'contenteditable' }]);
  assert.equal(editChild.getAttribute('title'), 'Settings', '切入编辑态后继承 isContentEditable 的普通子元素属性应还原');

  // 3d. 深嵌套保护子树迭代还原不栈溢出
  let deepRoot = document.createElement('div');
  let cursor = deepRoot;
  for (let d = 0; d < 2500; d++) {
    const next = document.createElement('div');
    cursor.appendChild(next);
    cursor = next;
  }
  const deepLeaf = document.createTextNode('Settings');
  cursor.appendChild(deepLeaf);
  codeBox.appendChild(deepRoot);
  assert.doesNotThrow(() => {
    i18nObs.cb([{ type: 'childList', target: codeBox, addedNodes: [deepRoot] }]);
  }, '2500 层深嵌套保护子树还原不应触发 RangeError 栈溢出');

  // 4. 卸载后全部无损还原
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(txtMovingOut.nodeValue, 'Settings');
  assert.equal(txtMovingIn.nodeValue, 'New Conversation');
  assert.equal(txtEditable.nodeValue, '系统设置');
});

test('Antigravity 2.42.0 专项回归：静态词条、动态文案、防误译与完整还原', () => {
  const page = createMockAntigravityPage({ light: true });
  const { document } = page;
  const { dict } = loadI18nDictionary({ rootDir: ROOT });
  const stage = document.createElement('section');
  document.body.appendChild(stage);

  const textCases = [
    ['Scroll to Top', '返回顶部'],
    ['10-digit pairing code', '10 位配对码'],
    ['5-hour usage limit reached', '已达到 5 小时用量上限'],
    ['About thinking effort', '关于思考强度'],
    ['Add automation', '添加自动化任务'],
    ['Pair a new device', '配对新设备'],
    ['Creating workspace…', '正在创建工作区…'],
    ['Conversation Link', '对话链接'],
    ['Just now', '刚刚'],
    ['Show 2 More', '显示其余 2 项'],
    ['Show 1 More', '显示其余 1 项'],
    ['Show 3 more...', '再显示 3 项…'],
    ['  1mo\t', '  1 个月前\t'],
    ['12mo', '12 个月前'],
    ['2 mo ago', '2 个月前'],
    ['1 account', '1 个账号'],
    ['2 accounts', '2 个账号'],
    ['1 app', '1 个应用'],
    ['2 apps', '2 个应用'],
    ['1 cookie', '1 个 Cookie'],
    ['2 cookies', '2 个 Cookie'],
    ['1 Conflict', '1 处冲突'],
    ['2 conflicts', '2 处冲突'],
    ['1 file changed', '1 个文件变更'],
    ['2 files changed', '2 个文件变更'],
    ['3 subagents', '3 个子 Agent'],
    ['(1 subagent)', '（1 个子 Agent）'],
    ['1 token', '1 个 Token'],
    ['1,240 tokens', '1,240 个 Token'],
    ['(1,240 tokens)', '（1,240 个 Token）'],
    ['2 images', '2 张图片'],
    ['2 items selected', '已选择 2 项'],
    ['2 references', '2 个引用'],
    ['2 questions', '2 个问题'],
    ['2 text resources', '2 项文本资源'],
    ['2 lines added', '新增 2 行'],
    ['2 lines removed', '删除 2 行'],
    ['2 plugins', '2 个插件'],
    ['now', '刚刚', 'time'],
    ['Now', '刚刚', 'time'],
    ['now', 'now'],
    ['Now', 'Now'],
    ['now playing', 'now playing'],
    ['demo', 'demo'],
    ['1model', '1model'],
    ['1mo-old', '1mo-old'],
    ['12MO', '12MO'],
    ['Show 2 More rows today', 'Show 2 More rows today'],
    ['MCP', 'MCP'],
    ['OAuth', 'OAuth'],
    ['Gemini Enterprise', 'Gemini Enterprise'],
    ['Add automation', 'Add automation', 'code'],
    ['Show 2 More', 'Show 2 More', 'pre'],
    ['1mo', '1mo', 'code'],
  ];
  const textNodes = textCases.map(([original, expected, tag = 'span']) => {
    const element = document.createElement(tag);
    stage.appendChild(element);
    return { node: appendText(document, element, original), original, expected };
  });
  const userMessage = document.createElement('div');
  userMessage.setAttribute('data-testid', 'user-message-content');
  stage.appendChild(userMessage);
  const quotedTime = document.createElement('time');
  userMessage.appendChild(quotedTime);
  textNodes.push({ node: appendText(document, quotedTime, 'now'), original: 'now', expected: 'now' });

  const button = document.createElement('button');
  button.setAttribute('aria-label', '  Show 2 More  ');
  button.setAttribute('title', 'Scroll to Top');
  stage.appendChild(button);
  const timestamp = document.createElement('time');
  timestamp.setAttribute('title', 'now');
  stage.appendChild(timestamp);

  page.evaluate(buildInjectScript('body {}', { i18n: true, i18nDict: dict, version: '2.42.0' }));
  for (const { node, original, expected } of textNodes) {
    assert.equal(node.nodeValue, expected, original);
  }
  assert.equal(button.getAttribute('aria-label'), '显示其余 2 项');
  assert.equal(button.getAttribute('title'), '返回顶部');
  assert.equal(timestamp.getAttribute('title'), '刚刚');

  page.evaluate(REMOVE_EXPRESSION);
  for (const { node, original } of textNodes) {
    assert.equal(node.nodeValue, original, `还原 ${original}`);
  }
  assert.equal(button.getAttribute('aria-label'), '  Show 2 More  ');
  assert.equal(button.getAttribute('title'), 'Scroll to Top');
  assert.equal(timestamp.getAttribute('title'), 'now');
});
