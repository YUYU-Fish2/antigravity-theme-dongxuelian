import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, rmdirSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs, TextDecoder } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const packageRoot = fileURLToPath(new URL('../native-theme', import.meta.url));
export const modes = ['light', 'dark'];
export const label = '冬雪莲 · Dongxuelian';
export const pluginName = 'dongxuelian-native';
export const themeLimit = 64 * 1024;
export const svgLimit = 512 * 1024;
export const webpLimit = 4 * 1024 * 1024;
export const coverLimit = webpLimit;
export const chatLimit = webpLimit;
export const expectedWallpaperSize = [2560, 1600];
// 首页横幅接近全屏宽高比，减少 object-cover 对上沿的裁切。
export const homeHeight = 1344;
export const slots = ['home', 'chat'];
export const scenePath = (slot, mode) => 'assets/' + (slot === 'home' ? 'lake-' : 'window-') + mode + '.svg';

export const allowedManifestKeys = [
  'name', 'displayName', 'version', 'description', 'logo',
  'author', 'homepage', 'repository', 'suggestedPrompts', 'disabled',
];
export const coreSeeds = ['background', 'foreground', 'primary', 'primaryForeground', 'codeForeground'];
export const extraSeeds = [
  'sidebar', 'card', 'homeGlow', 'border', 'cardBorder', 'link', 'success', 'warning', 'error',
  'sidebarStrong', 'cardStrong', 'borderStrong', 'cardBorderStrong',
];
export const syntaxKeys = [
  'comment', 'punctuation', 'property', 'deleted', 'inserted', 'tag', 'constant', 'number', 'string',
  'attrName', 'builtin', 'operator', 'variable', 'attrValue', 'keyword', 'function', 'className', 'regex',
];
export const authoredFiles = [
  'plugin.json', 'README.md', 'assets/logo.svg',
  ...modes.map(mode => 'themes/dongxuelian-' + mode + '.json'),
];
export const packageFiles = [
  ...authoredFiles,
  ...modes.map(mode => 'assets/reading-' + mode + '.svg'),
  ...modes.flatMap(mode => slots.map(slot => scenePath(slot, mode))),
  ...modes.flatMap(mode => slots.map(slot => 'assets/' + slot + '-' + mode + '.webp')),
];
export const legacyOrphanFiles = [
  'assets/chat-column-light.svg',
  'assets/chat-column-dark.svg',
  'assets/chat-light.svg',
  'assets/chat-dark.svg',
  'assets/home-light.svg',
  'assets/home-dark.svg',
];

const hex = /^#[0-9a-f]{6}$/i;
const extraHex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const opaqueHex = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });
// 四项互不重叠的历史 V1/V2 产物校验条件（命名空间 + 历史标题 + 内嵌 WebP + 历史版式骨架），且排除用户自定义标记
const legacySvgNs = /\bxmlns\s*=\s*["']http:\/\/www\.w3\.org\/2000\/svg["']/i;
const legacyTitleMarker = /<title>\s*(?:冬雪莲|晴窗暖纸|雪夜灯影)[^<]*<\/title>/i;
const legacyEmbeddedWebp = /\bhref\s*=\s*["']data:image\/webp;base64,[A-Za-z0-9+/=]+["']/i;
const legacyStructure = /\s(?:id=["'](?:leftQuiet|reading-column)["']|viewBox=["']0 0 1600 1000["'])|<pattern\b[^>]*\bid=["']paper["']/;
const legacyForbiddenUserMarkup = /<(?:text|tspan|foreignObject|script|animate|a)\b|\bdata-user-custom\b/i;

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function isMain(url) {
  return process.argv[1] && url === pathToFileURL(resolve(process.argv[1])).href;
}

export function runPython(code, args, { python, input = '', task }) {
  const directory = mkdtempSync(join(tmpdir(), 'dongxuelian-python-'));
  const inputPath = join(directory, 'input');
  const outputPath = join(directory, 'output');
  // 使用临时文件交换输入输出，避免依赖 Windows 匿名管道编码与缓冲上限
  const bootstrap = [
    'import sys',
    'sys.stdin = open(sys.argv.pop(1), encoding="utf-8")',
    'sys.stdout = sys.stderr = open(sys.argv.pop(1), "w", encoding="utf-8")',
  ].join('\n');
  try {
    writeFileSync(inputPath, input);
    const result = spawnSync(python, ['-X', 'utf8', '-c', bootstrap + '\n' + code, inputPath, outputPath, ...args], {
      stdio: 'inherit', windowsHide: true,
    });
    const output = result.error ? '' : readFileSync(outputPath, 'utf8');
    if (result.error || result.status !== 0) {
      throw new Error(task + '：' + (result.error?.message || output.trim() || result.signal));
    }
    return output;
  } finally {
    rmSync(inputPath, { force: true });
    rmSync(outputPath, { force: true });
    rmdirSync(directory);
  }
}

export function parseJsonc(source, name = 'JSONC') {
  const withoutComments = source.replace(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('"') ? token : token.replace(/[^\r\n]/g, ' '));
  const withoutTrailingCommas = withoutComments.replace(/"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/g,
    (token, offset) => {
      if (token !== ',') return token;
      const previous = withoutComments.slice(0, offset).trimEnd().at(-1);
      return previous && !'[{,:'.includes(previous) ? ' ' : token;
    });
  try {
    return JSON.parse(withoutTrailingCommas.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(name + ' 的 JSONC 无效：' + error.message);
  }
}

function assertRelativePath(name) {
  if (typeof name !== 'string' || !name.split('/').every(
    segment => /^[a-z0-9][a-z0-9.-]*$/i.test(segment) && !segment.endsWith('.'),
  )) throw new Error('包内路径越界或不是安全的相对路径：' + name);
}

function requireDirectory(path, create = false) {
  const parent = dirname(path);
  if (parent !== path) requireDirectory(parent, create);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    try {
      mkdirSync(path);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return requireDirectory(path);
  }
  if (!stat) throw new Error('目录不存在：' + path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('目录必须为非符号链接的目录：' + path);
}

function regularFile(path, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && optional) return undefined;
  if (!stat) throw new Error('文件不存在：' + path);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('文件必须为非符号链接的普通文件：' + path);
  return stat;
}

export function readPackageFile(root, name, limit = Infinity) {
  assertRelativePath(name);
  const path = join(resolve(root), name);
  requireDirectory(dirname(path));
  const stat = regularFile(path);
  if (stat.size > limit) throw new Error(name + ' 体积超过 ' + limit + ' B');
  const data = readFileSync(path);
  if (data.length > limit) throw new Error(name + ' 体积超过 ' + limit + ' B');
  return data;
}

function acquireInstallLock(root) {
  const lockPath = join(root, '.dongxuelian-install.lock');
  let fd;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(fd, `${process.pid}\n`);
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new Error('检测到另一个冬雪莲原生主题安装或构建进程正在运行：' + lockPath);
    }
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      // 忽略释放锁时的清理异常
    }
  };
}

// 单事务发布：互斥锁保护下统一完成暂存备份、按资源 → 主题 → 清单顺序替换、以及同卷隔离验签清理历史孤儿；
// 任一步失败时逆序回滚全部已变更文件与已隔离孤儿，且回滚删除新建文件前核对内容摘要防止误删其他进程文件。
export function writePackageFiles(root, files, { orphans = [] } = {}) {
  root = resolve(root);
  requireDirectory(root, true);
  const releaseLock = acquireInstallLock(root);
  let stage;
  const applied = [];
  const quarantinedOrphans = [];
  let rollbackFailed = false;
  try {
    const ordered = [...files.keys()].sort(
      (a, b) => publishOrder(a) - publishOrder(b),
    );
    const plan = [];
    for (const name of ordered) {
      if (!packageFiles.includes(name)) throw new Error('不在安装白名单中：' + name);
      const target = join(root, name);
      requireDirectory(dirname(target), true);
      const stat = regularFile(target, true);
      const bytes = files.get(name);
      const existed = Boolean(stat);
      if (!existed || stat.size !== bytes.length || !bytes.equals(readFileSync(target))) {
        plan.push({ name, target, bytes, existed, writtenSha256: sha256Hex(bytes) });
      }
    }

    const validatedOrphans = [];
    for (const item of orphans) {
      if (!legacyOrphanFiles.includes(item.rel) || item.full !== resolve(root, item.rel)) {
        throw new Error('清理路径越界：' + item.rel);
      }
      requireDirectory(dirname(item.full));
      const stat = regularFile(item.full, true);
      if (!stat) continue;
      if (item.sha256 && sha256Hex(readFileSync(item.full)) !== item.sha256) {
        throw new Error('检测到历史孤儿文件在预检后被修改，已中止清理：' + item.rel);
      }
      validatedOrphans.push(item);
    }

    if (!plan.length && !validatedOrphans.length) {
      return { changed: 0, removedOrphans: [] };
    }

    stage = mkdtempSync(join(root, '.dongxuelian-stage-'));
    for (const [index, item] of plan.entries()) {
      if (item.existed) {
        copyFileSync(item.target, join(stage, 'bak-' + index));
      }
      writeFileSync(join(stage, String(index)), item.bytes, { flag: 'wx' });
    }
    for (const [index, item] of plan.entries()) {
      requireDirectory(dirname(item.target));
      // 校验替换前目标状态未发生意外漂移（例如原不存在但被其他进程抢先创建）
      const liveStat = regularFile(item.target, true);
      if (Boolean(liveStat) !== item.existed) {
        throw new Error('目标文件状态在发布期间发生变化，已中止并回滚：' + item.name);
      }
      renameSync(join(stage, String(index)), item.target);
      applied.push({ index, target: item.target, existed: item.existed, writtenSha256: item.writtenSha256 });
    }
    // 同卷原子移入隔离区后再二次核对文件类型与 SHA-256，防止 TOCTOU 替换误删，随阶段目录统一销毁
    for (const [index, item] of validatedOrphans.entries()) {
      requireDirectory(dirname(item.full));
      const quarantinePath = join(stage, 'orphan-' + index);
      renameSync(item.full, quarantinePath);
      quarantinedOrphans.push({ rel: item.rel, full: item.full, quarantinePath });
      const qStat = lstatSync(quarantinePath);
      if (qStat.isSymbolicLink() || !qStat.isFile()) {
        throw new Error('隔离的历史路径不是普通文件，已中止并回滚：' + item.rel);
      }
      const qBytes = readFileSync(quarantinePath);
      if (item.sha256 && sha256Hex(qBytes) !== item.sha256) {
        throw new Error('历史孤儿文件在隔离瞬间发生内容变化，已中止并回滚：' + item.rel);
      }
    }
    return { changed: plan.length, removedOrphans: quarantinedOrphans.map(item => item.rel) };
  } catch (error) {
    // 先恢复已隔离的历史孤儿，再逆序回滚已替换/新建的包文件；回滚失败时保留 stage 目录供人工恢复
    for (const orphan of quarantinedOrphans.reverse()) {
      try {
        renameSync(orphan.quarantinePath, orphan.full);
      } catch (rollbackError) {
        rollbackFailed = true;
        console.error('恢复历史文件失败（已保留备份目录 ' + stage + '）：' + (rollbackError?.message || rollbackError));
      }
    }
    for (const item of applied.reverse()) {
      try {
        if (item.existed) {
          renameSync(join(stage, 'bak-' + item.index), item.target);
        } else {
          const stat = lstatSync(item.target, { throwIfNoEntry: false });
          if (stat && !stat.isSymbolicLink() && stat.isFile() &&
              sha256Hex(readFileSync(item.target)) === item.writtenSha256) {
            rmSync(item.target, { force: true });
          }
        }
      } catch (rollbackError) {
        rollbackFailed = true;
        console.error('回滚失败（已保留备份目录 ' + stage + '）：' + (rollbackError?.message || rollbackError));
      }
    }
    throw error;
  } finally {
    if (stage && !rollbackFailed) {
      rmSync(stage, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    }
    releaseLock();
  }
}

// 发布前只读检查全部历史路径并记录 SHA-256 快照，拒绝清理无法确认为历史产物的自定义文件。
export function planLegacyOrphans(root) {
  root = resolve(root);
  const candidates = [];
  for (const rel of legacyOrphanFiles) {
    if (packageFiles.includes(rel)) continue;
    assertRelativePath(rel);
    const full = join(root, rel);
    const dir = dirname(full);
    const dirStat = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirStat) continue;
    requireDirectory(dir);
    const stat = regularFile(full, true);
    if (!stat) continue;
    if (stat.size > svgLimit * 2) {
      throw new Error('拒绝清理异常体积的历史文件：' + rel);
    }
    const bytes = readFileSync(full);
    const content = decodeText(bytes, rel);
    if (!legacySvgNs.test(content) || !legacyTitleMarker.test(content) ||
        !legacyEmbeddedWebp.test(content) || !legacyStructure.test(content) ||
        legacyForbiddenUserMarkup.test(content)) {
      throw new Error('拒绝清理非冬雪莲历史产物的未知文件：' + rel);
    }
    candidates.push({ rel, full, size: bytes.length, sha256: sha256Hex(bytes) });
  }
  return candidates;
}

export function removeLegacyOrphans(root, planned) {
  const candidates = planned ?? planLegacyOrphans(root);
  if (!candidates.length) return [];
  const { removedOrphans } = writePackageFiles(root, new Map(), { orphans: candidates });
  return removedOrphans;
}

function publishOrder(name) {
  if (name === 'plugin.json') return 2;
  return name.startsWith('themes/') ? 1 : 0;
}

function requireFields(value, keys, context) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(context + ' 必须是对象');
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) throw new Error(context + ' 缺少字段 ' + key);
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(context + ' 含有未知字段 ' + key);
  }
}

function decodeText(data, name) {
  try {
    return decoder.decode(data);
  } catch {
    throw new Error(name + ' 必须使用 UTF-8 编码');
  }
}

function readManifest(data) {
  const manifest = parseJsonc(decodeText(data, 'plugin.json'), 'plugin.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('plugin.json 必须是对象');
  }
  for (const key of Object.keys(manifest)) {
    if (!allowedManifestKeys.includes(key)) {
      throw new Error('plugin.json 含有不符合官方 Schema 的未知顶层字段：' + key);
    }
  }
  if (manifest.name !== pluginName ||
      typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error('plugin.json 的 name 或 version 无效');
  }
  for (const key of ['displayName', 'description']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) {
      throw new Error('plugin.json 的 ' + key + ' 必须是非空字符串');
    }
  }
  assertRelativePath(manifest.logo);
  if (manifest.logo !== 'assets/logo.svg') throw new Error('plugin.json 的 logo 必须为 assets/logo.svg');
  return manifest;
}

function channels(color) {
  const digits = color.slice(1);
  return (digits.length === 3 ? digits.replace(/./g, char => char + char) : digits)
    .match(/../g).map(channel => Number.parseInt(channel, 16) / 255);
}

function toLinear(rgb) {
  return rgb.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
}

function luminance(rgb) {
  const linear = toLinear(rgb);
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function ratio(a, b) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function contrastRatio(first, second) {
  return ratio(luminance(channels(first)), luminance(channels(second)));
}

export function hexToOklab(color) {
  const [r, g, b] = toLinear(channels(color));
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s) * 100,
    (1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s) * 100,
    (0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s) * 100,
  ];
}

export function minSyntaxOklabDistance(syntax) {
  const entries = Object.entries(syntax).map(([key, color]) => [key, hexToOklab(color)]);
  let minimum = { distance: Infinity, pair: ['', ''] };
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i][1];
      const b = entries[j][1];
      const distance = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      if (distance < minimum.distance) {
        minimum = { distance, pair: [entries[i][0], entries[j][0]] };
      }
    }
  }
  return minimum;
}

export function themeContrast({ seeds, syntax }) {
  const checks = [
    { pair: 'primaryForeground / primary', ratio: contrastRatio(seeds.primaryForeground, seeds.primary) },
  ];
  const textColors = ['foreground', 'codeForeground', 'link', 'success', 'warning', 'error'];
  const backgrounds = ['background', 'card', 'cardStrong', 'sidebar', 'sidebarStrong'];
  for (const surface of backgrounds) {
    for (const key of textColors) {
      checks.push({ pair: key + ' / ' + surface, ratio: contrastRatio(seeds[key], seeds[surface]) });
    }
    // 代码块在页面底色上叠加约 4% 的正文前景色调
    const foreground = channels(seeds.foreground);
    const tinted = luminance(channels(seeds[surface]).map((value, index) => value * 0.96 + foreground[index] * 0.04));
    checks.push({ pair: 'codeForeground / ' + surface + ' (code)', ratio: ratio(luminance(channels(seeds.codeForeground)), tinted) });
    for (const [key, color] of Object.entries(syntax)) {
      checks.push({ pair: 'syntax.' + key + ' / ' + surface, ratio: contrastRatio(color, seeds[surface]) });
      checks.push({ pair: 'syntax.' + key + ' / ' + surface + ' (code)', ratio: ratio(luminance(channels(color)), tinted) });
    }
  }
  return checks;
}

function readTheme(data, name, mode) {
  const theme = parseJsonc(decodeText(data, name), name);
  requireFields(theme, ['id', 'label', 'mode', 'seeds', 'syntax', 'wallpapers'], name);
  if (theme.id !== 'dongxuelian-' + mode || theme.mode !== mode || theme.label !== label) {
    throw new Error(name + ' 的 id、mode 或配对 label 无效');
  }
  requireFields(theme.seeds, [...coreSeeds, ...extraSeeds], name + ' seeds');
  requireFields(theme.syntax, syntaxKeys, name + ' syntax');
  for (const [key, color] of Object.entries(theme.seeds)) {
    const format = coreSeeds.includes(key) ? hex : extraHex;
    if (typeof color !== 'string' || !format.test(color)) throw new Error(name + ' 的颜色 seeds.' + key + ' 无效');
  }
  for (const key of ['sidebar', 'card', 'sidebarStrong', 'cardStrong', 'link', 'success', 'warning', 'error']) {
    if (!opaqueHex.test(theme.seeds[key])) throw new Error(name + ' 的颜色 seeds.' + key + ' 必须为不透明色');
  }
  for (const [key, color] of Object.entries(theme.syntax)) {
    if (typeof color !== 'string' || !hex.test(color)) throw new Error(name + ' 的颜色 syntax.' + key + ' 无效');
  }
  requireFields(theme.wallpapers, [...slots, 'chatColumn'], name + ' wallpapers');
  for (const [slot, wallpaper] of Object.entries(theme.wallpapers)) {
    const expected = slot === 'chatColumn' ? 'assets/reading-' + mode + '.svg' : 'assets/' + slot + '-' + mode + '.webp';
    requireFields(wallpaper, ['src', ...['rendering', 'opacity'].filter(key => Object.hasOwn(wallpaper ?? {}, key))],
      name + ' wallpapers.' + slot);
    assertRelativePath(wallpaper.src);
    if (wallpaper.src !== expected && !(slots.includes(slot) && wallpaper.src === scenePath(slot, mode))) {
      throw new Error(name + ' wallpapers.' + slot + ' 路径无效：' + wallpaper.src);
    }
    if (wallpaper.rendering !== undefined && !['auto', 'pixelated'].includes(wallpaper.rendering)) {
      throw new Error(name + ' wallpapers.' + slot + ' rendering 无效');
    }
    if (wallpaper.opacity !== undefined && !(typeof wallpaper.opacity === 'number' && wallpaper.opacity > 0 && wallpaper.opacity <= 1)) {
      throw new Error(name + ' wallpapers.' + slot + ' opacity 无效');
    }
  }
  for (const { pair, ratio: value } of themeContrast(theme)) {
    if (value < 4.5) throw new Error(name + ' WCAG AA 对比度不足：' + pair + ' 为 ' + value.toFixed(2) + ':1');
  }
  const minDist = minSyntaxOklabDistance(theme.syntax);
  if (minDist.distance < 3.0) {
    throw new Error(name + ' syntax OKLab 区分度不足：' + minDist.pair.join(' / ') + ' 为 ' + minDist.distance.toFixed(2));
  }
  return theme;
}

export function assertWebp(data, name, limit = webpLimit) {
  if (data.length > limit) throw new Error(name + ' 体积超过 ' + limit + ' B');
  if (data.length < 20 || data.toString('ascii', 0, 4) !== 'RIFF' ||
      data.toString('ascii', 8, 12) !== 'WEBP' || data.readUInt32LE(4) !== data.length - 8 ||
      !['VP8 ', 'VP8L', 'VP8X'].includes(data.toString('ascii', 12, 16))) {
    throw new Error(name + ' 的 RIFF/WEBP 文件头无效');
  }
}

export function validateSvg(data, name, limit = svgLimit) {
  if (data.length > limit) throw new Error(name + ' 体积超过 ' + limit + ' B');
  const svg = decodeText(data, name);
  const noNamespace = svg.replace(/\bxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/g, '');
  if (/<!DOCTYPE|<!ENTITY|<(?:[\w.-]+:)?script\b|<\?xml-stylesheet|https?:\/\//i.test(noNamespace)) {
    throw new Error(name + ' 包含 DOCTYPE、脚本或外部引用');
  }
  if (/(?:@keyframes|\banimation(?:-name)?\s*:)/i.test(svg) &&
      !/@media\s*\(\s*prefers-reduced-motion\s*:\s*(?:no-preference|reduce)\s*\)/.test(svg)) {
    throw new Error(name + ' 含动画但缺少 prefers-reduced-motion 媒体查询');
  }
  return svg;
}

const checkAssetsPy = String.raw`
import base64, io, json, re, sys, xml.etree.ElementTree as ET
from PIL import Image

namespace = '{http://www.w3.org/2000/svg}'
allowed = set('svg title desc defs style g path rect circle ellipse line polyline polygon image '
              'linearGradient radialGradient stop clipPath mask pattern use'.split())
fragment = re.compile(r'#[a-zA-Z_][-\w.]*\Z')
webp_uri = re.compile(r'data:image/webp;base64,[a-zA-Z0-9+/]+={0,2}\Z')
root_tag = re.compile(r'^(?:\s*<\?xml\b[^?]*\?>)?\s*(?:<!--.*?-->\s*)*<svg(?:\s|>)', re.S)
svg_namespace = re.compile(r'\bxmlns\s*=\s*(["\x27])http://www\.w3\.org\/2000\/svg\1')

def inspect_css(value):
    value = re.sub(r'/\*.*?\*/', '', value, flags=re.S)
    if re.search(r'@import|https?:', value, flags=re.I) or '\\' in value:
        raise ValueError('外部引用或 CSS 转义')
    for ref in re.findall(r'\burl\s*\(([^)]*)\)', value, flags=re.I):
        if not fragment.fullmatch(ref.strip().strip('"\x27')):
            raise ValueError('只允许 SVG 内部的 CSS url() 引用')

documents, webp_paths, expected_size, home_height = json.load(sys.stdin)
for name, text in documents.items():
    try:
        root = ET.fromstring(text)
        start = root_tag.match(text)
        if root.tag != namespace + 'svg' or not start:
            raise ValueError('根元素必须为 SVG 命名空间中的 <svg>')
        if not svg_namespace.search(text[start.end() - 1:].split('>', 1)[0]):
            raise ValueError('根 <svg> 必须明确声明 SVG 命名空间')
        images = 0
        for node in root.iter():
            local = node.tag.removeprefix(namespace)
            if not node.tag.startswith(namespace) or local not in allowed:
                raise ValueError('不允许的 SVG 元素 ' + node.tag)
            if local == 'style':
                inspect_css(node.text or '')
            for key, value in node.attrib.items():
                attr = key.rsplit('}', 1)[-1].lower()
                if attr.startswith('on') or key == '{http://www.w3.org/XML/1998/namespace}base':
                    raise ValueError('不允许的 SVG 属性 ' + key)
                if attr == 'href':
                    if local == 'image' and webp_uri.fullmatch(value):
                        data = base64.b64decode(value.split(',', 1)[1], validate=True)
                        with Image.open(io.BytesIO(data), formats=['WEBP']) as im:
                            if im.n_frames != 1 or im.width > expected_size[0] or im.height > expected_size[1]:
                                raise ValueError('内嵌 WebP 动画或尺寸超限')
                            im.load()
                        images += 1
                    elif not fragment.fullmatch(value):
                        raise ValueError('外部引用或不支持的 href')
                else:
                    inspect_css(value)
        if name != 'assets/logo.svg' and images == 0:
            raise ValueError('未找到内嵌壁纸')
    except (ValueError, ET.ParseError, OSError) as error:
        print(f'{name} SVG 无效：{error}', file=sys.stderr)
        sys.exit(1)

for name, full_path in webp_paths.items():
    exp_w, exp_h = expected_size
    if name.startswith('assets/home-'):
        exp_h = home_height
    try:
        with Image.open(full_path) as img:
            if img.format != 'WEBP':
                raise ValueError('解码格式不是 WEBP')
            if getattr(img, 'is_animated', False) or getattr(img, 'n_frames', 1) != 1:
                raise ValueError('必须为单帧静态 WebP')
            if img.size != (exp_w, exp_h):
                raise ValueError(f'尺寸应为 {exp_w}x{exp_h}，实测 {img.size[0]}x{img.size[1]}')
            img.load()
    except Exception as error:
        print(f'{name} WebP 校验失败：{error}', file=sys.stderr)
        sys.exit(1)
`;

// 将已读取并头校验通过的 WebP 字节快照写入独立临时文件送检，消除与源路径之间的 TOCTOU 窗口
function validateAssets(documents, webpBuffers, python) {
  const snapshotDir = mkdtempSync(join(tmpdir(), 'dongxuelian-verify-'));
  try {
    const webpPaths = {};
    let idx = 0;
    for (const [name, data] of Object.entries(webpBuffers)) {
      const snap = join(snapshotDir, `${idx++}.webp`);
      writeFileSync(snap, data, { flag: 'wx' });
      webpPaths[name] = snap;
    }
    runPython(checkAssetsPy, [], {
      python,
      input: JSON.stringify([documents, webpPaths, expectedWallpaperSize, homeHeight]),
      task: '资源 XML/WebP 校验失败',
    });
  } finally {
    rmSync(snapshotDir, { recursive: true, force: true });
  }
}

export function checkNativeTheme(root = packageRoot, {
  python = process.env.DONGXUELIAN_PYTHON || 'python',
} = {}) {
  root = resolve(root);
  const files = new Map();
  const read = (name, limit) => {
    const data = readPackageFile(root, name, limit);
    files.set(name, data);
    return data;
  };
  const manifest = readManifest(read('plugin.json', themeLimit));
  read('README.md');
  const themes = [];
  for (const mode of modes) {
    const name = 'themes/dongxuelian-' + mode + '.json';
    themes.push(readTheme(read(name, themeLimit), name, mode));
  }
  const documents = {};
  const webpBuffers = {};
  const surfaces = new Set(themes.flatMap(t => Object.values(t.wallpapers).map(w => w.src)));
  for (const name of packageFiles) {
    if (name.endsWith('.svg')) {
      if (name !== manifest.logo && !surfaces.has(name)) continue;
      documents[name] = validateSvg(read(name, svgLimit), name);
    } else if (name.endsWith('.webp')) {
      const data = read(name, webpLimit);
      assertWebp(data, name, webpLimit);
      webpBuffers[name] = data;
    }
  }
  validateAssets(documents, webpBuffers, python);
  return { manifest, themes, files };
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { 'root': { type: 'string' } } });
    const { themes, files } = checkNativeTheme(values.root);
    console.log('冬雪莲原生主题校验通过，' + files.size + ' 个文件');
    for (const theme of themes) {
      const checks = themeContrast(theme);
      const minimum = Math.min(...checks.map(check => check.ratio));
      const oklab = minSyntaxOklabDistance(theme.syntax);
      console.log(
        '  ' + theme.mode + '：' + checks.length + ' 项对比度最低 ' + minimum.toFixed(2) +
        ':1，syntax 最小 OKLab 间距 ' + oklab.distance.toFixed(2) + ' (' + oklab.pair.join('/') + ')',
      );
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
