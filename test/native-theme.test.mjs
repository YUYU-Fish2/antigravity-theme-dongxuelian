import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildNativeTheme } from '../scripts/build-native-theme.mjs';
import {
  checkNativeTheme, contrastRatio, legacyOrphanFiles, minSyntaxOklabDistance, modes,
  packageRoot, parseJsonc, planLegacyOrphans, runPython, svgLimit, themeContrast, themeLimit, webpLimit,
  writePackageFiles,
} from '../scripts/check-native-theme.mjs';
import { syncNativeTheme } from '../scripts/sync-native-theme.mjs';

const themePath = mode => 'themes/dongxuelian-' + mode + '.json';
const prism = [
  'comment', 'punctuation', 'property', 'deleted', 'inserted', 'tag', 'constant', 'number', 'string',
  'attrName', 'builtin', 'operator', 'variable', 'attrValue', 'keyword', 'function', 'className', 'regex',
].sort();

let directory;
let bundle;
let built;

before(() => {
  directory = mkdtempSync(join(tmpdir(), 'dongxuelian-test-'));
  bundle = join(directory, 'bundle');
  built = buildNativeTheme({ root: bundle });
});

after(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('JSONC preserves comment-like string content and rejects broken JSON', () => {
  const source = '{"url":"https://example.com/*test*/", /* note */ "array": ["a,]",], // comment\n}';
  assert.deepEqual(parseJsonc(source), { url: 'https://example.com/*test*/', array: ['a,]'] });
  assert.throws(() => parseJsonc('{"bad": [,]}'), /JSONC/);
  assert.throws(() => parseJsonc('{"bad": 1 /* open comment }'), /JSONC/);
});

test('paired presets define 432 WCAG AA checks and distinct OKLab syntax colors', () => {
  const themes = modes.map(mode => parseJsonc(readFileSync(join(packageRoot, themePath(mode)), 'utf8')));
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#999999', '#999999'), 1);
  assert.equal(contrastRatio('#777777', '#ffffff').toFixed(2), '4.48');
  assert.equal(themes[0].label, '冬雪莲 · Dongxuelian');
  assert.equal(themes[1].label, themes[0].label);
  assert.equal(themes[0].seeds.sidebar, themes[0].seeds.background);
  assert.equal(themes[0].seeds.card, themes[0].seeds.background);

  let totalChecks = 0;
  for (const [index, theme] of themes.entries()) {
    const mode = modes[index];
    assert.equal(theme.id, 'dongxuelian-' + mode);
    assert.equal(theme.mode, mode);
    assert.deepEqual(Object.keys(theme.syntax).sort(), prism);
    assert.deepEqual(Object.keys(theme.wallpapers).sort(), ['chat', 'chatColumn', 'home']);
    assert.equal(theme.wallpapers.home.src, 'assets/lake-' + mode + '.svg');
    assert.equal(theme.wallpapers.chat.src, 'assets/window-' + mode + '.svg');
    assert.equal(theme.wallpapers.chatColumn.src, 'assets/reading-' + mode + '.svg');

    const checks = themeContrast(theme);
    totalChecks += checks.length;
    assert.ok(checks.some(({ pair }) => pair === 'syntax.comment / cardStrong (code)'));
    assert.ok(checks.some(({ pair }) => pair === 'primaryForeground / primary'));
    for (const { pair, ratio } of checks) assert.ok(ratio >= 4.5, mode + ' ' + pair + ': ' + ratio);

    const minDist = minSyntaxOklabDistance(theme.syntax);
    assert.ok(minDist.distance >= 3.0, mode + ' OKLab min distance too small: ' + minDist.distance);
  }
  assert.equal(totalChecks, 432);
});

test('paired scenes keep the reading column clear and the portrait on the right', () => {
  assert.equal(built.files.size, 15);
  const { themes, files } = checkNativeTheme(bundle);
  for (const { mode, wallpapers } of themes) {
    const column = files.get(wallpapers.chatColumn.src).toString('utf8');
    assert.match(column, /preserveAspectRatio="none"/);
    assert.match(column, /data:image\/webp;base64,/);
    for (const slot of ['home', 'chat']) {
      const file = 'assets/' + slot + '-' + mode + '.webp';
      const scene = files.get(wallpapers[slot].src);
      assert.ok(scene.length <= svgLimit);
      assert.match(scene.toString('utf8'), /data:image\/webp;base64,/);
      const data = files.get(file);
      assert.ok(data.length > 0 && data.length <= webpLimit);
    }
  }
  for (const orphan of legacyOrphanFiles) {
    assert.equal(existsSync(join(bundle, orphan)), false);
  }

  const texture = fileURLToPath(new URL('../assets/textures/web/paper.webp', import.meta.url));
  runPython(String.raw`
import sys
import numpy as np
from PIL import Image

texture_path, chat_light_path, chat_dark_path, home_light_path, home_dark_path = sys.argv[1:]
W, H = 2560, 1600
tile_side = round(640 * W / 1440)
with Image.open(texture_path) as src:
    tile = src.convert('RGB').resize((tile_side, tile_side), Image.Resampling.LANCZOS)
canvas = Image.new('RGB', (W, H))
for y in range(0, H, tile_side):
    for x in range(0, W, tile_side):
        canvas.paste(tile, (x, y))
luma_p = np.asarray(canvas.convert('L'), dtype=np.float32)
paper_dark = np.clip(np.array([16.0, 18.0, 28.0], dtype=np.float32)[None, None, :] + (luma_p[:, :, None] - float(luma_p.mean())) * 0.14, 0.0, 255.0)

for path in (chat_light_path, chat_dark_path, home_light_path, home_dark_path):
    with Image.open(path) as im:
        height = H if path in (chat_light_path, chat_dark_path) else 1344
        assert im.size == (W, height), f'size mismatch: {path} {im.size}'
        assert getattr(im, 'n_frames', 1) == 1, f'must be static: {path}'

cl = np.asarray(Image.open(chat_light_path).convert('RGB'), dtype=np.float32)
cd = np.asarray(Image.open(chat_dark_path).convert('RGB'), dtype=np.float32)

# 雪国列车宽屏图的车窗与书桌延伸至底边，正文和右上角的概览保持留白。
paper = np.array([252, 245, 236], dtype=np.float32)
marks = np.abs(cl - paper)
assert marks[:, 846:1714].max() <= 3
assert marks[:380, 1714:].max() <= 6
assert 10 < marks[310:1180, :610].mean() < 24
assert 20 < marks[1300:, :620].mean() < 38
assert 25 < marks[620:1110, 2080:2500].mean() < 48
assert 25 < marks[1410:, 1820:].mean() < 50

# 深色保留纸纹、花枝与右侧窗景。
assert float(np.abs(cd[:, 846:1714] - paper_dark[:, 846:1714]).max()) <= 1.0
assert float(np.abs(cd[650:, :846] - paper_dark[650:, :846]).max()) <= 1.0
assert float(np.abs(cd[:520, :500] - paper_dark[:520, :500]).mean()) > 1.0
assert float(np.abs(cd[320:850, 1820:2480] - paper_dark[320:850, 1820:2480]).mean()) > 10.0
assert float(np.abs(cd[880:1480, 1820:2480] - paper_dark[880:1480, 1820:2480]).mean()) > 8.0
assert float((np.linalg.norm(cd[:, 2440:2559] - paper_dark[:, 2440:2559], axis=2) > 6.0).mean()) > 0.35

# 夜间人像保留银发与面部细节，控制高亮面积
luma_d = 0.299 * cd[..., 0] + 0.587 * cd[..., 1] + 0.114 * cd[..., 2]
face_p99 = float(np.percentile(luma_d[420:610, 2090:2280], 99))
hair_p99 = float(np.percentile(luma_d[310:450, 2040:2320], 99))
gt160 = float((luma_d > 160.0).mean())
gt180 = float((luma_d > 180.0).mean())
assert 120.0 <= face_p99 <= 152.0, f'dark face P99 out of range: {face_p99:.1f}'
assert 115.0 <= hair_p99 <= 150.0, f'dark hair P99 out of range: {hair_p99:.1f}'
assert gt160 < 0.0005, f'dark >160 ratio too high: {gt160:.5f}'
assert gt180 == 0.0, f'dark >180 ratio too high: {gt180:.5f}'

# 浅色花笺保留低对比度花枝、问候语留白和右侧彩铅人物。深色仍为横向湖景。
hl = np.asarray(Image.open(home_light_path).convert('RGB'), dtype=np.float32)
hd = np.asarray(Image.open(home_dark_path).convert('RGB'), dtype=np.float32)
ink = np.abs(hl - paper)
assert ink[1024:].max() <= 5
assert ink[:, :400].max() <= 5 and ink[:, -400:].max() <= 5
assert ink[450:760, 1024:1536].max() <= 5
assert 1.0 < ink[270:593, 460:858].mean() < 8.0
assert ink[365:807, 1630:2080].mean() > 10.0
assert float(np.abs(hd[1024:] - paper_dark[1024:1344]).max()) <= 1.0
for side in [slice(0, 1100), slice(1100, 2460)]:
    assert float(np.abs(hd[180:640, side] - paper_dark[180:640, side]).mean()) > 8.0
luma_hd = 0.299 * hd[..., 0] + 0.587 * hd[..., 1] + 0.114 * hd[..., 2]
assert float(luma_hd.max()) <= 178.0, f'home-dark max luma too high: {luma_hd.max():.1f}'
assert float((luma_hd > 180.0).mean()) == 0.0, 'home-dark >180 pixels must be 0'
`, [
    texture,
    join(bundle, 'assets/chat-light.webp'),
    join(bundle, 'assets/chat-dark.webp'),
    join(bundle, 'assets/home-light.webp'),
    join(bundle, 'assets/home-dark.webp'),
  ], {
    python: process.env.DONGXUELIAN_PYTHON || 'python', task: '画质、原纸保护与深色亮度检查失败',
  });
});

test('custom covers switch to the supplied rasters and preserve the chat reading area', () => {
  const root = join(directory, 'custom');
  const sample = fileURLToPath(new URL('../assets/scenes/web/reading.webp', import.meta.url));
  const custom = buildNativeTheme({ root, lightCover: sample, darkCover: sample });
  assert.equal(custom.files.size, 11);
  for (const { mode, wallpapers } of custom.themes) {
    assert.equal(wallpapers.home.src, 'assets/home-' + mode + '.webp');
    assert.equal(wallpapers.chat.src, 'assets/chat-' + mode + '.webp');
  }
  assert.notDeepEqual(custom.files.get('assets/home-light.webp'), built.files.get('assets/home-light.webp'));

  runPython(String.raw`
import sys
import numpy as np
from PIL import Image
for a_path, b_path in zip(sys.argv[1::2], sys.argv[2::2]):
    a = np.asarray(Image.open(a_path).convert('RGB'), dtype=np.float32)
    b = np.asarray(Image.open(b_path).convert('RGB'), dtype=np.float32)
    assert a.shape == b.shape == (1600, 2560, 3)
    assert np.abs(a[:, 846:1714] - b[:, 846:1714]).mean() < 1.5
`, modes.flatMap(mode => [bundle, root].map(dir => join(dir, 'assets/chat-' + mode + '.webp'))), {
    python: process.env.DONGXUELIAN_PYTHON || 'python', task: '自定义封面重建中央纯纸保护区检查失败',
  });
});

test('checker rejects invalid files before a bundle can be installed', async t => {
  const smallWebp = Buffer.from(runPython(String.raw`
import base64, io
from PIL import Image
buf = io.BytesIO()
Image.new('RGB', (64, 64), (250, 245, 235)).save(buf, format='WEBP')
print(base64.b64encode(buf.getvalue()).decode('ascii'))
`, [], { python: process.env.DONGXUELIAN_PYTHON || 'python', task: '生成小图 WebP 负例失败' }).trim(), 'base64');

  const animWebp = Buffer.from(runPython(String.raw`
import base64, io
from PIL import Image
buf = io.BytesIO()
f1 = Image.new('RGB', (2560, 1600), (16, 23, 37))
f2 = Image.new('RGB', (2560, 1600), (18, 26, 42))
f1.save(buf, format='WEBP', save_all=True, append_images=[f2], duration=100, loop=0)
print(base64.b64encode(buf.getvalue()).decode('ascii'))
`, [], { python: process.env.DONGXUELIAN_PYTHON || 'python', task: '生成动图 WebP 负例失败' }).trim(), 'base64');

  const cases = [
    ['unknown manifest field', 'plugin.json', data => data.toString().replace('"version":', '"category": "themes", "version":'), /未知顶层字段/],
    ['invalid core alpha', themePath('light'), data => data.toString().replace(/("background"\s*:\s*"#[0-9a-f]{6})"/i, '$180"'), /seeds\.background/],
    ['insufficient comment contrast', themePath('light'), data => data.toString().replace('#505A6D', '#E8E6E2'), /WCAG AA.*syntax\.comment/],
    ['syntax OKLab too close', themePath('light'), data => data.toString().replace('#1D683F', '#006553'), /OKLab/],
    ['theme beyond 64 KiB', themePath('light'), data => Buffer.concat([data, Buffer.alloc(themeLimit, 32)]), /体积超过 65536/],
    ['traversal', themePath('light'), data => data.toString().replace('assets/lake-light.svg', '../lake-light.svg'), /路径越界/],
    ['incorrect mode', themePath('dark'), data => data.toString().replace('"mode": "dark"', '"mode": "light"'), /id、mode 或配对 label/],
    ['wrong reading surface', themePath('light'), data => data.toString().replace('reading-light.svg', 'reading-dark.svg'), /路径无效/],
    ['unexpected wallpaper', themePath('light'), data => data.toString().replace('"chat":', '"panel": {}, "chat":'), /未知字段/],
    ['wrong chat scene', themePath('dark'), data => data.toString().replace('window-dark.svg', 'lake-dark.svg'), /路径无效/],
    ['external wallpaper', 'assets/lake-dark.svg', data => data.toString().replace(/href="data:image[^"]+"/, 'href="file:///no.webp"'), /外部引用/],
    ['corrupt embedded WebP', 'assets/window-light.svg', data => data.toString().replace(/base64,[^"]+/, 'base64,AAAA'), /SVG 无效/],
    ['WebP beyond 4 MiB', 'assets/chat-dark.webp', () => Buffer.alloc(webpLimit + 1), /体积超过 4194304/],
    ['WebP header corruption', 'assets/chat-light.webp', data => Buffer.concat([Buffer.from('FAIL'), data.subarray(4)]), /RIFF\/WEBP/],
    ['WebP wrong dimensions', 'assets/chat-light.webp', () => smallWebp, /2560x1600/],
    ['animated WebP rejected', 'assets/home-dark.webp', () => animWebp, /单帧静态/],
    ['logo SVG beyond 512 KiB', 'assets/logo.svg', data => Buffer.concat([data, Buffer.alloc(svgLimit, 32)]), /体积超过 524288/],
    ['animated logo missing motion guard', 'assets/logo.svg', data => data.toString().replace(/@media[^<]*/, '@keyframes k { from { opacity: 0; } to { opacity: 1; } }'), /prefers-reduced-motion/],
    ['doctype', 'assets/logo.svg', data => '<!DOCTYPE svg>' + data, /DOCTYPE/],
    ['script', 'assets/logo.svg', data => data.toString().replace('</svg>', '<script/></svg>'), /脚本/],
    ['external reference', 'assets/logo.svg', data => data.toString().replace('</svg>', '<image href="https://example.com/a.webp"/></svg>'), /外部引用/],
    ['relative SVG resource', 'assets/logo.svg', data => data.toString().replace('</svg>', '<image href="../image.webp"/></svg>'), /外部引用/],
    ['external CSS url', 'assets/logo.svg', data => data.toString().replace('<style>', '<style>.x { fill: url(../a.svg); }'), /CSS url/],
    ['malformed XML', 'assets/logo.svg', data => data.toString().replace('</svg>', '</g>'), /SVG 无效/],
  ];
  for (const [title, file, mutate, expected] of cases) {
    await t.test(title, () => {
      const path = join(bundle, file);
      const original = readFileSync(path);
      try {
        writeFileSync(path, mutate(original));
        assert.throws(() => checkNativeTheme(bundle), expected);
      } finally {
        writeFileSync(path, original);
      }
    });
  }
});

const legacySvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1600 1000">' +
  '<title>冬雪莲旧版</title><image href="data:image/webp;base64,UklGRg=="/></svg>';

test('拒绝清理仅保留旧标题的自定义插画，预检失败时不改写安装目录', () => {
  const home = join(directory, 'custom-home');
  const destination = join(home, '.gemini/config/plugins/dongxuelian-native');
  mkdirSync(join(destination, 'assets'), { recursive: true });
  const sentinel = join(destination, 'README.md');
  const custom = join(destination, 'assets/chat-light.svg');
  const titleOnly = '<svg xmlns="http://www.w3.org/2000/svg"><title>冬雪莲旧版</title><circle r="6"/></svg>';
  writeFileSync(sentinel, '原始内容\r\n');
  writeFileSync(custom, titleOnly);
  assert.throws(() => syncNativeTheme({ root: bundle, home }), /非冬雪莲历史产物/);
  assert.equal(readFileSync(custom, 'utf8'), titleOnly);
  assert.equal(readFileSync(sentinel, 'utf8'), '原始内容\r\n');
  assert.equal(existsSync(join(destination, 'plugin.json')), false);
  for (const svg of [
    legacySvg.replace(' viewBox="0 0 1600 1000"', ''),
    legacySvg.replace('data:image/webp;base64,', ''),
    '<svg xmlns="http://www.w3.org/2000/svg"><g id="reading-column"/><image href="data:image/webp;base64,UklGRg=="/></svg>',
    legacySvg.replace('</svg>', '<text>自定义备注</text></svg>'),
  ]) {
    writeFileSync(custom, svg);
    assert.throws(() => planLegacyOrphans(destination), /非冬雪莲历史产物/);
  }
});

test('预检后孤儿文件被篡改时单事务中止并完整回滚所有已写文件', () => {
  const txDir = join(directory, 'tx-toctou');
  mkdirSync(join(txDir, 'assets'), { recursive: true });
  const sentinelReadme = join(txDir, 'README.md');
  writeFileSync(sentinelReadme, '事务前哨兵内容');
  const orphanPath = join(txDir, 'assets/chat-light.svg');
  writeFileSync(orphanPath, legacySvg);
  const planned = planLegacyOrphans(txDir);
  assert.equal(planned.length, 1);
  assert.match(planned[0].sha256, /^[a-f0-9]{64}$/);
  // 模拟预检后至正式发布前，用户或其他进程改写了目标文件
  const userReplaced = '<svg xmlns="http://www.w3.org/2000/svg"><text>用户新保存</text></svg>';
  writeFileSync(orphanPath, userReplaced);
  assert.throws(() => writePackageFiles(txDir, built.files, { orphans: planned }), /预检后被修改/);
  assert.equal(readFileSync(orphanPath, 'utf8'), userReplaced);
  assert.equal(readFileSync(sentinelReadme, 'utf8'), '事务前哨兵内容');
  assert.equal(existsSync(join(txDir, 'plugin.json')), false);
});

test('installation copies only validated files, safely cleans legacy orphan SVGs, and refuses symlinks or unknown files', () => {
  const extra = join(bundle, 'not-in-package.txt');
  writeFileSync(extra, 'outside allowlist');
  const home = join(directory, 'install-home');
  const destination = join(home, '.gemini/config/plugins/dongxuelian-native');
  mkdirSync(join(destination, 'assets'), { recursive: true });
  for (const rel of legacyOrphanFiles) {
    writeFileSync(join(destination, rel), legacySvg);
  }
  const planned = planLegacyOrphans(destination);
  assert.deepEqual(
    planned.map(({ rel, full }) => ({ rel, full })),
    legacyOrphanFiles.map(rel => ({ rel, full: join(destination, rel) })),
  );
  assert.ok(planned.every(item => /^[a-f0-9]{64}$/.test(item.sha256) && item.size > 0));

  assert.equal(syncNativeTheme({ root: bundle, home }), destination);
  assert.equal(existsSync(join(destination, 'not-in-package.txt')), false);
  for (const rel of legacyOrphanFiles) {
    assert.equal(existsSync(join(destination, rel)), false);
  }
  assert.equal(syncNativeTheme({ root: bundle, home }), destination);
  assert.deepEqual(checkNativeTheme(destination).files, built.files);

  // 含通用 data:image/webp 或泛化 id="chat-column" 但无冬雪莲专属标识的用户自定义 SVG 拒绝误删，且两阶段预检保证已通过的前序旧文件也不被半删除
  writeFileSync(join(destination, 'assets/chat-light.svg'), legacySvg);
  writeFileSync(join(destination, 'assets/home-light.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><g id="chat-column"/><image href="data:image/webp;base64,AAAA"/></svg>');
  assert.throws(() => syncNativeTheme({ root: bundle, home }), /非冬雪莲历史产物/);
  assert.equal(existsSync(join(destination, 'assets/chat-light.svg')), true);
  assert.equal(existsSync(join(destination, 'assets/home-light.svg')), true);
  rmSync(join(destination, 'assets/chat-light.svg'));
  rmSync(join(destination, 'assets/home-light.svg'));

  // 符号链接目标拒绝安装
  const linkedHome = join(directory, 'linked-home');
  mkdirSync(linkedHome);
  const link = join(linkedHome, '.gemini');
  symlinkSync(join(home, '.gemini'), link, 'junction');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.throws(() => syncNativeTheme({ root: bundle, home: linkedHome }), /符号链接/);
  assert.deepEqual(checkNativeTheme(destination).files, built.files);
});
