import assert from 'node:assert/strict';
import test from 'node:test';
import { buildThemeCss } from '../src/assets.js';

const ROOT = new URL('../', import.meta.url);
const css = buildThemeCss({ rootDir: ROOT });

test('新版应用菜单只隐藏头像旁的首个 SVG，并匹配原 Logo 尺寸', () => {
  const host = 'body.theme-light [data-testid="app-logo-menu-trigger"]';
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, declarations]) => [selector.replace(/\/\*[\s\S]*?\*\//g, '').trim(), declarations])
    .filter(([selector]) => selector.includes('app-logo-menu-trigger'));
  assert.deepEqual(rules.filter(([, body]) => /display:\s*none/.test(body)).map(([selector]) => selector),
    [host + ':has(> [data-dxl-avatar="true"]) > svg:first-of-type']);
  for (const suffix of [' > [data-dxl-avatar]', ' > [data-dxl-avatar] > img']) {
    const body = rules.find(([selector]) => selector === host + suffix)?.[1] || '';
    assert.match(body, /width:\s*22px/);
    assert.match(body, /height:\s*22px/);
  }
});

test('样式严格限定于浅色模式且不含禁用属性', () => {
  assert.ok(css.includes('html:has(> body.theme-light)'), '缺少 html:has(> body.theme-light) 令牌作用域');
  assert.ok(css.includes('body.theme-light'), '缺少 body.theme-light 作用域');
  assert.ok(!/theme-dark/i.test(css), '不应包含 theme-dark 规则');
  assert.ok(!/backdrop-filter\s*:/i.test(css), '不应使用 backdrop-filter');
  assert.ok(!/font-size\s*:/i.test(css), '不应写死字号 font-size');
});

test('包含冬雪莲预览版 6 核心调色板与连续纸面规则', () => {
  for (const hex of [
    '#F7F3EB',
    '#FFFDF8',
    '#EDECE9',
    '#2C4268',
    '#5C6578',
    '#536B9E',
    '#435882',
    '#DDE4EF',
    '#DDE8FA',
  ]) {
    assert.ok(css.includes(hex), `缺少核心色值 ${hex}`);
  }
  assert.ok(css.includes('640px 640px'), '缺少 640px 纸纹平铺尺寸');
  assert.ok(css.includes('rgb(250 245 235 / 0.35)'), '缺少暖纸白 35% 柔和蒙层');
});

test('包含 @container 响应式抱书构图、防穿透卡片、渐隐条修正与偏移开关', () => {
  assert.ok(css.includes('@container dxl-reading'), '缺少 @container dxl-reading 容器查询');
  assert.ok(css.includes('(max-width: 899.98px)'), '缺少窄列媒体/容器断点');
  assert.ok(css.includes('(max-width: 640px)'), '缺少极窄列断点');
  assert.ok(css.includes('(min-width: 900px) and (max-width: 1099.98px)'), '缺少窗口模式断点');
  assert.ok(css.includes('(min-width: 1100px)'), '缺少宽屏断点');
  assert.ok(css.includes('mask-composite: intersect'), '缺少边缘交集渐隐遮罩');
  assert.ok(css.includes('html:not([data-dxl-shift="off"])'), '缺少 --no-shift 禁用开关');
  assert.ok(css.includes('[class*="after:from-background"]::after'), '缺少顶部分组 sticky 渐隐覆盖');
  assert.ok(
    css.includes('[data-dxl-stage="conversation"] .bottom-0.pointer-events-none') &&
      css.includes('[data-testid="autoscroll-viewport"]'),
    '缺少底部实色渐隐条清空及滚动视口 mask-image 柔边规则',
  );
  assert.ok(css.includes('[role="menu"]'), '缺少实色纸白弹窗/菜单规则');
  assert.ok(css.includes('body.theme-light [data-dxl-avatar]'), '缺少侧栏头像浅色展示规则');
  assert.ok(
    css.includes('[data-testid="app-icon-new-conversation-button"]:has([data-dxl-avatar="true"]) > svg') &&
      css.includes('[data-testid="app-icon-new-conversation-button"] > [data-dxl-avatar]'),
    '缺少左上角原生图标原地替换规则',
  );
  assert.ok(css.includes('--shell: #F7F3EB !important'), '缺少 --shell 暖纸底覆盖');
  assert.ok(css.includes('--onyx-raised: #FFFDF8 !important'), '缺少 --onyx-raised 纸白卡片覆盖');
  assert.ok(
    css.includes('.agy-shell') && css.includes('.agy-inset-shell') && css.includes('[data-main-content-body]'),
    '缺少 Antigravity 外壳与主画布透明穿透规则',
  );
  assert.ok(
    css.includes('opacity: 1 !important;') && css.includes('clip-path: none !important;'),
    '缺少对 Antigravity 原生 ::before 遮罩隐藏的显式覆盖',
  );
  assert.ok(
    css.includes('.surface-composer-card') &&
      css.includes('--onyx-frame: #F1EDE5 !important') &&
      !/#antigravity\\\.agentSidePanelInputBox:focus-within\s*\{[^}]*background-color:\s*var\(--dxl-accent\)/s.test(css) &&
      css.includes('margin-left: clamp(28px, calc(12cqi - 92px), 220px) !important') &&
      css.includes('right: clamp(-144px, calc(-312px + 17cqi), -28px) !important') &&
      css.includes('max-width: min(768px, max(520px, 55cqi)) !important') &&
      css.includes('@container dxl-reading (min-width: 1700px)') &&
      css.includes('right: clamp(0px, calc(47cqi - 800px), 340px) !important'),
    '缺少输入框纸白卡片、人物右移与超宽全屏内收平衡规则',
  );
  assert.ok(
    css.includes(':not([data-has-browser-hole="true"]):not([data-has-drawer-browser-hole="true"])'),
    '缺少内置浏览器 WebContentsView 透明打孔豁免规则',
  );
  assert.ok(
    css.includes('--shell-canvas: #F7F3EB !important') &&
      css.includes('--card-edge: rgba(44, 66, 104, 0.16) !important') &&
      css.includes('body.theme-light:is([data-has-browser-hole="true"], [data-has-drawer-browser-hole="true"])') &&
      css.includes('background-attachment: fixed !important') &&
      css.includes('[data-dxl-orig-aria-label="Sidebar"]'),
    '缺少分屏与内置浏览器共存时的非打孔面板连续纸面与汉化后侧栏兼容规则',
  );
  assert.ok(
    !css.includes('body.theme-light[data-has-browser-hole="true"] [data-dxl-stage="conversation"]::before') &&
      css.includes('[data-dxl-stage="conversation"]:has([data-browser-hole="true"])::before'),
    '内置浏览器位于侧栏分屏时不应整页隐藏对话区抱书插画',
  );
  assert.ok(
    css.includes('@container dxl-reading (max-width: 780px)') &&
      css.includes('.agy-composer-footer:has(#ag-pulse-status-bar)') &&
      css.includes('[data-side-panel-strip] .agy-aux-tab') &&
      css.includes('[data-testid="builtin-browser-pane"]'),
    '缺少窄屏底栏防挤压折行与内置浏览器分屏标签/工具栏打磨规则',
  );
  assert.ok(
    css.includes('[data-testid="builtin-browser-pane"] [data-testid="browser-omnibox-pill"]') &&
      css.includes(':not([data-testid="browser-url-input"]):not(.text-transparent)') &&
      !/\[data-testid="builtin-browser-pane"\]\s*:is\(input,\s*\[role="combobox"\]\)\s*\{/s.test(css),
    '内置浏览器地址栏应由外层胶囊承接纸白底，不得强行覆盖 browser-url-input 的 text-transparent 导致与 browser-url-display 重叠',
  );
  const stageBlockMatch = css.match(/body\.theme-light\s+\[data-dxl-stage="conversation"\]\s*\{([^}]*)\}/);
  assert.ok(stageBlockMatch, '缺少 body.theme-light [data-dxl-stage="conversation"] 规则块');
  assert.ok(
    !/\boverflow\s*:\s*hidden\b/i.test(stageBlockMatch[1]),
    '[data-dxl-stage="conversation"] 不应声明 overflow: hidden 以免降级命中滚动容器时锁死垂直滚动',
  );
  assert.ok(
    /\boverflow-x\s*:\s*clip\b/i.test(stageBlockMatch[1]),
    '[data-dxl-stage="conversation"] 应使用 overflow-x: clip 仅裁切横向溢出',
  );
});

test('包含 UI 舒适度优化（代码槽/AA 对比度、双层暖影、侧栏书签与 2.36.0 新界面柔化，且保持立绘规则不变）', () => {
  assert.ok(
    css.includes('--dxl-code-well: #F3F0E8') &&
      css.includes('--syntax-comment: #606B80 !important') &&
      css.includes('body.theme-light .md-code-surface') &&
      css.includes('body.theme-light .agy-md-table'),
    '缺少代码纸槽、WCAG AA 注释色或 Markdown 表格样式',
  );
  assert.ok(
    css.includes('--glass-shadow:') &&
      css.includes('--peek-shadow:') &&
      css.includes('inset 3px 0 0 var(--dxl-accent)') &&
      css.includes('[class~="bottom-0"][class~="left-4"][class~="pointer-events-none"][style*="linear-gradient"]'),
    '缺少双层暖影、侧栏书签线或 left-4 渐隐条适配',
  );
  assert.ok(
    css.includes('.agy-floating-composer-pill.surface-composer') &&
      css.includes('[data-testid="feed-card"]') &&
      css.includes('[data-testid="credential-auth-pill"]') &&
      css.includes('.agy-field:has([data-testid="settings-search-input"])') &&
      css.includes('[data-testid="session-ref-card"]') &&
      css.includes('[data-testid="agent-remote-session-search-highlight"]'),
    '缺少 Antigravity 2.36.0 新界面柔化样式',
  );
  assert.ok(
    css.includes('linear-gradient(90deg, transparent 34%, rgb(0 0 0 / 0.16) 46%, #000 57%, #000 calc(100% - 28px), transparent)') &&
      !css.includes('saturate(0.92)'),
    '未选 ③ 时抱书立绘遮罩与滤镜应保持原样不变',
  );
  assert.ok(
    css.includes('rgba(237, 236, 233, 0.34)') &&
      css.includes('[data-testid="settings-button"]') &&
      css.includes('[data-testid="changed-files-card-header"]') &&
      css.includes('[data-testid="changed-files-card-review"]') &&
      css.includes('a[data-testid="breadcrumb-segment"]') &&
      css.includes('.agy-composer-footer #ag-pulse-status-bar') &&
      css.includes('rgba(255, 253, 248, 0.90)'),
    '缺少主页面 5 项视觉精修规则（侧栏微晕与设置托盘、文件变更卡片与审阅按钮、面包屑层次、底栏降噪、去碎框与便签引用块）',
  );
});

test('包含图片/视频预览灯箱（media-modal）顶栏避让与暖纸胶囊规则', () => {
  const headerBlockMatch = css.match(
    /body\.theme-light\s+\[data-testid="media-modal"\]\s+\[data-testid="media-modal-header"\]\s*\{([^}]*)\}/,
  );
  assert.ok(headerBlockMatch, '缺少 media-modal-header 规则块');
  assert.ok(
    /padding-top:\s*42px\s*!important/.test(headerBlockMatch[1]) &&
      /padding-right:\s*16px\s*!important/.test(headerBlockMatch[1]) &&
      /height:\s*auto\s*!important/.test(headerBlockMatch[1]) &&
      /-webkit-app-region:\s*no-drag/.test(headerBlockMatch[1]),
    'media-modal-header 应设置 padding-top: 42px、padding-right: 16px、height: auto 与 no-drag 避让 Windows 标题栏',
  );

  const capsuleMatch = css.match(
    /body\.theme-light\s+\[data-testid="media-modal"\]\s+\[data-testid="media-modal-header"\]\s*>\s*div\s*\{([^}]*)\}/,
  );
  assert.ok(capsuleMatch, '缺少 media-modal-header > div 暖纸胶囊规则块');
  assert.ok(
    /border-radius:\s*9999px\s*!important/.test(capsuleMatch[1]) &&
      /rgba\(255,\s*253,\s*248,\s*0\.94\)/.test(capsuleMatch[1]) &&
      /var\(--glass-shadow\)/.test(capsuleMatch[1]),
    'media-modal-header > div 应使用暖纸白圆角胶囊与 --glass-shadow',
  );

  assert.ok(
    css.includes('[data-testid="media-modal-copy"]') &&
      css.includes('[data-testid="media-modal-download"]') &&
      css.includes('[data-testid="media-modal-close"]') &&
      css.includes('color: var(--dxl-ink-primary) !important;') &&
      css.includes('background-color: var(--dxl-hover) !important;'),
    '缺少灯箱顶栏按钮蓝墨色与悬停覆盖规则',
  );

  const closeHoverMatch = css.match(
    /body\.theme-light\s+\[data-testid="media-modal"\]\s+\[data-testid="media-modal-close"\]:hover\s*\{([^}]*)\}/,
  );
  assert.ok(closeHoverMatch, '缺少 media-modal-close:hover 规则块');
  assert.ok(
    /rgba\(162,\s*68,\s*87,\s*0\.12\)/.test(closeHoverMatch[1]) && /#A24457/.test(closeHoverMatch[1]),
    'media-modal-close:hover 应使用赤陶微红反馈',
  );

  assert.ok(
    css.includes('[data-testid="media-modal-zoom-controls"]') &&
      css.includes('[data-testid="media-modal-previous"]') &&
      css.includes('[data-testid="media-modal-next"]'),
    '缺少灯箱底部缩放条与左右翻页按钮暖纸底座规则',
  );
});

test('支持首屏极速骨架提取与一次性柔滑入场/预解码淡入规则', async () => {
  const { buildFastCss } = await import('../src/assets.js');
  const fastCss = buildFastCss({ rootDir: ROOT });
  assert.ok(fastCss.length > 500 && fastCss.length < 25_000, `首屏骨架 CSS 应轻巧（实际 ${fastCss.length} B）`);
  assert.ok(!fastCss.includes('data:image/webp;base64,'), '首屏骨架 CSS 不应内联 Base64 大图');
  assert.ok(fastCss.includes('#F7F3EB') && fastCss.includes('html[data-dxl-entering="true"]'));
  assert.ok(
    css.includes('html[data-dxl-art-ready="false"] body.theme-light [data-dxl-stage="conversation"]::before') &&
      css.includes('html[data-dxl-art-fade="true"] body.theme-light [data-dxl-stage="conversation"]::before') &&
      css.includes('@media (prefers-reduced-motion: reduce)'),
    '完整 CSS 应包含立绘预解码淡入与减少动态偏好规则',
  );
});
