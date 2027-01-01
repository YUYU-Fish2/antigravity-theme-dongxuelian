# 冬雪莲 · 雪国列车

Antigravity App 原生主题，浅色和深色共用「冬雪莲 · Dongxuelian」预设。首页和对话页随外观模式切换。

| 外观 | 首页 | 对话 |
| --- | --- | --- |
| 雪国列车 | [暖纸花笺，淡花与纸飞机](assets/home-light.webp) | [窗外的雪山与摊开的速写本](assets/chat-light.webp) |
| 湖畔夜读 | [月光、湖岸与灯下翻书](assets/home-dark.webp) | [靛青纸面与窗边书灯](assets/chat-dark.webp) |

上表链接为固定尺寸的 WebP 预览。客户端使用内嵌 WebP 的静态 SVG。浅色首页在内容区宽度超过 1200 像素后逐步收拢画面，插画总宽最多 1680 像素。`chatColumn` 在正文下面平铺细纹纸面，随侧面板移动。

浅色对话页按扣除侧栏后的窗格宽高排版。同样大小的窗格在全屏和窗口模式下显示相同。

- 宽度小于 1008 像素时收起插画，保留暖白纸面。
- 宽度达到 1008 像素时切换为竖版，冬雪莲抱着书看向窗外的列车。
- 宽度达到 1480 像素时切换为横版，左侧是车窗与雪山，右侧是冬雪莲和速写本。人物上方为「概览」预留空间。

深色对话页（湖畔夜读）在窗格宽度小于等于 1060 像素时收起右侧人物与左上花枝，保留靛青纸面。

## 启用

把插件目录放在 `~/.gemini/config/plugins/dongxuelian-native`。从源码安装可以直接执行下方的安装命令。

在 **Plugins → Installed → 冬雪莲 · 雪国列车 → Themes** 中，分别对 **浅色（Light）** 和 **深色（Dark）** 卡片各点一次 **Apply**（Antigravity 的 Apply 按钮只保存当前点击卡片对应的模式；如果只点了浅色卡片，切到深色时会回退为默认深色）。如果之前保存过自定义颜色，重新应用一次可加载新版配色。可在 **Settings → Appearance → Preset** 切换预设。若曾开启旧版 Sidecar 或 CDP 注入，请先停用旧版，避免样式叠加。

## 切号 / 重启后排查官方中文与主题状态

Antigravity 2.43+ 在切号或冷启动时，偶尔会因为官方 `enable-i18n` 实验晚到而抑制自动切换（设置里仍是 `zh-CN`，但界面停留在英文），且初始化完成前会短暂闪现官方默认底色。可在开启本地 CDP 端口时于仓库根目录运行只读诊断与非侵入恢复：

~~~sh
npm run native:doctor
npm run native:restore-locale
~~~

如果某账号本身未启用官方中文实验（默认文本提示“当前账号未启用官方中文实验”，或加 `--json` 可见 `i18n.enabled` 为 `false`），请先停止旧版主题守护，再使用 `npm run watch -- --i18n-only` 启用纯离线中文兜底，不覆盖本原生主题的配色与壁纸。

## 从源码维护

在仓库根目录运行。需要 Node.js 22+ 与带 WebP 支持的 Python 3 / Pillow（`native:install`、`native:check` 校验所需）；执行 `native:build` 或全量画质测试额外需要 NumPy。可用 `DONGXUELIAN_PYTHON` 指定 Python 解释器。

~~~sh
npm run native:build
npm run native:check
node --test test/native-theme.test.mjs
npm run native:install
~~~

- 浅色首页使用 `assets/native-sources/artwork/stationery-light.svg`。对话页使用同目录下的 `snow-train.svg`，其中内嵌了 `snow-train-narrow.png` 和 `snow-train-wide.png` 两张原画的 WebP 版本。构建时直接复制 SVG。更换原画时需更新内嵌图片和 `assets/native-sources/masters/` 下对应的 `stationery-light.webp` 或 `snow-train.webp` 预览。
- 深色首页使用 `artwork/lake-dark.png`，对话页使用 `artwork/companion-dark.png` 和 `sprig-dark.webp`。纸纹来自 `assets/textures/web/paper.webp`。构建会覆盖包内生成的壁纸。
- 默认包包含清单、说明、图标、两份主题、六张自适应 SVG 和四张固定尺寸 WebP。校验器检查文件类型、大小、内嵌图片、配色和语法色区分度。432 项对比度检查覆盖配置里的文字与背景组合，不包含插画上的任意像素。
- 自定义封面会将对应模式的首页和对话页切换到静态 WebP，保留正文纸面。建议先输出到独立目录。

~~~sh
npm run native:build -- --light-cover "path/to/light.png" --dark-cover "path/to/dark.png" --out-dir .runtime/custom
npm run native:check -- --root .runtime/custom
npm run native:install -- --root .runtime/custom
~~~

[Antigravity 自定义主题文档](https://antigravity.google/docs/themes/?tab=2-0)
