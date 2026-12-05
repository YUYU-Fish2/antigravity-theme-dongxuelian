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

function createFake2dContext(counters, perCanvas = null) {
  const grad = { addColorStop() {} };
  const inc = (key) => {
    counters[key] = (counters[key] || 0) + 1;
    if (perCanvas) perCanvas[key] = (perCanvas[key] || 0) + 1;
  };
  return {
    lineCap: 'butt',
    lineJoin: 'miter',
    lineWidth: 1,
    globalAlpha: 1,
    fillStyle: '',
    strokeStyle: '',
    shadowColor: '',
    shadowBlur: 0,
    shadowOffsetY: 0,
    setTransform() {
      inc('setTransform');
    },
    clearRect() {
      inc('clearRect');
    },
    save() {
      inc('save');
    },
    restore() {
      inc('restore');
    },
    translate() {},
    rotate() {},
    scale() {},
    beginPath() {},
    closePath() {},
    moveTo() {},
    lineTo() {
      inc('lineTo');
    },
    arc() {
      inc('arc');
    },
    ellipse() {},
    clip() {},
    fill() {
      inc('fill');
    },
    stroke() {
      inc('stroke');
    },
    drawImage() {
      inc('drawImage');
    },
    createRadialGradient() {
      return grad;
    },
    createLinearGradient() {
      return grad;
    },
  };
}

/**
 * 构建带 Canvas 2D、异步 rAF 队列、ResizeObserver、IntersectionObserver 与事件总线的隔离沙箱，
 * 用于完整验证 `createSnowController` 的生命周期、极致降占用、休眠、React 重挂与彻底卸载。
 */
function createSnowHarness({ light = true, reducedMotion = false, focused = true } = {}) {
  const counters = { clearRect: 0, fill: 0, stroke: 0, drawImage: 0, save: 0, restore: 0, setTransform: 0, lineTo: 0, arc: 0 };
  const docListeners = new Map();
  const winListeners = new Map();
  const resizeObservers = [];
  const intersectionObservers = [];
  const rafQueue = new Map();
  let nextRafId = 1;
  let mqReduced = reducedMotion;
  const mqListeners = new Set();
  let fakeNow = 1000;

  const attachEventBus = (map) => ({
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of Array.from(map.get(type) || [])) {
        fn(event);
      }
    },
  });

  const docBus = attachEventBus(docListeners);
  const winBus = attachEventBus(winListeners);

  class CanvasCapableElement extends MockElement {
    constructor(tagName, attrs = {}) {
      super(tagName, attrs);
      this.style = {};
      this._rect = { left: 0, top: 0, width: 1200, height: 860 };
      this._listeners = new Map();
      this._ctx = null;
      this._ctxCounters = { clearRect: 0, fill: 0, stroke: 0, drawImage: 0, save: 0, restore: 0, setTransform: 0, lineTo: 0, arc: 0 };
    }

    getBoundingClientRect() {
      return { ...this._rect };
    }

    getContext(kind) {
      if (this.tagName !== 'CANVAS' || kind !== '2d') return null;
      if (!this._ctx) this._ctx = createFake2dContext(counters, this._ctxCounters);
      return this._ctx;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(fn);
    }

    removeEventListener(type, fn) {
      this._listeners.get(type)?.delete(fn);
    }

    listenerCount(type) {
      return this._listeners.get(type)?.size || 0;
    }
  }

  const docEl = new CanvasCapableElement('html');
  const head = new CanvasCapableElement('head');
  const body = new CanvasCapableElement('body', { class: light ? 'theme-light' : 'theme-dark' });
  docEl.appendChild(head);
  docEl.appendChild(body);

  const stage = new CanvasCapableElement('div', { 'data-dxl-stage': 'conversation' });
  stage._rect = { left: 232, top: 0, width: 1208, height: 900 };

  const composer = new CanvasCapableElement('div', { id: 'antigravity.agentSidePanelInputBox' });
  composer._rect = { left: 280, top: 720, width: 620, height: 112 };
  const card = new CanvasCapableElement('div', { class: 'surface-composer-card' });
  card._rect = { left: 284, top: 724, width: 612, height: 104 };
  const editor = new CanvasCapableElement('div', { contenteditable: 'true' });
  card.appendChild(editor);
  composer.appendChild(card);
  stage.appendChild(composer);
  body.appendChild(stage);

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      resizeObservers.push(this);
    }

    observe(el) {
      this.targets.add(el);
    }

    unobserve(el) {
      this.targets.delete(el);
    }

    disconnect() {
      this.targets.clear();
      this.disconnected = true;
    }
  }

  class FakeIntersectionObserver {
    constructor(cb) {
      this.cb = cb;
      this.targets = new Set();
      this.disconnected = false;
      intersectionObservers.push(this);
    }

    observe(el) {
      this.targets.add(el);
    }

    unobserve(el) {
      this.targets.delete(el);
    }

    disconnect() {
      this.targets.clear();
      this.disconnected = true;
    }

    trigger(isIntersecting) {
      for (const target of this.targets) {
        this.cb([{ target, isIntersecting }]);
      }
    }
  }

  const documentObj = {
    hidden: false,
    documentElement: docEl,
    head,
    body,
    hasFocus: () => focused,
    createElement: (tag) => new CanvasCapableElement(tag),
    getElementById: (id) => {
      const q = [docEl];
      while (q.length > 0) {
        const cur = q.shift();
        if (cur.id === id) return cur;
        q.push(...cur.children);
      }
      return null;
    },
    querySelector: (sel) => (docEl.matches(sel) ? docEl : docEl.querySelector(sel)),
    querySelectorAll: (sel) => (docEl.matches(sel) ? [docEl, ...docEl.querySelectorAll(sel)] : docEl.querySelectorAll(sel)),
    addEventListener: docBus.addEventListener,
    removeEventListener: docBus.removeEventListener,
  };

  const windowObj = {
    document: documentObj,
    devicePixelRatio: 2,
    getComputedStyle: () => ({
      borderTopLeftRadius: '17px',
      borderTopRightRadius: '17px',
      borderBottomRightRadius: '17px',
      borderBottomLeftRadius: '17px',
    }),
    matchMedia: () => ({
      get matches() {
        return mqReduced;
      },
      addEventListener: (_t, fn) => mqListeners.add(fn),
      removeEventListener: (_t, fn) => mqListeners.delete(fn),
    }),
    requestAnimationFrame: (cb) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame: (id) => {
      rafQueue.delete(id);
    },
    addEventListener: winBus.addEventListener,
    removeEventListener: winBus.removeEventListener,
  };

  const sandbox = vm.createContext({
    window: windowObj,
    document: documentObj,
    ResizeObserver: FakeResizeObserver,
    IntersectionObserver: FakeIntersectionObserver,
    performance: { now: () => fakeNow },
    requestAnimationFrame: windowObj.requestAnimationFrame,
    cancelAnimationFrame: windowObj.cancelAnimationFrame,
    Float32Array,
    Math,
    Date,
    setTimeout,
    clearTimeout,
  });

  const factory = vm.runInContext(`(${createSnowController.toString()})`, sandbox);

  const stepRaf = (ts) => {
    fakeNow = ts;
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(ts);
    }
  };

  return {
    factory,
    document: documentObj,
    window: windowObj,
    elements: { docEl, body, stage, composer, card, editor },
    counters,
    resizeObservers,
    intersectionObservers,
    rafQueue,
    docListeners,
    winListeners,
    mqListeners,
    docBus,
    winBus,
    stepRaf,
    setNow(val) {
      fakeNow = val;
    },
    setReducedMotion(val) {
      mqReduced = Boolean(val);
      for (const fn of Array.from(mqListeners)) fn();
    },
    createElement: (tag, attrs) => new CanvasCapableElement(tag, attrs),
  };
}

test('createSnowController 支持零闭包序列化、浅/深色切换、失焦与隐藏休眠及彻底卸载零残留', () => {
  const h = createSnowHarness({ light: true, reducedMotion: false });
  const ctrl = h.factory();
  ctrl.sync({ stageEl: h.elements.stage });

  // 初始浅色模式：4 层 Canvas 全部挂载并渲染
  assert.equal(h.document.querySelectorAll('[data-dxl-snow]').length, 4);
  assert.ok(h.document.querySelector('[data-dxl-snow="stage"]'));
  assert.ok(h.document.querySelector('[data-dxl-snow="stage-fore"]'));
  assert.ok(h.document.querySelector('[data-dxl-snow="composer"]'));
  assert.ok(h.document.querySelector('[data-dxl-snow="frost"]'));
  assert.equal(ctrl.isRunning(), true);
  assert.equal(ctrl.isHealthy(), true);

  // 步进两帧，确认帧渲染与节流生效（间隔 < 21.8ms 跳过绘制）
  h.stepRaf(100);
  const drawsAfterFirst = h.counters.drawImage;
  assert.ok(drawsAfterFirst > 0, '首帧应绘制离屏雪晶精灵');
  h.stepRaf(108);
  assert.equal(h.counters.drawImage, drawsAfterFirst, '高刷屏短间隔帧应被节流跳过');
  h.stepRaf(135);
  assert.ok(h.counters.drawImage > drawsAfterFirst, '超过节流阈值后应正常绘下一帧');

  // 页面隐藏（document.hidden）立即停帧休眠，恢复可见后重启
  h.document.hidden = true;
  h.docBus.dispatch('visibilitychange');
  assert.equal(ctrl.isRunning(), false, 'document.hidden 时必须立刻停止 rAF');
  assert.equal(h.rafQueue.size, 0);

  h.document.hidden = false;
  h.docBus.dispatch('visibilitychange');
  assert.equal(ctrl.isRunning(), true, '恢复可见后应自动恢复 rAF');

  // 窗口失焦（blur）立即休眠，聚焦（focus）恢复
  h.winBus.dispatch('blur');
  assert.equal(ctrl.isRunning(), false, '窗口失焦时必须立刻停止 rAF');
  h.winBus.dispatch('focus');
  assert.equal(ctrl.isRunning(), true, '窗口重新聚焦应恢复 rAF');

  // 切换至深色模式：自动卸载所有 [data-dxl-snow] DOM 并停帧
  h.elements.body.classList.remove('theme-light');
  h.elements.body.classList.add('theme-dark');
  ctrl.sync({ stageEl: null });
  assert.equal(ctrl.isRunning(), false, '深色模式应停帧');
  assert.equal(h.document.querySelectorAll('[data-dxl-snow]').length, 0, '深色模式不应残留雪花 DOM');

  // 切回浅色模式：自动重建并恢复运行
  h.elements.body.classList.remove('theme-dark');
  h.elements.body.classList.add('theme-light');
  ctrl.sync({ stageEl: h.elements.stage });
  assert.equal(h.document.querySelectorAll('[data-dxl-snow]').length, 4);
  assert.equal(ctrl.isRunning(), true);

  // 模拟 React 切对话替换输入框节点：旧编辑器解绑、新节点自动重挂零泄漏
  const oldEditor = h.elements.editor;
  assert.equal(oldEditor.listenerCount('input'), 1);
  h.elements.composer.remove();
  assert.equal(ctrl.isHealthy(), false, '旧输入框断开后 isHealthy 应返回 false 以触发重挂');

  const nextComposer = h.createElement('div', { id: 'antigravity.agentSidePanelInputBox' });
  nextComposer._rect = { left: 280, top: 720, width: 640, height: 112 };
  const nextCard = h.createElement('div', { class: 'surface-composer-card' });
  nextCard._rect = { left: 284, top: 724, width: 632, height: 104 };
  const nextEditor = h.createElement('textarea');
  nextCard.appendChild(nextEditor);
  nextComposer.appendChild(nextCard);
  h.elements.stage.appendChild(nextComposer);

  ctrl.sync({ stageEl: h.elements.stage });
  assert.equal(oldEditor.listenerCount('input'), 0, '切对话后旧输入框监听器必须释放');
  assert.equal(nextEditor.listenerCount('input'), 1, '新输入框应绑定监听器');
  assert.equal(ctrl.isHealthy(), true);
  assert.equal(h.document.querySelectorAll('[data-dxl-snow]').length, 4);

  // prefers-reduced-motion 静帧降级：仅绘静态首帧，不保持 rAF 循环
  h.setReducedMotion(true);
  assert.equal(ctrl.isRunning(), false, 'prefers-reduced-motion 应降级为静态帧，不保持 rAF');

  // 彻底销毁：零 DOM、零监听、零 ResizeObserver、零 rAF
  ctrl.destroy();
  assert.equal(ctrl.isRunning(), false);
  assert.equal(h.rafQueue.size, 0);
  assert.equal(h.document.querySelectorAll('[data-dxl-snow]').length, 0);
  assert.equal(nextEditor.listenerCount('input'), 0);
  assert.ok(h.resizeObservers.every((ro) => ro.disconnected), 'destroy 后全部 ResizeObserver 必须断开');
  for (const set of h.docListeners.values()) assert.equal(set.size, 0, 'document 监听器应全部解绑');
  for (const set of h.winListeners.values()) assert.equal(set.size, 0, 'window 监听器应全部解绑');
  assert.equal(h.mqListeners.size, 0, 'matchMedia 监听器应全部解绑');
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
    snow: true,
    version: '0.1.0',
  });
  const resOn = page.evaluate(scriptWithSnow);
  assert.equal(resOn.injected, true);
  assert.equal(resOn.hasSnow, true);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);
  assert.ok(page.document.querySelector('canvas[data-dxl-snow="stage"]'));
  assert.ok(page.document.querySelector('canvas[data-dxl-snow="composer"]'));

  // 2. --no-snow (snow: false) 重注入应关闭并清理所有雪花 Canvas，绝不删除 <html> 根节点
  const scriptNoSnow = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: true,
    shift: true,
    i18n: false,
    snow: false,
    version: '0.1.0',
  });
  assert.ok(!scriptNoSnow.includes('paintCrystal'), '--no-snow 时不应内联雪效引擎源码');
  const resOff = page.evaluate(scriptNoSnow);
  assert.equal(resOff.hasSnow, false);
  assert.equal(htmlRemoveCalls, 0, '--no-snow 绝不得调用 html.remove()');
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), 'off');
  assert.equal(page.document.querySelectorAll('canvas[data-dxl-snow]').length, 0);

  // 3. 重新注入开启雪效，并验证 data-browser-hole 属性变更能动态卸下/恢复舞台雪效
  page.evaluate(scriptWithSnow);
  assert.ok(page.document.querySelectorAll('canvas[data-dxl-snow]').length >= 3);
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
  assert.ok(removed.removedSnow >= 3);
  assert.equal(htmlRemoveCalls, 0, 'REMOVE_EXPRESSION 绝不得删除 <html>');
  assert.equal(page.document.querySelectorAll('[data-dxl-snow]').length, 0);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);

  // 5. 未聚焦窗口首次注入：静帧渲染但不启动 rAF，聚焦后立即启动
  const unfocused = createSnowHarness({ light: true, focused: false });
  const uCtrl = unfocused.factory();
  uCtrl.sync({ stageEl: unfocused.elements.stage });
  assert.equal(uCtrl.isRunning(), false, '未聚焦窗口首次注入不应开启持续 rAF');
  assert.ok(unfocused.counters.drawImage > 0, '未聚焦但可见窗口应绘制首帧静态雪景');
  unfocused.winBus.dispatch('focus');
  assert.equal(uCtrl.isRunning(), true, '窗口获得焦点后应立即启动 rAF');
  uCtrl.destroy();

  // 4. 首屏快绘脚本同样支持 --no-snow
  const fastNoSnow = buildFastPaintScript('body { color: #2C4268; }', { shift: true, snow: false, version: '0.1.0' });
  page.evaluate(fastNoSnow);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), 'off');
  page.evaluate(REMOVE_EXPRESSION);
  assert.equal(page.elements.docEl.getAttribute('data-dxl-snow'), null);

  // 5. CLI / Service / Cache Fingerprint / Plugin Sidecar 全链路开关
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

test('极致降占用回归：局部前景画布、DPR 1.5 封顶、动态帧率与零 save/restore、静止雪脊 0 重绘、隐藏释放显存及遮挡休眠', async () => {
  const h = createSnowHarness({ light: true, reducedMotion: false });
  const ctrl = h.factory({ hiddenReleaseMs: 30 });
  ctrl.sync({ stageEl: h.elements.stage });

  const stageCv = h.document.querySelector('canvas[data-dxl-snow="stage"]');
  const foreCv = h.document.querySelector('canvas[data-dxl-snow="stage-fore"]');
  const composerCv = h.document.querySelector('canvas[data-dxl-snow="composer"]');
  const frostCv = h.document.querySelector('canvas[data-dxl-snow="frost"]');
  assert.ok(stageCv && foreCv && composerCv && frostCv);

  // 1. 舞台 DPR 封顶 1.5，前景仅覆盖右侧立绘区（约 54%），输入框保持 DPR 2 清晰度
  assert.equal(stageCv.width, Math.round(1208 * 1.5), '舞台背景画布应封顶 DPR 1.5');
  assert.equal(stageCv.height, Math.round(900 * 1.5));
  assert.ok(parseInt(foreCv.style.left, 10) > 400, '前景画布应裁剪平移至右侧立绘区');
  assert.ok(foreCv.width < stageCv.width * 0.65, `前景画布像素宽(${foreCv.width})应显著小于整屏(${stageCv.width})`);
  assert.equal(composerCv.width, Math.round((612 + 44) * 2), '输入框积雪画布（含左右 22px 溢出边距）应保持 DPR 2 精细度');
  assert.equal(frostCv.width, Math.round(612 * 2), '输入框边角霜息画布应保持 DPR 2 精细度');

  // 2. 初始化与首帧完成后，每帧动画渲染零 save/restore（全面改用 setTransform）
  h.stepRaf(1000);
  const saveAfterInit = h.counters.save;
  const restoreAfterInit = h.counters.restore;
  const setTransformAfterInit = h.counters.setTransform;

  // 3. 静止雪脊缓存命中：继续步进多帧静谧飘雪，输入框雪脊画布 0 重绘且动画帧零 save/restore
  const ridgeClearBefore = composerCv._ctxCounters.clearRect;
  const ridgeFillBefore = composerCv._ctxCounters.fill;
  const ridgeStrokeBefore = composerCv._ctxCounters.stroke;
  h.stepRaf(1040);
  h.stepRaf(1080);
  h.stepRaf(1120);
  assert.equal(h.counters.save, saveAfterInit, '每帧飘雪动画渲染不应调用 ctx.save()');
  assert.equal(h.counters.restore, restoreAfterInit, '每帧飘雪动画渲染不应调用 ctx.restore()');
  assert.ok(h.counters.setTransform > setTransformAfterInit, '每帧应使用 setTransform 进行 2D 精灵仿射绘制');
  assert.equal(composerCv._ctxCounters.clearRect, ridgeClearBefore, '雪脊静止时不应触发 clearRect');
  assert.equal(composerCv._ctxCounters.fill, ridgeFillBefore, '雪脊静止时不应触发 fill 重绘');
  assert.equal(composerCv._ctxCounters.stroke, ridgeStrokeBefore, '雪脊静止时不应触发 stroke 重绘');

  // 4. 静谧态默认 ~30fps（33.2ms 节流）；鼠标拂动瞬间升频 60fps（16.4ms），静止 >280ms 自动降回 30fps
  const drawsBeforeThrottle = h.counters.drawImage;
  h.stepRaf(1144); // 间隔 24ms < 33.2ms -> 静谧态跳过
  assert.equal(h.counters.drawImage, drawsBeforeThrottle, '静谧态 24ms 间隔应被 30fps 节流跳过');
  h.stepRaf(1156); // 距上次绘制 36ms >= 33.2ms -> 绘制
  assert.ok(h.counters.drawImage > drawsBeforeThrottle, '静谧态超过 33.2ms 应正常绘制');

  // 派发快速指针移动进入交互态（拂动窗口 280ms）
  h.setNow(1160);
  h.winBus.dispatch('pointermove', { clientX: 520, clientY: 730 });
  h.setNow(1164);
  h.winBus.dispatch('pointermove', { clientX: 540, clientY: 730 });
  const drawsAtMotionStart = h.counters.drawImage;
  h.stepRaf(1176); // 距 1156 仅 20ms >= 16.4ms -> 交互 60fps 应立刻绘制
  assert.ok(h.counters.drawImage > drawsAtMotionStart, '交互拂雪瞬间应自动升频至 60fps');

  // 静止超过 280ms 且雪脊/扬雪自然回稳后自动降回 30fps
  for (let ts = 1220; ts <= 2600; ts += 60) {
    h.stepRaf(ts);
  }
  const drawsAfterSettle = h.counters.drawImage;
  h.stepRaf(2624); // 间隔 24ms < 33.2ms -> 已退回静谧 30fps
  assert.equal(h.counters.drawImage, drawsAfterSettle, '鼠标静止且雪脊稳定后应自动退回 30fps 节流');

  // 5. IntersectionObserver 舞台遮挡休眠与恢复
  assert.ok(h.intersectionObservers.length > 0, '应为舞台挂载 IntersectionObserver');
  h.intersectionObservers[0].trigger(false);
  assert.equal(ctrl.isRunning(), false, '舞台不可见时必须自动暂停 rAF');
  h.intersectionObservers[0].trigger(true);
  assert.equal(ctrl.isRunning(), true, '舞台恢复可见时应自动恢复 rAF');

  // 6. document.hidden 超时后释放全部 4 张 Canvas 后备显存为 0x0，恢复可见后立即重建
  h.document.hidden = true;
  h.docBus.dispatch('visibilitychange');
  assert.equal(ctrl.isRunning(), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(stageCv.width, 0, '后台隐藏超时后应将 stage 画布收缩为 0x0 释放显存');
  assert.equal(foreCv.width, 0, '后台隐藏超时后应将 stage-fore 画布收缩为 0x0 释放显存');
  assert.equal(composerCv.width, 0, '后台隐藏超时后应将 composer 画布收缩为 0x0 释放显存');
  assert.equal(frostCv.width, 0, '后台隐藏超时后应将 frost 画布收缩为 0x0 释放显存');

  // 后台持续隐藏期间若触发 DOM 同步，绝不得把已释放的 0x0 画布重新分配回显存
  ctrl.sync({ stageEl: h.elements.stage });
  assert.equal(stageCv.width, 0, 'document.hidden 期间再次 sync 不得重新分配 stage 显存');
  assert.equal(composerCv.width, 0, 'document.hidden 期间再次 sync 不得重新分配 composer 显存');

  h.document.hidden = false;
  h.docBus.dispatch('visibilitychange');
  assert.equal(stageCv.width, Math.round(1208 * 1.5), '恢复可见后应立即重建画布尺寸');
  assert.equal(ctrl.isRunning(), true);

  // 7. isHealthy 补检 foreSurf 脱离 DOM
  foreCv.remove();
  assert.equal(ctrl.isHealthy(), false, 'stage-fore 画布被移除后 isHealthy 必须返回 false');
  ctrl.sync({ stageEl: h.elements.stage });
  assert.equal(ctrl.isHealthy(), true);

  // 8. reducedMotion 下连续无变更 sync() 不触发冗余重绘；失焦期间文本变化后重聚焦应同步融雪并重绘霜纹
  h.setReducedMotion(true);
  const drawsInReduced = h.counters.drawImage;
  for (let i = 0; i < 5; i++) {
    ctrl.sync({ stageEl: h.elements.stage });
  }
  assert.equal(h.counters.drawImage, drawsInReduced, 'reducedMotion 下无变更 sync() 不得重复重绘');

  const frostClearsBeforeBlur = frostCv._ctxCounters.clearRect;
  h.winBus.dispatch('blur');
  h.elements.editor.textContent = '这是失焦期间新输入的较长测试内容用于验证聚焦同步融雪状态';
  for (const fn of h.elements.editor._listeners.get('input') || []) fn({ type: 'input' });
  h.winBus.dispatch('focus');
  assert.ok(frostCv._ctxCounters.clearRect > frostClearsBeforeBlur, 'reducedMotion 下失焦编辑后重新聚焦应同步融雪并重绘霜纹');

  // 9. 输入框纯位置移动（尺寸不变）后 sync() 应刷新坐标缓存，在新位置拂雪仍能触发雪脊重绘
  h.setReducedMotion(false);
  h.stepRaf(2700);
  const origComposerRect = { ...h.elements.composer._rect };
  h.elements.composer._rect = { ...origComposerRect, top: 580 };
  ctrl.sync({ stageEl: h.elements.stage });
  h.stepRaf(2740);
  const ridgeClearsBeforeShiftBrush = composerCv._ctxCounters.clearRect;
  h.setNow(2760);
  h.winBus.dispatch('pointermove', { clientX: 460, clientY: 576, pointerId: 1 });
  h.setNow(2772);
  h.winBus.dispatch('pointermove', { clientX: 520, clientY: 576, pointerId: 1 });
  h.stepRaf(2780);
  assert.ok(composerCv._ctxCounters.clearRect > ridgeClearsBeforeShiftBrush, '输入框纯平移后在新位置拂雪应正常触发雪脊重绘');
  h.elements.composer._rect = origComposerRect;

  ctrl.destroy();
  assert.ok(h.intersectionObservers.every((io) => io.disconnected), 'destroy 后全部 IntersectionObserver 必须断开');
});
