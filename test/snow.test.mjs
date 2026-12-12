import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { buildThemeCss, loadThemeAssets } from '../src/assets.js';
import { REMOVE_EXPRESSION, buildFastPaintScript, buildInjectScript } from '../src/cdp.js';
import { buildPluginPanelHtml, buildSidecarEntrySource } from '../src/plugin.js';
import { parseCliArgs } from '../src/runner.js';
import { buildWatchDaemonArgs, normalizeInstallOptions } from '../src/service.js';
import { createSnowController } from '../src/snow.js';
import { computePayloadFingerprint } from '../src/watch.js';
import { MockElement, createMockAntigravityPage } from './helpers/mock-dom.mjs';

const ROOT = new URL('../', import.meta.url);

// 记录实际绘制的圆心和半径，用可控时钟验证节流和后台释放，无需真实等待。
function createSnowHarness({ reducedMotion = false, focused = true, width = 1440 } = {}) {
  const frames = [];
  const raf = new Map();
  const timers = new Map();
  const observers = [];
  let now = 0;
  let nextId = 1;

  function eventBus() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ type });
      },
    };
  }

  class Observer {
    targets = new Set();
    constructor(cb) {
      this.cb = cb;
      observers.push(this);
    }
    observe(el) { this.targets.add(el); }
    unobserve(el) { this.targets.delete(el); }
    disconnect() { this.targets.clear(); }
  }
  class ResizeObserver extends Observer {}
  class IntersectionObserver extends Observer {}

  const gradients = [];
  const ctx = {
    setTransform(a, b, c, d, e, f) {
      this.scale = a;
      this.offsetX = e;
      this.offsetY = f;
    },
    clearRect() { frames.push([]); },
    createRadialGradient() {
      const gradient = { stops: [], addColorStop(offset, color) { this.stops.push([offset, color]); } };
      gradients.push(gradient);
      return gradient;
    },
    beginPath() {},
    arc(x, y, radius) {
      const dpr = this.canvas.width / rect.width;
      this.circle = {
        x: (x * this.scale + this.offsetX) / dpr,
        y: (y * this.scale + this.offsetY) / dpr,
        radius: radius * this.scale / dpr,
      };
    },
    fill() { frames.at(-1).push({ ...this.circle, alpha: this.globalAlpha, stops: this.fillStyle.stops }); },
  };

  function element(tag, attrs) {
    const el = Object.assign(new MockElement(tag, attrs), eventBus(), { style: {} });
    if (tag === 'canvas') el.getContext = () => Object.assign(ctx, { canvas: el });
    return el;
  }

  const html = element('html');
  const body = element('body', { class: 'theme-light' });
  const stage = element('div', { 'data-dxl-stage': 'conversation' });
  const composer = element('div', { id: 'antigravity.agentSidePanelInputBox' });
  const editor = element('textarea', { contenteditable: 'true' });
  html.appendChild(body);
  body.appendChild(stage);
  stage.appendChild(composer);
  composer.appendChild(editor);
  const rect = { left: 232, top: 32, width, height: 900 };
  stage.getBoundingClientRect = () => ({ ...rect, right: rect.left + rect.width });

  function track(left, width) {
    const el = element('div', { 'data-dxl-reading-track': 'true' });
    el.getBoundingClientRect = () => ({ left: rect.left + left, width, right: rect.left + left + width, height: 100 });
    stage.appendChild(el);
    return el;
  }

  const document = {
    ...eventBus(), body, documentElement: html, hidden: false,
    hasFocus: () => focused,
    createElement: element,
    getElementById: (id) => id === composer.id ? composer : null,
    querySelector: (sel) => html.querySelector(sel),
    querySelectorAll: (sel) => html.querySelectorAll(sel),
  };
  const motion = { ...eventBus(), matches: reducedMotion };
  const window = {
    ...eventBus(), document, devicePixelRatio: 2,
    matchMedia: (query) => {
      assert.equal(query, '(prefers-reduced-motion: reduce)');
      return motion;
    },
    requestAnimationFrame(cb) {
      raf.set(nextId, cb);
      return nextId++;
    },
    cancelAnimationFrame(id) { raf.delete(id); },
  };
  const sandbox = vm.createContext({
    window, document, ResizeObserver, IntersectionObserver,
    performance: { now: () => now },
    requestAnimationFrame: window.requestAnimationFrame,
    cancelAnimationFrame: window.cancelAnimationFrame,
    setTimeout(cb, ms) {
      timers.set(nextId, { cb, at: now + ms });
      return nextId++;
    },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext('let seed = 42; Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647', sandbox);
  const factory = vm.runInContext(`(${createSnowController.toString()})`, sandbox);

  function advance(ms) {
    now += ms;
    for (const [id, { cb, at }] of timers) {
      if (at <= now) {
        timers.delete(id);
        cb();
      }
    }
    const callbacks = [...raf.values()];
    raf.clear();
    for (const cb of callbacks) cb(now);
  }

  function resize(target = stage) {
    const ro = observers.find((o) => o instanceof ResizeObserver && o.targets.has(target));
    assert.ok(ro, '舞台及阅读轨道应随尺寸变化自动更新');
    ro.cb([{ target }]);
  }

  function intersect(isIntersecting) {
    const io = observers.find((o) => o instanceof IntersectionObserver && o.targets.has(stage));
    io.cb([{ target: stage, isIntersecting }]);
  }

  function assertClean() {
    assert.equal(document.querySelectorAll('canvas[data-dxl-snow]').length, 0);
    assert.equal(raf.size, 0);
    assert.equal(timers.size, 0);
    for (const o of observers) assert.equal(o.targets.size, 0);
    for (const target of [window, document, motion, stage, composer, editor]) {
      for (const [type, handlers] of target.listeners) assert.equal(handlers.size, 0, type);
    }
  }

  return {
    factory, stage, rect, track, editor, composer, document, window, motion, frames, raf, timers,
    advance, resize, intersect, assertClean, gradients, ResizeObserver, IntersectionObserver,
    canvas: () => stage.querySelector('canvas[data-dxl-snow="stage"]'),
  };
}

test('零闭包注入只挂载一张舞台画布，深色、重挂和销毁后无残留', () => {
  const h = createSnowHarness();
  const ctrl = h.factory();
  ctrl.sync({ stageEl: h.stage });
  assert.equal(h.document.querySelectorAll('canvas').length, 1);
  const first = h.canvas();
  assert.equal(first.parentElement, h.stage);
  assert.equal(first.style.pointerEvents, 'none');
  assert.equal(first.getAttribute('aria-hidden'), 'true');
  assert.equal(ctrl.isHealthy(), true);
  assert.equal(ctrl.isRunning(), true);
  first.remove();
  assert.equal(ctrl.isHealthy(), false);
  ctrl.sync();
  assert.ok(h.canvas() && h.canvas() !== first);
  assert.equal(ctrl.isHealthy(), true);

  h.window.dispatch('blur');
  h.document.body.className = 'theme-dark';
  ctrl.sync({ stageEl: h.stage });
  assert.equal(ctrl.isRunning(), false);
  h.assertClean();
  h.document.body.className = 'theme-light';
  ctrl.sync();
  assert.equal(ctrl.isRunning(), true);
  h.intersect(false);
  assert.equal(h.timers.size, 1);
  ctrl.destroy();
  ctrl.destroy();
  ctrl.sync();
  h.advance(4000);
  h.assertClean();
});

test('不读取编辑器内容，不监听输入、组合输入或鼠标事件', () => {
  const h = createSnowHarness();
  for (const key of ['textContent', 'value']) {
    Object.defineProperty(h.editor, key, { get() { assert.fail('不得读取编辑器内容'); } });
  }
  const ctrl = h.factory();
  ctrl.sync();
  h.advance(50);
  for (const el of [h.document, h.window, h.stage, h.composer, h.editor, h.canvas()]) {
    for (const type of el.listeners.keys()) assert.doesNotMatch(type, /input|composition|mouse|pointer|touch|key/i);
  }
  h.composer.remove();
  assert.equal(ctrl.isHealthy(), true);
  ctrl.destroy();
  h.assertClean();
});

function assertInBounds(frames, left, right) {
  assert.ok(frames.some((frame) => frame.length > 0));
  for (const frame of frames) {
    for (const { x, radius } of frame) {
      assert.ok(x - radius >= left && x + radius <= right, `雪点 ${x} ± ${radius} 越出 [${left}, ${right}]`);
    }
  }
}

test('无轨道时仅绘在右侧 28%，两种柔边微粒、DPR 和节流符合预算', () => {
  const h = createSnowHarness();
  const ctrl = h.factory();
  ctrl.sync();
  assert.equal(h.canvas().width, 1440 * 1.5);
  assert.equal(h.canvas().height, 900 * 1.5);
  h.advance(50);
  const first = h.frames.at(-1);
  assert.ok(first.length >= 24 && first.length <= 38);
  assert.equal(new Set(first.map((f) => JSON.stringify(f.stops))).size, 2);
  for (const { radius, alpha, stops } of first) {
    assert.ok(radius >= 1 && radius <= 3.5 && alpha > 0 && alpha <= 0.52);
    assert.match(stops[0][1], /^rgba\(255,253,249,/);
    assert.match(stops.at(-1)[1], /^rgba\(168,186,220,0\)$/);
  }
  const count = h.frames.length;
  h.advance(40);
  assert.equal(h.frames.length, count);
  h.advance(10);
  assert.equal(h.frames.length, count + 1);
  assert.equal(h.gradients.length, 2, '两种柔晕应跨帧复用');
  const next = h.frames.at(-1);
  for (const [i, flake] of first.entries()) {
    if (flake.y > 890) continue;
    const dy = next[i].y - flake.y;
    assert.ok(dy >= 0.5 && dy <= 1.1);
  }
  assertInBounds(h.frames, 1440 * 0.72, 1440);
  ctrl.destroy();
});

test('以最右轨道为界，位置改变、缩窄和移除后重新计算安全区', () => {
  const h = createSnowHarness();
  h.track(50, 750);
  const rightmost = h.track(240, 900);
  const ctrl = h.factory();
  ctrl.sync();
  for (let i = 0; i < 160; i++) h.advance(50);
  assertInBounds(h.frames, 1140, 1440);
  const count = h.frames.at(-1).length;
  h.frames.length = 0;
  rightmost.getBoundingClientRect = () => ({ left: h.rect.left + 390, width: 900 });
  ctrl.sync();
  h.advance(50);
  assertInBounds(h.frames, 1290, 1440);
  assert.ok(h.frames.at(-1).length < count);
  rightmost.remove();
  ctrl.sync();
  h.advance(50);
  assert.ok(h.frames.at(-1).some(({ x }) => x < 1000), '轨道移除后应能使用新增留白');
  ctrl.destroy();
});

test('舞台不足 680px 或留白不足 140px 时清空停帧，拉宽后自动恢复', () => {
  const h = createSnowHarness({ width: 679 });
  const ctrl = h.factory();
  ctrl.sync();
  function assertSilent() {
    assert.equal(ctrl.isRunning(), false);
    assert.equal(h.raf.size, 0);
    assert.equal(h.canvas().width, 0);
    const count = h.frames.length;
    h.advance(100);
    assert.equal(h.frames.length, count);
  }
  assertSilent();
  assert.equal(h.frames.flat().length, 0);
  h.rect.width = 680;
  h.resize();
  h.advance(50);
  assert.equal(ctrl.isRunning(), true);
  assertInBounds(h.frames, 680 * 0.72, 680);
  const track = h.track(40, 501);
  ctrl.sync();
  assertSilent();
  track.getBoundingClientRect = () => ({ right: h.rect.left + 540, width: 500 });
  h.resize(track);
  h.advance(50);
  assert.equal(ctrl.isRunning(), true);
  assertInBounds([h.frames.at(-1)], 540, 680);
  h.rect.width = 679;
  h.resize();
  assertSilent();
  ctrl.destroy();
  h.assertClean();
});

for (const reason of ['blur', 'hidden', 'intersection']) {
  test(`${reason} 立即停帧，3 秒后释放像素，后台同步不重分配`, () => {
    const h = createSnowHarness();
    const ctrl = h.factory();
    ctrl.sync();
    const canvas = h.canvas();
    function pause(value) {
      if (reason === 'blur') h.window.dispatch(value ? 'blur' : 'focus');
      if (reason === 'intersection') h.intersect(!value);
      if (reason === 'hidden') {
        h.document.hidden = value;
        h.document.dispatch('visibilitychange');
      }
    }
    pause(true);
    assert.equal(ctrl.isRunning(), false);
    assert.equal(h.raf.size, 0);
    h.advance(2999);
    assert.ok(canvas.width > 0);
    ctrl.sync();
    h.advance(1);
    assert.deepEqual([canvas.width, canvas.height], [0, 0]);
    ctrl.sync();
    h.resize();
    assert.equal(canvas.width, 0);
    pause(false);
    assert.equal(canvas.width, 2160);
    assert.equal(ctrl.isRunning(), true);
    pause(true);
    pause(false);
    assert.equal(h.timers.size, 0);
    ctrl.destroy();
    h.assertClean();
  });
}

test('失焦期间分屏立即清空，拉宽后等聚焦才重新分配', () => {
  const h = createSnowHarness();
  const ctrl = h.factory();
  ctrl.sync();
  h.advance(50);
  h.window.dispatch('blur');
  h.rect.width = 600;
  h.resize();
  assert.equal(h.canvas().width, 0);
  assert.equal(h.timers.size, 0);
  h.rect.width = 1200;
  h.resize();
  assert.equal(h.canvas().width, 0);
  h.window.dispatch('focus');
  assert.equal(h.canvas().width, 1800);
  ctrl.destroy();
  h.assertClean();
});

test('失焦启动、可见性与自定义释放延时相互独立', () => {
  const h = createSnowHarness({ focused: false });
  const ctrl = h.factory({ hiddenReleaseMs: 30 });
  ctrl.sync();
  assert.equal(ctrl.isRunning(), false);
  h.window.dispatch('focus');
  assert.equal(ctrl.isRunning(), true);
  h.window.dispatch('blur');
  h.intersect(false);
  h.window.dispatch('focus');
  assert.equal(ctrl.isRunning(), false);
  h.advance(30);
  assert.equal(h.canvas().width, 0);
  h.intersect(true);
  assert.equal(ctrl.isRunning(), true);
  ctrl.destroy();
  h.assertClean();
});

test('减少动态效果偏好初始和运行时均静默，关闭偏好后恢复', () => {
  const h = createSnowHarness({ reducedMotion: true });
  const ctrl = h.factory();
  ctrl.sync();
  assert.equal(ctrl.isRunning(), false);
  assert.equal(h.frames.flat().length, 0);
  h.motion.matches = false;
  h.motion.dispatch('change');
  h.advance(50);
  assert.equal(ctrl.isRunning(), true);
  assert.ok(h.frames.at(-1).length > 0);
  h.motion.matches = true;
  h.motion.dispatch('change');
  assert.equal(ctrl.isRunning(), false);
  assert.equal(h.canvas().width, 0);
  ctrl.sync();
  assert.equal(h.raf.size, 0);
  ctrl.destroy();
  h.assertClean();
});

test('--no-snow 重注入时取消正在运行的帧、观察器和事件监听', () => {
  const h = createSnowHarness();
  const { window, document, elements, evaluate } = createMockAntigravityPage({ light: true });
  Object.assign(window, h.window, { document, ResizeObserver: h.ResizeObserver, IntersectionObserver: h.IntersectionObserver });
  evaluate(`
    requestAnimationFrame = window.requestAnimationFrame;
    cancelAnimationFrame = window.cancelAnimationFrame;
    globalThis.ResizeObserver = window.ResizeObserver;
    globalThis.IntersectionObserver = window.IntersectionObserver;
  `);
  document.addEventListener = h.document.addEventListener;
  document.removeEventListener = h.document.removeEventListener;
  const create = document.createElement.bind(document);
  document.createElement = (tag) => tag === 'canvas' ? h.document.createElement(tag) : create(tag);
  elements.stage.getBoundingClientRect = h.stage.getBoundingClientRect;
  for (const track of [elements.userTrack, elements.replyTrack, elements.composerTrack]) {
    track.getBoundingClientRect = () => ({ right: h.rect.left + 1040, width: 768 });
  }

  const options = { avatar: false, i18n: false };
  evaluate(buildInjectScript('body {}', options));
  h.advance(50);
  assert.ok(h.frames.at(-1).length > 0);
  assert.equal(h.raf.size, 1);
  const canvas = document.querySelector('canvas[data-dxl-snow]');
  evaluate(buildInjectScript('body {}', { ...options, snow: false }));
  assert.equal(canvas.width, 0);
  assert.equal(canvas.isConnected, false);
  assert.equal(document.querySelectorAll('canvas[data-dxl-snow]').length, 0);
  h.assertClean();
  evaluate(REMOVE_EXPRESSION);
});

test('buildInjectScript、--no-snow、CSS 作用域、缓存指纹、Sidecar 面板与 REMOVE_EXPRESSION 闭环一致', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT, assets });

  // CSS 作用域校验：仅在浅色且未禁用雪效时隐藏 2.38 原版冷冰彩蛋，且不得对裸 [data-dxl-snow] 设置 display:none 误伤 <html>
  assert.ok(
    css.includes('html:not([data-dxl-snow="off"]) body.theme-light [data-testid="holiday-snow-overlay"]') &&
      css.includes('html:not([data-dxl-snow="off"]) body.theme-light [data-testid="holiday-frost-overlay"]'),
    'theme.css 应在浅色且未 --no-snow 时隐藏官方冷蓝雪霜',
  );
  assert.ok(!/(^|[\s,}])\[data-dxl-snow\]\s*\{/m.test(css), 'CSS 不得用无标签限定的 [data-dxl-snow] 规则以免隐藏 html[data-dxl-snow="off"]');

  assert.doesNotMatch(css, /canvas\[data-dxl-snow="(?:stage-fore|composer|frost)"\]/);
  assert.match(css, /canvas\[data-dxl-snow="stage"\]\s*\{[^}]*z-index:\s*-1/);
  assert.match(css, /canvas\[data-dxl-snow\]\s*\{[^}]*pointer-events:\s*none/);

  // 1. 默认 snow: true 注入（补齐真实浏览器 querySelectorAll 匹配 documentElement 语义）
  const page = createMockAntigravityPage({ light: true });
  let htmlRemoveCalls = 0;
  const origHtmlRemove = page.elements.docEl.remove.bind(page.elements.docEl);
  page.elements.docEl.remove = () => {
    htmlRemoveCalls += 1;
    origHtmlRemove();
  };
  const origDocQsa = page.document.querySelectorAll.bind(page.document);
  page.document.querySelectorAll = (sel) =>
    page.elements.docEl.matches(sel) ? [page.elements.docEl, ...origDocQsa(sel)] : origDocQsa(sel);
  const origDocQs = page.document.querySelector.bind(page.document);
  page.document.querySelector = (sel) => (page.elements.docEl.matches(sel) ? page.elements.docEl : origDocQs(sel));

  const scriptWithSnow = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    version: '0.1.0',
  });
  const resOn = page.evaluate(scriptWithSnow);
  assert.equal(resOn.injected, true);
  assert.equal(resOn.hasSnow, true);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);
  assert.ok(page.document.querySelector('canvas[data-dxl-snow="stage"]'));
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow]').length, 1);

  // 2. --no-snow (snow: false) 重注入应关闭并清理所有雪花 Canvas，绝不删除 <html> 根节点
  const scriptNoSnow = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    snow: false,
    version: '0.1.0',
  });
  assert.ok(!scriptNoSnow.includes('function createSnowController'), '--no-snow 时不应内联雪效引擎源码');
  const resOff = page.evaluate(scriptNoSnow);
  assert.equal(resOff.hasSnow, false);
  assert.equal(htmlRemoveCalls, 0, '--no-snow 绝不得调用 html.remove()');
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), 'off');
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow]').length, 0);

  // 3. 重新注入开启雪效，并验证 data-browser-hole 属性变更能动态卸下/恢复舞台雪效
  page.evaluate(scriptWithSnow);
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow]').length, 1);
  const activeObs = page.observers.find((o) => o.connected);
  assert.ok(activeObs, '应存在已连接的 MutationObserver');
  const holeHost = page.document.createElement('div');
  page.elements.stage.appendChild(holeHost);
  holeHost.setAttribute('data-browser-hole', 'true');
  activeObs.cb([{ type: 'attributes', target: holeHost, attributeName: 'data-browser-hole' }]);
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow="stage"]').length, 0, '内置浏览器打孔开启后应卸载舞台雪效');
  holeHost.removeAttribute('data-browser-hole');
  activeObs.cb([{ type: 'attributes', target: holeHost, attributeName: 'data-browser-hole' }]);
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow="stage"]').length, 1, '打孔关闭后应自动恢复舞台雪效');

  // 4. 执行 REMOVE_EXPRESSION 彻底无残留且不删除 <html>
  const removed = page.evaluate(REMOVE_EXPRESSION);
  assert.equal(removed.removed, true);
  assert.equal(removed.removedSnow, 1);
  assert.equal(htmlRemoveCalls, 0, 'REMOVE_EXPRESSION 绝不得删除 <html>');
  assert.equal(page.document.querySelectorAll('[data-dxl-snow]').length, 0);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);

  // 5. 首屏快绘脚本同样支持 --no-snow
  const fastNoSnow = buildFastPaintScript('body { color: #2C4268; }', { shift: true, snow: false, version: '0.1.0' });
  page.evaluate(fastNoSnow);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), 'off');
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);

  // 6. CLI / Service / Cache Fingerprint / Plugin Sidecar 全链路开关
  const cliNoSnow = parseCliArgs(['--no-snow']);
  assert.equal(cliNoSnow.snow, false);
  const normalized = normalizeInstallOptions({ snow: false });
  assert.equal(normalized.snow, false);
  assert.ok(buildWatchDaemonArgs(normalized).includes('--no-snow'));

  const fpOn = computePayloadFingerprint({ resolvedRoot: ROOT.pathname, avatar: true, shift: true, i18n: true, snow: true });
  const fpOff = computePayloadFingerprint({ resolvedRoot: ROOT.pathname, avatar: true, shift: true, i18n: true, snow: false });
  assert.notEqual(fpOn, fpOff, 'snow 开关变更必须改变预编译缓存指纹');
  assert.ok(fpOn.includes('src/snow.js'), '缓存指纹应包含 src/snow.js');

  assert.ok(buildPluginPanelHtml().includes('id="opt-snow"'), 'Sidecar 面板应包含微雪开关');
  const sidecarSrc = buildSidecarEntrySource();
  assert.ok(sidecarSrc.includes('snow: s.snow !== false') && sidecarSrc.includes("['avatar', 'shift', 'i18n', 'snow']"));
});
