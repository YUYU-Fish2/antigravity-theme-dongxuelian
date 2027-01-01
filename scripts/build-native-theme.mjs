import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  authoredFiles, checkNativeTheme, expectedWallpaperSize, homeHeight, isMain, modes, packageRoot, planLegacyOrphans,
  readPackageFile, runPython, scenePath, slots, svgLimit, webpLimit, writePackageFiles,
} from './check-native-theme.mjs';

export const coverLimit = webpLimit;
export const chatLimit = webpLimit;

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const paperTexture = join(projectRoot, 'assets/textures/web/paper.webp');
const sources = join(projectRoot, 'assets/native-sources');

// 原生 chatColumn 比正文左右各宽 3rem。仅在两侧的缓冲区渐隐，纹理按原版 640px 平铺。
function paperPattern(mode, texture) {
  const veil = mode === 'light' ? 'fill="#FCF5EC" opacity=".92"' : 'fill="#0D0F19" opacity=".986"';
  return `<pattern id="paper" patternUnits="userSpaceOnUse" width="640" height="640">
      <image width="640" height="640" href="data:image/webp;base64,${texture}"/>
      <rect width="640" height="640" ${veil}/>
    </pattern>`;
}

function readingSurface(pattern) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" preserveAspectRatio="none">
  <title>冬雪莲 · 正文纸面</title>
  <defs>
    ${pattern}
    <linearGradient id="edges">
      <stop stop-color="white" stop-opacity="0"/>
      <stop offset="5%" stop-color="white"/>
      <stop offset="95%" stop-color="white"/>
      <stop offset="100%" stop-color="white" stop-opacity="0"/>
    </linearGradient>
    <mask id="column"><rect width="100%" height="100%" fill="url(#edges)"/></mask>
  </defs>
  <rect width="100%" height="100%" fill="url(#paper)" mask="url(#column)"/>
</svg>\n`);
}

// 外层不设 viewBox，令 vw/vh 对应实际窗格。图像本身保持原比例。
function nightChat(pattern, { sprig, portrait }) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
  <title>冬雪莲 · 窗边抱书</title>
  <defs>${pattern}</defs>
  <style>
    .sprig { width: min(50vw - 408px, 26vw, 44vh); height: 100vh }
    .portrait {
      --space: calc(50vw - 396px);
      --w: min(var(--space) * 1.33, 53vh);
      width: var(--w); height: 100vh;
      x: calc(100vw - var(--w) + max(0px, (var(--w) - var(--space)) / 2));
    }
    @media (max-width: 1060px) { .portrait, .sprig { display: none } }
  </style>
  <rect width="100%" height="100%" fill="url(#paper)"/>
  <image class="sprig" preserveAspectRatio="xMinYMin meet" href="data:image/webp;base64,${sprig}"/>
  <image class="portrait" preserveAspectRatio="xMaxYMid meet" href="data:image/webp;base64,${portrait}"/>
</svg>\n`);
}

function nightHome(banner) {
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">
  <title>冬雪莲 · 湖畔书简</title>
  <style>
    image {
      --w: max(100vw, 161vh);
      width: var(--w); height: calc(var(--w) / 3);
      x: max(100vw - var(--w), min(0px, 53vw - var(--w) * 0.664));
    }
  </style>
  <image href="data:image/webp;base64,${banner}"/>
</svg>\n`);
}

const renderImages = String.raw`
import base64, io, json, os, sys
import numpy as np
from PIL import Image, ImageOps

texture_path, sources, *sizes = sys.argv[1:]
webp_limit, out_w, out_h, home_h = map(int, sizes)
RESAMPLE = Image.Resampling.LANCZOS

def encode_high_quality_webp(image):
    image = image.convert('RGB')
    # 优先无损 WebP，超 4 MiB 时仅允许在质量 >= 92 档位内编码，严禁降质
    buf = io.BytesIO()
    image.save(buf, format='WEBP', lossless=True, method=6)
    data = buf.getvalue()
    if len(data) <= webp_limit:
        return data, 'lossless'
    for quality in (98, 96, 94, 92):
        buf = io.BytesIO()
        image.save(buf, format='WEBP', quality=quality, method=6)
        data = buf.getvalue()
        if len(data) <= webp_limit:
            return data, f'q{quality}'
    raise ValueError(f'WebP 在 quality>=92 下仍超过 {webp_limit} B，请检查母版内容或复杂度')

def build_paper(mode):
    tile_side = round(640 * out_w / 1440)
    with Image.open(texture_path) as src:
        tile = src.convert('RGB').resize((tile_side, tile_side), RESAMPLE)
    canvas = Image.new('RGB', (out_w, out_h))
    for y in range(0, out_h, tile_side):
        for x in range(0, out_w, tile_side):
            canvas.paste(tile, (x, y))
    if mode == 'light':
        veil = Image.new('RGB', (out_w, out_h), (252, 245, 236))
        return np.asarray(Image.blend(canvas, veil, 0.92), dtype=np.float32)
    luma = np.asarray(canvas.convert('L'), dtype=np.float32)
    mean = float(luma.mean())
    base = np.array([16.0, 18.0, 28.0], dtype=np.float32)
    return np.clip(base[None, None, :] + (luma[:, :, None] - mean) * 0.14, 0.0, 255.0)

def smoothstep(a, b, x):
    t = np.clip((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)

def compose_custom_chat(cover_img, mode, paper):
    fitted = np.asarray(ImageOps.fit(cover_img.convert('RGB'), (out_w, out_h), RESAMPLE), dtype=np.float32)
    xs = (np.arange(out_w, dtype=np.float32) + 0.5) * (1600.0 / out_w)
    gx = xs[None, :]
    fade_right = smoothstep(1092.0, 1152.0, gx)
    alpha = (0.68 if mode == 'light' else 0.72) * fade_right
    alpha = np.where((gx >= 529.0) & (gx <= 1071.0), 0.0, alpha)
    out = np.clip(paper + alpha[:, :, None] * (fitted - paper), 0.0, 255.0)
    return Image.fromarray(np.rint(out).astype(np.uint8), mode='RGB')

def compose_dark_scenes(paper):
    home = Image.fromarray(np.rint(paper[:home_h]).astype(np.uint8))
    chat = Image.fromarray(np.rint(paper).astype(np.uint8))

    with Image.open(os.path.join(sources, 'artwork', 'lake-dark.png')) as src:
        h = round(src.height * out_w / src.width)
        banner = src.convert('RGB').resize((out_w, h), RESAMPLE)
    y = np.arange(h, dtype=np.float32)[:, None]
    alpha = 0.66 * (1 - smoothstep(h * 0.56, h, y))
    home.paste(banner, (0, 0), Image.fromarray(np.rint(alpha * 255).astype(np.uint8)).resize(banner.size))

    portrait, left, top, height = 'artwork/companion-dark.png', 1610, 24, 1560
    with Image.open(os.path.join(sources, portrait)) as src:
        width = round(src.width * height / src.height)
        figure = src.convert('RGB').resize((width, height), RESAMPLE)
    x = np.arange(width, dtype=np.float32)[None, :] + left
    y = np.arange(height, dtype=np.float32)[:, None]
    alpha = smoothstep(1714, 1960, x) * smoothstep(0, 112, y) * (1 - smoothstep(height - 194, height, y))
    chat.paste(figure, (left, top), Image.fromarray(np.rint(alpha * 149).astype(np.uint8)))

    with Image.open(os.path.join(sources, 'sprig-dark.webp')) as src:
        sprig = src.convert('RGB').resize((720, 720), RESAMPLE)
    fade = 1 - smoothstep(315, 620, np.arange(720, dtype=np.float32))
    alpha = np.outer(fade, fade) * 116
    chat.paste(sprig, (0, 0), Image.fromarray(np.rint(alpha).astype(np.uint8)))
    return home, chat

def embedded_webp(image, budget):
    # SVG 仅能内嵌数据，预留 base64 和纸纹所需空间。
    for quality in (93, 88, 83, 78, 73):
        buf = io.BytesIO()
        image.save(buf, format='WEBP', quality=quality, method=6)
        if buf.tell() <= budget:
            return base64.b64encode(buf.getvalue()).decode('ascii')
    raise ValueError('画面超出原生 SVG 预算')

results = {}
layers = {}
meta = {}
for mode, custom_cover in json.load(sys.stdin):
    if mode == 'light' and not custom_cover:
        continue
    paper = build_paper(mode)
    if custom_cover:
        matte = (250, 245, 235) if mode == 'light' else (16, 18, 28)
        with Image.open(custom_cover) as src:
            src = ImageOps.exif_transpose(src).convert('RGBA')
            bg = Image.new('RGBA', src.size, (*matte, 255))
            bg.alpha_composite(src)
            cover_rgb = bg.convert('RGB')
        home = ImageOps.fit(cover_rgb, (out_w, home_h), RESAMPLE)
        chat = compose_custom_chat(cover_rgb, mode, paper)
    else:
        home, chat = compose_dark_scenes(paper)
        layers[mode] = {
            'banner': embedded_webp(home.crop((0, 0, out_w, round(out_w / 3))).resize((2172, 724), RESAMPLE), 390000),
            'sprig': embedded_webp(chat.crop((0, 0, 640, 640)), 45000),
            'portrait': embedded_webp(chat.crop((1714, 0, out_w, out_h)), 288000),
        }
    for slot, image in [('home', home), ('chat', chat)]:
        name = f'{slot}-{mode}'
        data, meta[name] = encode_high_quality_webp(image)
        results[name] = base64.b64encode(data).decode('ascii')

print(json.dumps({'images': results, 'layers': layers, 'meta': meta}))
`;

function generateImages(python, covers) {
  const specs = modes.map(mode => {
    const custom = covers[mode] ? resolve(covers[mode]) : null;
    if (custom && !lstatSync(custom, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('自定义封面文件不存在：' + custom);
    }
    return [mode, custom];
  });
  const [outW, outH] = expectedWallpaperSize;
  const args = [paperTexture, sources, webpLimit, outW, outH, homeHeight].map(String);
  const raw = runPython(renderImages, args, {
    python,
    input: JSON.stringify(specs),
    task: '高清壁纸构建失败。需要带 WebP 支持的 Python 3 / Pillow / NumPy',
  });
  const parsed = JSON.parse(raw);
  const images = new Map();
  for (const [name, encoded] of Object.entries(parsed.images)) {
    images.set(name, Buffer.from(encoded, 'base64'));
  }
  if (!covers.light) {
    parsed.layers.light = {
      home: readPackageFile(sources, 'artwork/stationery-light.svg', svgLimit),
      chat: readPackageFile(sources, 'artwork/snow-train.svg', svgLimit),
    };
    images.set('home-light', readPackageFile(sources, 'masters/stationery-light.webp', webpLimit));
    images.set('chat-light', readPackageFile(sources, 'masters/snow-train.webp', webpLimit));
    parsed.meta['home-light'] = '原生花笺预览';
    parsed.meta['chat-light'] = '雪国列车预览';
  }
  return { images, layers: parsed.layers, meta: parsed.meta };
}

// 在独立临时目录校验后再发布到目标目录。
export function buildNativeTheme({
  root = packageRoot,
  lightCover,
  darkCover,
  python = process.env.DONGXUELIAN_PYTHON || 'python',
} = {}) {
  root = resolve(root);
  const { images, layers, meta } = generateImages(python, { light: lightCover, dark: darkCover });
  const files = new Map();
  for (const name of authoredFiles) files.set(name, readPackageFile(packageRoot, name));
  const texture = readFileSync(paperTexture, 'base64');
  for (const mode of modes) {
    const pattern = paperPattern(mode, texture);
    files.set('assets/reading-' + mode + '.svg', readingSurface(pattern));
    const theme = 'themes/dongxuelian-' + mode + '.json';
    let json = files.get(theme).toString('utf8');
    if (layers[mode]) {
      const { home, chat, banner } = layers[mode];
      files.set(scenePath('home', mode), home ?? nightHome(banner));
      files.set(scenePath('chat', mode), chat ?? nightChat(pattern, layers[mode]));
    }
    for (const slot of slots) {
      const name = slot + '-' + mode;
      files.set('assets/' + name + '.webp', images.get(name));
      const adaptive = scenePath(slot, mode);
      const raster = 'assets/' + name + '.webp';
      json = layers[mode] ? json.replace(raster, adaptive) : json.replace(adaptive, raster);
    }
    files.set(theme, Buffer.from(json));
  }
  const stageRoot = mkdtempSync(join(tmpdir(), 'dongxuelian-build-'));
  try {
    writePackageFiles(stageRoot, files);
    const checked = checkNativeTheme(stageRoot, { python });
    const plannedOrphans = planLegacyOrphans(root);
    writePackageFiles(root, checked.files, { orphans: plannedOrphans });
    return { ...checked, meta };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      'light-cover': { type: 'string' },
      'dark-cover': { type: 'string' },
      'out-dir': { type: 'string' },
    } });
    const { files, meta } = buildNativeTheme({
      root: values['out-dir'],
      lightCover: values['light-cover'],
      darkCover: values['dark-cover'],
    });
    console.log('冬雪莲原生主题已构建');
    for (const [name, bytes] of files) {
      const key = name.replace(/^assets\/|\.webp$/g, '');
      const tag = meta[key] ? ' [' + meta[key] + ']' : '';
      console.log('  ' + name + '  ' + bytes.length + ' B' + tag);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
