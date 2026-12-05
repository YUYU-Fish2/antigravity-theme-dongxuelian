/**
 * 冬雪莲（Dongxuelian）窗外初雪与暖纸霜晶运行时引擎。
 * `createSnowController` 严格保持零外部闭包依赖，可直接通过 `.toString()` 序列化注入 Antigravity 页面。
 */

/**
 * 创建冬雪莲浅色模式微雪与输入框暖纸雪脊/水彩霜息控制器（默认模式 A：窗外初雪）。
 * 支持前景画布右侧局部裁剪、舞台 DPR 1.5 封顶、隐藏态 3s GPU 表面自动释放、
 * 物理雪脊离屏底图缓存（静止 0 重绘）、静谧 28–30fps 智能降帧、`setTransform` 零 `save/restore` 批绘、
 * `IntersectionObserver` 视口遮挡休眠、React 重渲染自动重挂与彻底零残留卸载。
 * @param {object} [options]
 * @param {boolean} [options.assumeFocused]
 * @param {number} [options.hiddenReleaseMs]
 * @returns {{ sync: (params?: { stageEl?: Element|null }) => void, isHealthy: () => boolean, isRunning: () => boolean, destroy: () => void }}
 */
export function createSnowController(options = {}) {
  const TAU = Math.PI * 2;
  const SIXTH = Math.PI / 3;
  const PAD = 18;
  const BASE = 128;
  const RIDGE_HEIGHT = 156;
  const HIDDEN_RELEASE_MS =
    typeof options.hiddenReleaseMs === 'number' && options.hiddenReleaseMs >= 0
      ? options.hiddenReleaseMs
      : 3000;
  const COLORS = {
    inkDeep: '61,86,135',
    irisPencil: '93,118,171',
    periwinkleMid: '134,156,200',
    lotusWash: '185,200,228',
    snowCream: '244,247,252',
    gouacheWhite: '255,253,249',
  };

  const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
  const mix = (a, b, t) => a + (b - a) * t;
  const random = (a, b) => mix(a, b, Math.random());
  const rgba = (rgb, alpha) => `rgba(${rgb},${clamp(alpha)})`;

  function smoothstep(a, b, value) {
    const t = clamp((value - a) / (b - a));
    return t * t * (3 - 2 * t);
  }

  function mulberry32(seed) {
    let s = seed | 0;
    return () => {
      s = (s + 0x6D2B79F5) | 0;
      let t = Math.imul(s ^ (s >>> 15), s | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function safeGetContext(canvas) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    try {
      return canvas.getContext('2d');
    } catch {
      return null;
    }
  }

  function tile(size, paint) {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = safeGetContext(canvas);
    if (!ctx) return null;
    ctx.translate(size / 2, size / 2);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    paint(ctx);
    return canvas;
  }

  function line(ctx, x1, y1, x2, y2) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }

  function dot(ctx, x, y, radius) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, TAU);
    ctx.fill();
  }

  function radial(ctx, x, y, radius, stops) {
    const gradient = ctx.createRadialGradient(x, y, 0, x, y, radius);
    for (let i = 0; i < stops.length; i++) {
      gradient.addColorStop(stops[i][0], stops[i][1]);
    }
    ctx.fillStyle = gradient;
    dot(ctx, x, y, radius);
  }

  function polygon(ctx, points) {
    ctx.moveTo(points[0][0], points[0][1]);
    for (let i = 1; i < points.length; i++) {
      ctx.lineTo(points[i][0], points[i][1]);
    }
    ctx.closePath();
  }

  function hexagon(ctx, radius) {
    for (let i = 0; i < 6; i++) {
      const x = Math.sin(i * SIXTH) * radius;
      const y = -Math.cos(i * SIXTH) * radius;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function sixSectors(ctx, paint) {
    for (let i = 0; i < 6; i++) {
      ctx.save();
      ctx.rotate(i * SIXTH);
      paint(i);
      ctx.restore();
    }
  }

  function paintCrystal(ctx, form) {
    const R = [53, 51, 54, 55][form];
    radial(ctx, 0, 0, 62, [
      [0, 'rgba(255,253,249,0.52)'],
      [0.34, 'rgba(185,200,228,0.34)'],
      [0.68, 'rgba(154,175,214,0.16)'],
      [1, 'rgba(154,175,214,0)'],
    ]);

    const branch = (fraction, length, baseWidth, feather) => {
      const y = -R * fraction;
      const signs = [-1, 1];
      for (let s = 0; s < signs.length; s++) {
        const sign = signs[s];
        const dx = sign * Math.sin(SIXTH) * length;
        const dy = -Math.cos(SIXTH) * length;
        ctx.lineWidth = baseWidth;
        line(ctx, 0, y, dx, y + dy);
        if (feather) {
          const x = dx * 0.56;
          const joint = y + dy * 0.56;
          ctx.lineWidth = Math.max(1.5, baseWidth * 0.62);
          line(ctx, x, joint, x + sign * 1.4, joint - length * 0.40);
          line(ctx, x, joint, x + sign * length * 0.36, joint - 1.1);
        }
      }
    };

    if (form === 1) {
      ctx.beginPath();
      hexagon(ctx, R * 0.44);
      hexagon(ctx, R * 0.23);
      ctx.fillStyle = 'rgba(202,216,240,0.46)';
      ctx.fill('evenodd');
      ctx.strokeStyle = 'rgba(104,130,180,0.78)';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    sixSectors(ctx, () => {
      const root = form === 1 ? R * 0.22 : R * 0.08;
      ctx.fillStyle = 'rgba(104,130,180,0.82)';
      ctx.beginPath();
      polygon(ctx, [[-1.9, -root], [1.9, -root], [0.75, -R], [-0.75, -R]]);
      ctx.fill();
      ctx.strokeStyle = 'rgba(114,140,188,0.74)';

      if (form === 0) {
        branch(0.34, R * 0.33, 2.7, false);
        branch(0.58, R * 0.27, 2.3, true);
        branch(0.80, R * 0.17, 1.8, false);
      } else if (form === 1) {
        ctx.lineWidth = 2.2;
        ctx.fillStyle = 'rgba(210,222,244,0.52)';
        ctx.beginPath();
        polygon(ctx, [
          [0, -R * 0.43],
          [R * 0.18, -R * 0.65],
          [0, -R * 0.91],
          [-R * 0.18, -R * 0.65],
        ]);
        ctx.fill();
        ctx.stroke();
      } else if (form === 2) {
        const pairs = [[0.35, 0.34], [0.60, 0.28]];
        for (let p = 0; p < pairs.length; p++) {
          const fraction = pairs[p][0];
          const length = pairs[p][1];
          const signs = [-1, 1];
          for (let s = 0; s < signs.length; s++) {
            const sign = signs[s];
            const y = -R * fraction;
            ctx.fillStyle = 'rgba(202,216,240,0.56)';
            ctx.lineWidth = 2.0;
            ctx.beginPath();
            polygon(ctx, [
              [0, y],
              [sign * R * length * 0.48, y - R * length * 0.64],
              [sign * R * length * Math.sin(SIXTH), y - R * length * 0.50],
              [sign * R * length * 0.40, y - R * length * 0.13],
            ]);
            ctx.fill();
            ctx.stroke();
          }
        }
        ctx.lineWidth = 1.9;
        ctx.beginPath();
        polygon(ctx, [[0, -R * 0.72], [4.8, -R * 0.87], [0, -R], [-4.8, -R * 0.87]]);
        ctx.fillStyle = 'rgba(216,227,246,0.56)';
        ctx.fill();
        ctx.stroke();
        branch(0.76, R * 0.18, 2.0, false);
      } else {
        ctx.lineWidth = 2.0;
        line(ctx, 0, -R * 0.31, R * 0.095, -R * 0.16);
        line(ctx, R * 0.095, -R * 0.16, R * 0.27, -R * 0.155);
        branch(0.50, R * 0.22, 2.1, false);
        branch(0.74, R * 0.23, 2.0, true);
        branch(0.87, R * 0.14, 1.7, false);
      }
    });

    if (form !== 1) {
      ctx.beginPath();
      hexagon(ctx, R * (form === 0 ? 0.15 : 0.13));
      ctx.fillStyle = 'rgba(214,226,245,0.74)';
      ctx.strokeStyle = 'rgba(98,124,174,0.74)';
      ctx.lineWidth = 2.0;
      ctx.fill();
      ctx.stroke();
    }

    ctx.save();
    ctx.translate(-1.0, -1.0);
    ctx.strokeStyle = rgba(COLORS.gouacheWhite, 0.96);
    ctx.fillStyle = rgba(COLORS.gouacheWhite, 0.96);
    ctx.lineWidth = 2.1;
    ctx.beginPath();
    hexagon(ctx, R * (form === 1 ? 0.24 : 0.10));
    ctx.stroke();
    dot(ctx, 0, 0, form === 1 ? 4.4 : 3.4);
    sixSectors(ctx, () => {
      line(ctx, 0, -R * 0.20, 0, -R * 0.84);
      dot(ctx, 0, -R * 0.92, 1.8);
    });
    ctx.restore();
  }

  function paintBokeh(ctx, form) {
    const centers = [[-5, 2, 52], [5, -4, 54], [1, 5, 50]];
    ctx.save();
    ctx.rotate(form * 0.91);
    for (let i = 0; i < centers.length; i++) {
      const c = centers[i];
      ctx.globalAlpha = 0.78;
      radial(ctx, c[0], c[1], c[2] + (form % 2) * 3, [
        [0, 'rgba(255,253,249,0.88)'],
        [0.42, 'rgba(232,240,252,0.62)'],
        [0.72, 'rgba(156,178,218,0.36)'],
        [1, 'rgba(156,178,218,0)'],
      ]);
    }
    ctx.globalAlpha = 1;
    if (form === 1 || form === 3) {
      const star = ctx.createRadialGradient(0, 0, 1, 0, 0, 32);
      star.addColorStop(0, 'rgba(255,253,249,0.72)');
      star.addColorStop(0.45, 'rgba(134,156,200,0.22)');
      star.addColorStop(1, 'rgba(134,156,200,0)');
      ctx.fillStyle = star;
      ctx.beginPath();
      for (let i = 0; i < 12; i++) {
        const radius = i % 2 ? 7 : 31;
        const x = Math.sin((i * SIXTH) / 2) * radius;
        const y = -Math.cos((i * SIXTH) / 2) * radius;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  function paintDust(ctx, form) {
    const star = form >= 2;
    radial(ctx, 0, 0, star ? 28 : 30, [
      [0, 'rgba(255,253,249,0.98)'],
      [0.36, 'rgba(232,240,252,0.84)'],
      [0.68, 'rgba(146,170,212,0.44)'],
      [1, 'rgba(146,170,212,0)'],
    ]);
    if (star) {
      ctx.rotate(((form - 2) * SIXTH) / 2);
      ctx.strokeStyle = 'rgba(104,130,180,0.80)';
      ctx.lineWidth = 3.2;
      sixSectors(ctx, (i) => line(ctx, 0, -4, 0, i % 2 ? -20 : -26));
    }
    ctx.fillStyle = rgba(COLORS.gouacheWhite, 0.98);
    dot(ctx, 0, 0, star ? 6.0 : 10.5);
  }

  function paintPowderPuff(ctx, form) {
    const off = form === 0 ? -3 : 3;
    radial(ctx, off, -2, 26, [
      [0, 'rgba(255,253,249,0.96)'],
      [0.44, 'rgba(244,248,254,0.80)'],
      [0.74, 'rgba(185,200,228,0.34)'],
      [1, 'rgba(185,200,228,0)'],
    ]);
    radial(ctx, -off, 3, 22, [
      [0, 'rgba(255,253,249,0.84)'],
      [0.52, 'rgba(222,233,248,0.48)'],
      [1, 'rgba(185,200,228,0)'],
    ]);
  }

  let atlas = null;
  function getAtlas() {
    if (atlas) return atlas;
    const dustSet = [];
    const crystalSet = [];
    const bokehSet = [];
    const puffSet = [];
    for (let i = 0; i < 4; i++) {
      const d = tile(64, (ctx) => paintDust(ctx, i));
      const c = tile(128, (ctx) => paintCrystal(ctx, i));
      const b = tile(128, (ctx) => paintBokeh(ctx, i));
      if (!d || !c || !b) return null;
      dustSet.push(d);
      crystalSet.push(c);
      bokehSet.push(b);
    }
    for (let i = 0; i < 2; i++) {
      const p = tile(64, (ctx) => paintPowderPuff(ctx, i));
      if (!p) return null;
      puffSet.push(p);
    }
    atlas = [dustSet, crystalSet, bokehSet, puffSet];
    return atlas;
  }

  function releaseAtlas() {
    if (!atlas) return;
    for (let i = 0; i < atlas.length; i++) {
      const group = atlas[i];
      for (let j = 0; j < group.length; j++) {
        if (group[j]) {
          group[j].width = 0;
          group[j].height = 0;
        }
      }
    }
    atlas = null;
  }

  function drawSpriteFast(ctx, dprX, dprY, image, x, y, size, angle, scaleX, alpha) {
    if (!ctx || !image || alpha < 0.004) return;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const half = size * 0.5;
    ctx.globalAlpha = clamp(alpha);
    if (typeof ctx.setTransform === 'function') {
      ctx.setTransform(cos * scaleX * dprX, sin * scaleX * dprY, -sin * dprX, cos * dprY, x * dprX, y * dprY);
      ctx.drawImage(image, -half, -half, size, size);
    } else {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.scale(scaleX, 1);
      ctx.drawImage(image, -half, -half, size, size);
      ctx.restore();
    }
  }

  function resetSurfaceTransform(target) {
    if (!target || !target.ctx) return;
    target.ctx.globalAlpha = 1;
    if (typeof target.ctx.setTransform === 'function') {
      target.ctx.setTransform(target.sx || 1, 0, 0, target.sy || 1, 0, 0);
    }
  }

  function resizeSurface(target, width, height, dpr) {
    if (!target || !target.canvas || !target.ctx) return false;
    const w = Math.max(0, Math.round(width));
    const h = Math.max(0, Math.round(height));
    if (target.w === w && target.h === h && target.dpr === dpr) return false;
    target.w = w;
    target.h = h;
    target.dpr = dpr;
    if (target.canvas.style) {
      target.canvas.style.width = `${w}px`;
      target.canvas.style.height = `${h}px`;
    }
    if (w === 0 || h === 0) {
      target.canvas.width = 0;
      target.canvas.height = 0;
      target.sx = 1;
      target.sy = 1;
      return true;
    }
    target.canvas.width = Math.max(1, Math.round(w * dpr));
    target.canvas.height = Math.max(1, Math.round(h * dpr));
    target.sx = target.canvas.width / w;
    target.sy = target.canvas.height / h;
    if (typeof target.ctx.setTransform === 'function') {
      target.ctx.setTransform(target.sx, 0, 0, target.sy, 0, 0);
    }
    return true;
  }

  function shrinkSurface(target) {
    if (!target || !target.canvas) return;
    target.canvas.width = 0;
    target.canvas.height = 0;
    target.w = -1;
    target.h = -1;
    target.dpr = 0;
    target.sx = 1;
    target.sy = 1;
  }

  function clearSurface(target) {
    if (target && target.ctx && target.w > 0 && target.h > 0) {
      target.ctx.clearRect(0, 0, target.w, target.h);
    }
  }

  function radiusValue(value, basis) {
    const str = String(value || '0');
    const amount = parseFloat(str) || 0;
    return Math.max(0, str.endsWith('%') ? (amount * basis) / 100 : amount);
  }

  function getSafeStyle(el) {
    if (!el || typeof window !== 'object' || !window || typeof window.getComputedStyle !== 'function') {
      return null;
    }
    try {
      return window.getComputedStyle(el);
    } catch {
      return null;
    }
  }

  function getSafeRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') {
      return { left: 0, top: 0, width: 0, height: 0 };
    }
    try {
      return el.getBoundingClientRect();
    } catch {
      return { left: 0, top: 0, width: 0, height: 0 };
    }
  }

  function cardRadii(style, width, height) {
    const keys = [
      'borderTopLeftRadius',
      'borderTopRightRadius',
      'borderBottomRightRadius',
      'borderBottomLeftRadius',
    ];
    const corners = keys.map((key) => {
      const raw = (style && style[key] ? String(style[key]) : '13px').trim().split(/\s+/);
      const x = raw[0] || '13px';
      const y = raw[1] || x;
      return [radiusValue(x, width), radiusValue(y, height)];
    });
    const tl = corners[0];
    const tr = corners[1];
    const br = corners[2];
    const bl = corners[3];
    const scale = Math.min(
      1,
      width / (tl[0] + tr[0] || 1),
      width / (bl[0] + br[0] || 1),
      height / (tl[1] + bl[1] || 1),
      height / (tr[1] + br[1] || 1),
    );
    return corners.map((c) => [c[0] * scale, c[1] * scale]);
  }

  function roundPath(ctx, width, height, radii, inset) {
    const left = inset;
    const top = inset;
    const right = width - inset;
    const bottom = height - inset;
    const mapped = radii.map((c) => [Math.max(0, c[0] - inset), Math.max(0, c[1] - inset)]);
    const tl = mapped[0];
    const tr = mapped[1];
    const br = mapped[2];
    const bl = mapped[3];
    const corner = (x, y, r, start) => {
      if (r[0] && r[1] && typeof ctx.ellipse === 'function') {
        ctx.ellipse(x, y, r[0], r[1], 0, start, start + Math.PI / 2);
      } else {
        ctx.lineTo(x + r[0] * Math.cos(start + Math.PI / 2), y + r[1] * Math.sin(start + Math.PI / 2));
      }
    };
    ctx.beginPath();
    ctx.moveTo(left + tl[0], top);
    ctx.lineTo(right - tr[0], top);
    corner(right - tr[0], top + tr[1], tr, -Math.PI / 2);
    ctx.lineTo(right, bottom - br[1]);
    corner(right - br[0], bottom - br[1], br, 0);
    ctx.lineTo(left + bl[0], bottom);
    corner(left + bl[0], bottom - bl[1], bl, Math.PI / 2);
    ctx.lineTo(left, top + tl[1]);
    corner(left + tl[0], top + tl[1], tl, Math.PI);
    ctx.closePath();
  }

  function makeWatercolorFrostCorner(ctx, seed, cornerIndex, W, H, rx, ry, scale) {
    const rng = mulberry32(seed);
    const xDir = cornerIndex === 1 ? -1 : 1;
    const yDir = cornerIndex === 3 ? -1 : 1;
    const cornerX = cornerIndex === 1 ? W : 0;
    const cornerY = cornerIndex === 3 ? H : 0;
    const maxRadius = 92 * scale;
    const gradient = ctx.createRadialGradient(cornerX, cornerY, 0, cornerX, cornerY, maxRadius);
    gradient.addColorStop(0, rgba(COLORS.lotusWash, 0.10));
    gradient.addColorStop(0.45, rgba(COLORS.lotusWash, 0.035));
    gradient.addColorStop(1, rgba(COLORS.lotusWash, 0));

    const grainCount = Math.round(36 * scale);
    const grains = [[], []];
    const grainReach = maxRadius * 0.56;
    for (let i = 0; i < grainCount; i++) {
      const r = Math.pow(rng(), 2.15) * grainReach;
      const theta = rng() * (Math.PI * 0.5);
      const gx = cornerX + xDir * Math.cos(theta) * r * 1.08;
      const gy = cornerY + yDir * Math.sin(theta) * r * 0.64;
      const white = rng() < 0.44;
      grains[white ? 1 : 0].push({
        x: gx,
        y: gy,
        r: (white ? 0.65 + rng() * 0.72 : 0.48 + rng() * 0.55) * clamp(Math.sqrt(scale), 0.6, 1.1),
        reach: r / grainReach,
        alpha: 0.24 + rng() * 0.48,
      });
    }

    const stems = [];
    function growPlume(px, py, startAngle, curvature, length, depth, startGrow, endGrow, alpha) {
      if (length < 4.2 || depth > 1) return;
      const steps = Math.max(4, Math.round(length / 5.5));
      const stepLen = length / steps;
      const pts = [[px, py]];
      const joints = [];
      let cx = px;
      let cy = py;
      let ang = startAngle;
      for (let s = 0; s < steps; s++) {
        const t = (s + 1) / steps;
        ang += curvature / steps + (rng() - 0.5) * 0.035;
        cx += Math.cos(ang) * stepLen;
        cy += Math.sin(ang) * stepLen;
        pts.push([cx, cy]);
        if (s < steps - 1 && depth === 0 && t >= 0.16 && t <= 0.88) {
          joints.push({ x: cx, y: cy, ang, t });
        }
      }
      stems.push({ pts, depth, startGrow, endGrow, alpha });

      for (let idx = 0; idx < joints.length; idx++) {
        if (joints.length > 7 && idx % 2 === 1 && rng() < 0.35) continue;
        const j = joints[idx];
        const env = Math.sin(clamp(j.t, 0.08, 0.96) * Math.PI);
        const birth = mix(startGrow, endGrow, j.t);
        const childSpan = (endGrow - startGrow) * 0.42;
        const signs = [-1, 1];
        for (let si = 0; si < signs.length; si++) {
          const sign = signs[si];
          const branchLen = length * 0.34 * (0.48 + 0.62 * env) * (0.86 + rng() * 0.24);
          const spread = SIXTH + (rng() - 0.5) * 0.08;
          growPlume(
            j.x,
            j.y,
            j.ang + sign * spread,
            sign * -0.18,
            branchLen,
            depth + 1,
            birth,
            Math.min(1, birth + childSpan),
            alpha * 0.84,
          );
        }
      }
    }

    const baseAngleH = xDir < 0 ? Math.PI : 0;
    const signY = yDir;
    const plumeDefs = [
      { ox: 6, oy: 3, deg: 14, curve: 0.14, len: 54, delay: 0.0, alpha: 0.56 },
      { ox: 3, oy: 7, deg: 44, curve: -0.16, len: 38, delay: 0.12, alpha: 0.44 },
    ];
    for (let i = 0; i < plumeDefs.length; i++) {
      const def = plumeDefs[i];
      const rad = (def.deg * Math.PI) / 180;
      const ang = xDir < 0 ? baseAngleH - signY * rad : baseAngleH + signY * rad;
      const curve = (xDir < 0 ? -signY : signY) * def.curve;
      const sx = cornerX + xDir * Math.min(rx * 0.45 + def.ox * scale, W * 0.38);
      const sy = cornerY + yDir * Math.min(ry * 0.40 + def.oy * scale, H * 0.45);
      growPlume(
        sx,
        sy,
        ang,
        curve,
        def.len * scale * (0.94 + rng() * 0.12),
        0,
        def.delay,
        Math.min(1, def.delay + 0.82),
        def.alpha,
      );
    }

    return { x: cornerX, y: cornerY, span: maxRadius, gradient, grains, stems };
  }

  function strokeFrostCorner(ctx, corner, grow) {
    const amount = clamp(grow);
    if (amount <= 0.005) return;

    ctx.save();
    ctx.globalAlpha = clamp(grow * 0.92);
    ctx.fillStyle = corner.gradient;
    dot(ctx, corner.x, corner.y, corner.span * (0.35 + 0.65 * grow));
    ctx.restore();

    for (let gIdx = 0; gIdx < 2; gIdx++) {
      const white = gIdx === 1;
      const rgb = white ? COLORS.gouacheWhite : COLORS.periwinkleMid;
      const list = corner.grains[gIdx];
      for (let i = 0; i < list.length; i++) {
        const g = list[i];
        if (g.reach > grow * 1.08) continue;
        ctx.fillStyle = rgba(rgb, g.alpha * Math.sqrt(amount) * (white ? 1.1 : 0.78));
        dot(ctx, g.x, g.y, g.r);
      }
    }

    for (let sIdx = 0; sIdx < corner.stems.length; sIdx++) {
      const s = corner.stems[sIdx];
      if (s.depth > 1 || grow <= s.startGrow) continue;
      const p = clamp((grow - s.startGrow) / Math.max(0.05, s.endGrow - s.startGrow));
      const segCount = s.pts.length - 1;
      const drawSegs = segCount * p;
      ctx.strokeStyle = rgba(COLORS.lotusWash, s.alpha * amount * (s.depth === 0 ? 0.40 : 0.24));
      ctx.lineWidth = s.depth === 0 ? 4.2 : 2.2;
      ctx.beginPath();
      ctx.moveTo(s.pts[0][0], s.pts[0][1]);
      for (let i = 0; i < segCount && i < drawSegs; i++) {
        const frac = Math.min(1, drawSegs - i);
        ctx.lineTo(mix(s.pts[i][0], s.pts[i + 1][0], frac), mix(s.pts[i][1], s.pts[i + 1][1], frac));
      }
      ctx.stroke();
    }

    for (let sIdx = 0; sIdx < corner.stems.length; sIdx++) {
      const s = corner.stems[sIdx];
      if (grow <= s.startGrow) continue;
      const p = clamp((grow - s.startGrow) / Math.max(0.05, s.endGrow - s.startGrow));
      const segCount = s.pts.length - 1;
      const drawSegs = segCount * p;
      const rgb = s.depth === 0 ? '82,108,162' : '106,132,184';
      const stemAlpha = s.alpha * Math.sqrt(amount) * 0.72;
      for (let i = 0; i < segCount && i < drawSegs; i++) {
        const t = i / segCount;
        const frac = Math.min(1, drawSegs - i);
        const p0 = s.pts[i];
        const p1 = s.pts[i + 1];
        const baseW = s.depth === 0 ? 1.15 : 0.68;
        ctx.lineWidth = Math.max(0.38, baseW * (1 - t * 0.56));
        ctx.strokeStyle = rgba(rgb, stemAlpha * (1 - t * 0.52));
        line(ctx, p0[0], p0[1], mix(p0[0], p1[0], frac), mix(p0[1], p1[1], frac));
      }
    }

    ctx.strokeStyle = rgba(COLORS.gouacheWhite, 0.84 * Math.sqrt(amount));
    for (let sIdx = 0; sIdx < corner.stems.length; sIdx++) {
      const s = corner.stems[sIdx];
      if (s.depth !== 0 || grow <= s.startGrow) continue;
      const p = clamp((grow - s.startGrow) / Math.max(0.05, s.endGrow - s.startGrow));
      const segCount = s.pts.length - 1;
      const drawSegs = segCount * p * 0.78;
      ctx.lineWidth = 0.78;
      ctx.beginPath();
      ctx.moveTo(s.pts[0][0] - 0.5, s.pts[0][1] - 0.5);
      for (let i = 0; i < segCount && i < drawSegs; i++) {
        const frac = Math.min(1, drawSegs - i);
        ctx.lineTo(
          mix(s.pts[i][0], s.pts[i + 1][0], frac) - 0.5,
          mix(s.pts[i][1], s.pts[i + 1][1], frac) - 0.5,
        );
      }
      ctx.stroke();
    }

    ctx.fillStyle = rgba(COLORS.gouacheWhite, 0.90 * Math.sqrt(amount));
    ctx.beginPath();
    for (let sIdx = 0; sIdx < corner.stems.length; sIdx++) {
      const s = corner.stems[sIdx];
      if (s.depth === 0 || grow <= s.startGrow + 0.04) continue;
      const p = s.pts[0];
      const r = 0.95;
      ctx.moveTo(p[0] + r, p[1]);
      ctx.arc(p[0], p[1], r, 0, TAU);
    }
    ctx.fill();
  }

  const LAYERS = [
    { count: 96, size: [5.2, 11.2], alpha: [0.62, 0.88], fall: [12, 24] },
    { count: 44, size: [15, 29], alpha: [0.70, 0.92], fall: [20, 36] },
    { count: 22, size: [26, 48], alpha: [0.46, 0.70], fall: [34, 54] },
  ];

  function spawnStageX(layer, width) {
    if (layer === 2) return random(width * 0.46, width * 1.03);
    if (Math.random() < 0.74) return random(width * 0.36, width * 1.03);
    return random(0, width * 0.42);
  }

  function makeFlake(layer, index, width, height) {
    const spec = LAYERS[layer];
    return {
      x: spawnStageX(layer, width),
      y: random(0, height),
      size: random(spec.size[0], spec.size[1]),
      alpha: random(spec.alpha[0], spec.alpha[1]),
      vy: random(spec.fall[0], spec.fall[1]),
      angle: random(0, TAU),
      spin: random(0.22, 0.50) * (Math.random() < 0.5 ? -1 : 1),
      phase: random(0, TAU),
      tumble: random(0, TAU),
      tumbleRate: random(0.55, 1.15),
      sx: 0,
      sy: 0,
      form: Math.floor(random(0, 4)),
      cross: layer === 1 && index < 8,
    };
  }

  const isLightTheme = () => Boolean(document.body && document.body.classList.contains('theme-light'));
  const isFocusedWindow = () => {
    if (typeof document === 'object' && document && typeof document.hasFocus === 'function') {
      try {
        return document.hasFocus();
      } catch {
        return true;
      }
    }
    return true;
  };

  let reducedMotionMq = null;
  let cachedReducedMotion = false;
  if (typeof window === 'object' && window && typeof window.matchMedia === 'function') {
    try {
      reducedMotionMq = window.matchMedia('(prefers-reduced-motion: reduce)');
      cachedReducedMotion = Boolean(reducedMotionMq && reducedMotionMq.matches);
    } catch {
      reducedMotionMq = null;
    }
  }

  let dead = false;
  let windowFocused = typeof options.assumeFocused === 'boolean' ? options.assumeFocused : isFocusedWindow();
  let stageIntersecting = true;
  let stageEl = null;
  let composerFrameEl = null;
  let composerCardEl = null;
  let editorEl = null;
  let editorRemoveListener = null;

  let stageSurf = null;
  let foreSurf = null;
  let foreOffsetX = 0;
  let ridgeSurf = null;
  let frostSurf = null;

  let ridgeCacheCanvas = null;
  let ridgeCacheCtx = null;
  let ridgeCacheW = -1;
  let ridgeCacheH = -1;
  let ridgeCacheDpr = 0;
  let ridgeBodyGrad = null;
  let ridgeStrokeGrad = null;
  let ridgeGradKey = '';
  let ridgeDirty = true;
  let ridgeSettled = true;
  let ridgePresented = false;
  let puffsHadActive = false;

  const pools = [[], [], []];
  const puffs = [];
  let ridgeWidth = 0;
  let ridgeRadius = 17;
  let ridgeStep = 1;
  let heights = new Float32Array(1);
  let targets = new Float32Array(1);
  let corners = new Float32Array(1);
  let peaks = [];
  let ridgeGrains = [];
  let cardCorners = [[13, 13], [13, 13], [13, 13], [13, 13]];
  let frostScene = null;
  let frostDrawn = -1;
  let frostInitialized = false;
  let melt = 1;
  let cachedEditorLen = 0;
  let cachedMeltTarget = 1;
  let lastTextLen = 0;

  let stageRect = { left: 0, top: 0, width: 0, height: 0 };
  let composerRect = { left: 0, top: 0, width: 0, height: 0 };
  let rectsDirty = true;
  let lastRectRefreshAt = -Infinity;
  let staticFrameDirty = true;
  const nowMs = () =>
    typeof performance === 'object' && performance && typeof performance.now === 'function'
      ? performance.now()
      : Date.now();
  let clock = 0;
  let pendingResize = false;
  let frameId = null;
  let inRafDispatch = false;
  let rafSyncDetected = false;
  let lastFrame = null;
  let lastRenderAt = -Infinity;
  let lastDeposit = -Infinity;
  let lastPuff = -Infinity;
  let hiddenReleaseTimer = null;
  let brushDistance = 0;
  const brush = { active: false, x: 0, y: 0, id: -1, stamp: 0 };
  const pointer = { active: false, x: 0, y: 0, vx: 0, vy: 0, stamp: 0, motionUntil: 0 };
  const wake = { x: 0, y: 0, speed: 0, life: 0 };

  let resizeObserver = null;
  let intersectionObserver = null;
  const globalListeners = [];

  function addGlobalListener(target, type, handler, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler, opts);
    globalListeners.push(() => {
      try {
        target.removeEventListener(type, handler, opts);
      } catch {
        // 忽略解绑异常
      }
    });
  }

  function createTaggedCanvas(role) {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('data-dxl-snow', role);
    canvas.setAttribute('aria-hidden', 'true');
    if (canvas.style) {
      canvas.style.pointerEvents = 'none';
    }
    return canvas;
  }

  function makeSurface(canvas) {
    return {
      canvas,
      ctx: safeGetContext(canvas),
      w: -1,
      h: -1,
      dpr: 0,
      sx: 1,
      sy: 1,
    };
  }

  function readEditorTextLength() {
    if (!editorEl) return 0;
    const raw = typeof editorEl.value === 'string' ? editorEl.value : editorEl.textContent || '';
    return raw.trim().length;
  }

  function refreshEditorMetrics() {
    cachedEditorLen = readEditorTextLength();
    cachedMeltTarget = 1 - Math.min(1, cachedEditorLen / 24) * 0.94;
    return cachedEditorLen;
  }

  function isStageBlocked(el) {
    if (!el) return false;
    if (
      document.body &&
      (document.body.getAttribute('data-has-browser-hole') === 'true' ||
        document.body.getAttribute('data-has-drawer-browser-hole') === 'true') &&
      typeof el.getAttribute === 'function' &&
      el.getAttribute('data-browser-hole') === 'true'
    ) {
      return true;
    }
    if (typeof el.getAttribute === 'function' && el.getAttribute('data-browser-hole') === 'true') {
      return true;
    }
    if (typeof el.querySelector !== 'function') return false;
    return Boolean(el.querySelector('[data-browser-hole="true"]'));
  }

  function isExcludedComposer(candidate) {
    if (!candidate) return true;
    if (typeof candidate.closest !== 'function') return false;
    return Boolean(
      candidate.closest('[role="dialog"]') ||
        candidate.closest('[aria-modal="true"]') ||
        candidate.closest('[data-testid="aux-pane-floating-composer-host"]') ||
        candidate.closest('[data-side-panel-focus-scope="true"]'),
    );
  }

  function findComposerElements(stage) {
    let frame = null;
    if (stage && typeof stage.querySelector === 'function') {
      frame = stage.querySelector('#antigravity\\.agentSidePanelInputBox');
    }
    if (!frame && typeof document.getElementById === 'function') {
      const candidate = document.getElementById('antigravity.agentSidePanelInputBox');
      if (candidate && !isExcludedComposer(candidate)) {
        frame = candidate;
      }
    }
    if (!frame) {
      return { frame: null, card: null, editor: null };
    }
    const card =
      (typeof frame.querySelector === 'function' && frame.querySelector('.surface-composer-card')) ||
      frame;
    const editor =
      (typeof frame.querySelector === 'function' &&
        (frame.querySelector('textarea') ||
          frame.querySelector('[contenteditable="true"]') ||
          frame.querySelector('[role="textbox"]'))) ||
      null;
    return { frame, card, editor };
  }

  function detachEditor() {
    if (editorRemoveListener) {
      editorRemoveListener();
      editorRemoveListener = null;
    }
    editorEl = null;
    cachedEditorLen = 0;
    cachedMeltTarget = 1;
    lastTextLen = 0;
  }

  function attachEditor(nextEditor) {
    if (editorEl === nextEditor) return;
    detachEditor();
    editorEl = nextEditor;
    lastTextLen = refreshEditorMetrics();
    const boundEditor = nextEditor;
    if (!boundEditor || typeof boundEditor.addEventListener !== 'function') return;
    const onInput = () => {
      if (dead) return;
      const len = refreshEditorMetrics();
      if (!isActive()) {
        lastTextLen = len;
        staticFrameDirty = true;
        return;
      }
      if (!cachedReducedMotion && len > lastTextLen && ridgeWidth > 28) {
        const cx = ridgeWidth * random(0.18, 0.82);
        const first = Math.max(1, Math.ceil((cx - 32) / ridgeStep));
        const last = Math.min(heights.length - 2, Math.floor((cx + 32) / ridgeStep));
        for (let i = first; i <= last; i++) {
          const d = i * ridgeStep - cx;
          heights[i] *= 1 - 0.14 * Math.exp((-d * d) / 260);
        }
        ridgeDirty = true;
        ridgeSettled = false;
        emitPuff(6, cx, random(-22, 22), 22);
      }
      lastTextLen = len;
      if (cachedReducedMotion) {
        if (Math.abs(melt - cachedMeltTarget) > 0.002) {
          melt = cachedMeltTarget;
          drawFrost();
        }
      } else {
        schedule();
      }
    };
    boundEditor.addEventListener('input', onInput);
    boundEditor.addEventListener('compositionend', onInput);
    editorRemoveListener = () => {
      try {
        boundEditor.removeEventListener('input', onInput);
        boundEditor.removeEventListener('compositionend', onInput);
      } catch {
        // 忽略解绑异常
      }
    };
  }

  function clearHiddenReleaseTimer() {
    if (hiddenReleaseTimer !== null) {
      clearTimeout(hiddenReleaseTimer);
      hiddenReleaseTimer = null;
    }
  }

  function dropIdleRidgeCache() {
    if (ridgeCacheCanvas) {
      ridgeCacheCanvas.width = 0;
      ridgeCacheCanvas.height = 0;
      ridgeCacheCanvas = null;
      ridgeCacheCtx = null;
    }
    ridgeCacheW = -1;
    ridgeCacheH = -1;
    ridgeCacheDpr = 0;
    ridgeBodyGrad = null;
    ridgeStrokeGrad = null;
    ridgeGradKey = '';
  }

  function releaseRidgeCache() {
    dropIdleRidgeCache();
    ridgeDirty = true;
    ridgePresented = false;
  }

  function shrinkBackingOnly(surf) {
    if (!surf || !surf.canvas) return;
    surf.canvas.width = 0;
    surf.canvas.height = 0;
    // 保留 surf.w / surf.h 以便恢复可见后粒子按旧逻辑尺寸重映射，仅归零 dpr 强制重建后备像素
    surf.dpr = 0;
    surf.sx = 1;
    surf.sy = 1;
  }

  function releaseBackingStores() {
    hiddenReleaseTimer = null;
    if (!dead && !document.hidden) return;
    shrinkBackingOnly(stageSurf);
    shrinkBackingOnly(foreSurf);
    shrinkBackingOnly(ridgeSurf);
    shrinkBackingOnly(frostSurf);
    releaseRidgeCache();
    releaseAtlas();
    frostScene = null;
    frostDrawn = -1;
    pendingResize = true;
    staticFrameDirty = true;
  }

  function unmountStageCanvases() {
    if (stageSurf && stageSurf.canvas) {
      stageSurf.canvas.remove();
    }
    if (foreSurf && foreSurf.canvas) {
      foreSurf.canvas.remove();
    }
    if (resizeObserver && stageEl) {
      try {
        resizeObserver.unobserve(stageEl);
      } catch {
        // 忽略取消观察异常
      }
    }
    if (intersectionObserver && stageEl) {
      try {
        intersectionObserver.unobserve(stageEl);
      } catch {
        // 忽略取消观察异常
      }
    }
    stageSurf = null;
    foreSurf = null;
    foreOffsetX = 0;
    stageEl = null;
    stageIntersecting = true;
  }

  function unmountComposerCanvases() {
    if (ridgeSurf && ridgeSurf.canvas) {
      ridgeSurf.canvas.remove();
    }
    if (frostSurf && frostSurf.canvas) {
      frostSurf.canvas.remove();
    }
    if (resizeObserver) {
      if (composerFrameEl) {
        try {
          resizeObserver.unobserve(composerFrameEl);
        } catch {
          // 忽略取消观察异常
        }
      }
      if (composerCardEl && composerCardEl !== composerFrameEl) {
        try {
          resizeObserver.unobserve(composerCardEl);
        } catch {
          // 忽略取消观察异常
        }
      }
    }
    detachEditor();
    releaseRidgeCache();
    ridgeSurf = null;
    frostSurf = null;
    composerFrameEl = null;
    composerCardEl = null;
    frostScene = null;
    frostDrawn = -1;
    frostInitialized = false;
    ridgeWidth = 0;
  }

  function ensureResizeObserver() {
    if (resizeObserver || typeof ResizeObserver !== 'function') return resizeObserver;
    resizeObserver = new ResizeObserver(() => {
      pendingResize = true;
      rectsDirty = true;
      staticFrameDirty = true;
      schedule();
    });
    return resizeObserver;
  }

  function ensureIntersectionObserver() {
    if (intersectionObserver || typeof IntersectionObserver !== 'function') return intersectionObserver;
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (dead || !Array.isArray(entries) || entries.length === 0 || !stageEl) return;
        let matched = null;
        for (let i = entries.length - 1; i >= 0; i--) {
          if (entries[i] && entries[i].target === stageEl) {
            matched = entries[i];
            break;
          }
        }
        if (!matched) return;
        const nextVis = Boolean(matched.isIntersecting);
        if (nextVis === stageIntersecting) return;
        stageIntersecting = nextVis;
        if (!stageIntersecting) {
          stopClock();
          resetPointer();
        } else if (isActive()) {
          pendingResize = true;
          rectsDirty = true;
          staticFrameDirty = true;
          schedule();
        }
      },
      { threshold: 0 },
    );
    return intersectionObserver;
  }

  function mountStage(nextStage) {
    if (
      stageEl === nextStage &&
      stageSurf &&
      stageSurf.canvas.isConnected &&
      stageSurf.canvas.parentElement === nextStage &&
      foreSurf &&
      foreSurf.canvas.isConnected &&
      foreSurf.canvas.parentElement === nextStage
    ) {
      return;
    }
    unmountStageCanvases();
    if (!nextStage || isStageBlocked(nextStage)) return;
    stageEl = nextStage;
    const stale = nextStage.querySelectorAll('canvas[data-dxl-snow="stage"], canvas[data-dxl-snow="stage-fore"]');
    for (let i = 0; i < stale.length; i++) stale[i].remove();
    const backCanvas = createTaggedCanvas('stage');
    const foreCanvas = createTaggedCanvas('stage-fore');
    nextStage.prepend(backCanvas);
    nextStage.appendChild(foreCanvas);
    stageSurf = makeSurface(backCanvas);
    foreSurf = makeSurface(foreCanvas);
    const ro = ensureResizeObserver();
    if (ro) ro.observe(nextStage);
    const io = ensureIntersectionObserver();
    if (io) io.observe(nextStage);
    pendingResize = true;
    rectsDirty = true;
    staticFrameDirty = true;
  }

  function mountComposer(nextFrame, nextCard, nextEditor) {
    const resolvedCard = nextCard || nextFrame;
    const intact =
      composerFrameEl === nextFrame &&
      composerCardEl === resolvedCard &&
      ridgeSurf &&
      ridgeSurf.canvas.isConnected &&
      ridgeSurf.canvas.parentElement === nextFrame &&
      frostSurf &&
      frostSurf.canvas.isConnected &&
      frostSurf.canvas.parentElement === resolvedCard;
    if (intact) {
      attachEditor(nextEditor);
      return;
    }
    unmountComposerCanvases();
    if (!nextFrame) return;
    composerFrameEl = nextFrame;
    composerCardEl = resolvedCard;
    const stale = nextFrame.querySelectorAll('canvas[data-dxl-snow="composer"], canvas[data-dxl-snow="frost"]');
    for (let i = 0; i < stale.length; i++) stale[i].remove();
    const ridgeCanvas = createTaggedCanvas('composer');
    if (ridgeCanvas.style) {
      ridgeCanvas.style.position = 'absolute';
      ridgeCanvas.style.left = '-18px';
      ridgeCanvas.style.top = '-129px';
    }
    nextFrame.appendChild(ridgeCanvas);
    ridgeSurf = makeSurface(ridgeCanvas);

    const frostCanvas = createTaggedCanvas('frost');
    if (frostCanvas.style) {
      frostCanvas.style.position = 'absolute';
      frostCanvas.style.inset = '0';
    }
    composerCardEl.prepend(frostCanvas);
    frostSurf = makeSurface(frostCanvas);

    const ro = ensureResizeObserver();
    if (ro) {
      ro.observe(composerFrameEl);
      if (composerCardEl !== composerFrameEl) ro.observe(composerCardEl);
    }
    attachEditor(nextEditor);
    pendingResize = true;
    rectsDirty = true;
    staticFrameDirty = true;
  }

  function syncPools(oldW, oldH) {
    if (!stageSurf || stageSurf.w <= 0 || stageSurf.h <= 0) return;
    const narrowFactor = stageSurf.w < 680 ? 0.52 : 1;
    const area = Math.max(0, stageSurf.w * stageSurf.h) / (1440 * 900);
    const factor = clamp(Math.pow(area, 0.43), 0.36, 1.65) * narrowFactor;
    for (let layer = 0; layer < pools.length; layer++) {
      const pool = pools[layer];
      if (oldW > 0 && oldH > 0 && (oldW !== stageSurf.w || oldH !== stageSurf.h)) {
        for (let i = 0; i < pool.length; i++) {
          pool[i].x *= stageSurf.w / oldW;
          pool[i].y *= stageSurf.h / oldH;
        }
      }
      const targetCount = layer === 2 && stageSurf.w < 680 ? 0 : Math.round(LAYERS[layer].count * factor);
      if (pool.length > targetCount) pool.length = targetCount;
      while (pool.length < targetCount) {
        pool.push(makeFlake(layer, pool.length, stageSurf.w, stageSurf.h));
      }
    }
  }

  function buildRidge(keepDeformation) {
    const oldH = heights;
    const oldTarget = targets;
    const intervals = Math.max(1, Math.ceil(ridgeWidth));
    ridgeStep = ridgeWidth > 0 ? ridgeWidth / intervals : 1;
    heights = new Float32Array(intervals + 1);
    targets = new Float32Array(intervals + 1);
    corners = new Float32Array(intervals + 1);
    const cap = 14.5;
    let deformed = false;

    for (let i = 0; i <= intervals; i++) {
      const x = i * ridgeStep;
      const dist = Math.max(0, Math.min(x, ridgeWidth - x));
      corners[i] =
        dist < ridgeRadius
          ? ridgeRadius - Math.sqrt(Math.max(0, ridgeRadius * ridgeRadius - (ridgeRadius - dist) * (ridgeRadius - dist)))
          : 0;
      if (ridgeWidth > 0) {
        const raw =
          (5.8 +
            2.4 * Math.sin(0.028 * x + 0.8) +
            1.4 * Math.sin(0.071 * x + 2.6) +
            0.75 * Math.sin(0.16 * x + 0.4) +
            1.6 * Math.pow(Math.cos((TAU * x) / ridgeWidth), 2)) *
          smoothstep(0, 24, dist);
        targets[i] = clamp(raw, 0, cap);
      }
      let offset = 0;
      if (keepDeformation && oldH.length > 2) {
        const idx = (i / intervals) * (oldH.length - 1);
        const low = Math.floor(idx);
        const high = Math.min(low + 1, oldH.length - 1);
        offset = mix(oldH[low] - oldTarget[low], oldH[high] - oldTarget[high], idx - low);
      }
      heights[i] = targets[i] > 0 ? clamp(targets[i] + offset, 0, cap + 3) : 0;
      if (Math.abs(heights[i] - targets[i]) > 0.04) deformed = true;
    }

    peaks = [];
    if (ridgeWidth >= 28) {
      const first = Math.ceil(13 / ridgeStep);
      const last = Math.min(intervals, Math.floor((ridgeWidth - 13) / ridgeStep));
      for (let band = 0; band < 8; band++) {
        const start = Math.round(mix(first, last, band / 8));
        const end = Math.round(mix(first, last, (band + 1) / 8));
        let best = start;
        for (let i = start + 1; i <= end; i++) {
          if (targets[i] - corners[i] > targets[best] - corners[best]) best = i;
        }
        peaks.push(best);
      }
    }

    ridgeGrains = [];
    if (ridgeWidth >= 28) {
      const grainRng = mulberry32(9187);
      const count = Math.round(ridgeWidth * 0.26);
      for (let g = 0; g < count; g++) {
        ridgeGrains.push({
          u: 0.04 + grainRng() * 0.92,
          v: 0.16 + grainRng() * 0.72,
          r: 0.55 + grainRng() * 1.15,
          light: grainRng() < 0.68,
        });
      }
    }
    ridgeDirty = true;
    ridgeSettled = !deformed;
    ridgePresented = false;
    ridgeGradKey = '';
  }

  function refreshRectsIfNeeded(forceOrNow) {
    const curNow = typeof forceOrNow === 'number' ? forceOrNow : nowMs();
    if (!rectsDirty && curNow - lastRectRefreshAt < 350) return;
    rectsDirty = false;
    lastRectRefreshAt = curNow;
    if (stageEl) stageRect = getSafeRect(stageEl);
    if (composerFrameEl) composerRect = getSafeRect(composerFrameEl);
  }

  function readLayout() {
    if (document.hidden) {
      pendingResize = true;
      return;
    }
    pendingResize = false;
    rectsDirty = false;
    lastRectRefreshAt = nowMs();
    const rawDpr = (typeof window === 'object' && window && window.devicePixelRatio) || 1;
    const stageDpr = Math.min(1.5, rawDpr);
    const uiDpr = Math.min(2, rawDpr);
    let anyChanged = false;

    if (stageEl && stageSurf && foreSurf) {
      const oldW = stageSurf.w;
      const oldH = stageSurf.h;
      stageRect = getSafeRect(stageEl);
      const w = Math.max(0, Math.round(stageRect.width));
      const h = Math.max(0, Math.round(stageRect.height));
      const changed = resizeSurface(stageSurf, w, h, stageDpr);
      const nextOffset = w < 680 ? w : Math.max(0, Math.floor(w * 0.46) - 24);
      const nextForeW = Math.max(0, w - nextOffset);
      if (foreOffsetX !== nextOffset) {
        foreOffsetX = nextOffset;
        anyChanged = true;
      }
      if (foreSurf.canvas.style) {
        foreSurf.canvas.style.left = `${foreOffsetX}px`;
      }
      const foreChanged = resizeSurface(foreSurf, nextForeW, h, stageDpr);
      if (changed || foreChanged) {
        anyChanged = true;
        syncPools(oldW, oldH);
      }
    }
    if (composerFrameEl && ridgeSurf && frostSurf) {
      const oldW = ridgeWidth;
      const oldR = ridgeRadius;
      composerRect = getSafeRect(composerFrameEl);
      const cardRect = getSafeRect(composerCardEl || composerFrameEl);
      ridgeWidth = Math.max(0, composerRect.width);
      const frameStyle = getSafeStyle(composerFrameEl);
      const rawRad = (frameStyle && frameStyle.borderTopLeftRadius ? String(frameStyle.borderTopLeftRadius) : '17px').split(/\s+/)[0];
      ridgeRadius = Math.min(ridgeWidth / 2, radiusValue(rawRad, ridgeWidth));
      const ridgeResized = resizeSurface(ridgeSurf, ridgeWidth + PAD * 2, RIDGE_HEIGHT, uiDpr);
      const shapeChanged = oldW !== ridgeWidth || oldR !== ridgeRadius;
      if (shapeChanged || heights.length <= 1) {
        anyChanged = true;
        buildRidge(oldW > 0);
        if (oldW > 0 && oldW !== ridgeWidth) {
          const ratio = ridgeWidth / oldW;
          for (let i = 0; i < puffs.length; i++) puffs[i].x *= ratio;
        }
      } else if (ridgeResized) {
        // 后台同尺寸恢复时保留雪脊形变，仅标脏重绘
        anyChanged = true;
        ridgeDirty = true;
        ridgePresented = false;
        ridgeGradKey = '';
      }
      const nextCorners = cardRadii(getSafeStyle(composerCardEl || composerFrameEl), cardRect.width, cardRect.height);
      const changedCorners = String(nextCorners) !== String(cardCorners);
      cardCorners = nextCorners;
      const frostChanged = resizeSurface(frostSurf, cardRect.width, cardRect.height, uiDpr);
      if (frostChanged || changedCorners) {
        anyChanged = true;
        frostScene = null;
        frostDrawn = -1;
      }
    }
    if (anyChanged) {
      staticFrameDirty = true;
    }
  }

  function deposit(x, amount) {
    const first = Math.max(1, Math.ceil((x - 12) / ridgeStep));
    const last = Math.min(heights.length - 2, Math.floor((x + 12) / ridgeStep));
    let changed = false;
    for (let i = first; i <= last; i++) {
      if (targets[i] <= 0) continue;
      const d = i * ridgeStep - x;
      const room = Math.max(0, targets[i] + 0.65 - heights[i]);
      const add = Math.min(room, amount * Math.exp((-d * d) / 50));
      if (add > 0.01) {
        heights[i] += add;
        changed = true;
      }
    }
    if (changed) {
      ridgeDirty = true;
      ridgeSettled = false;
    }
  }

  function excavate(x, dx) {
    if (!ridgeWidth) return 0;
    const force = clamp(Math.abs(dx) / 16, 0.28, 1.35);
    const first = Math.max(1, Math.ceil((x - 24) / ridgeStep));
    const last = Math.min(heights.length - 2, Math.floor((x + 24) / ridgeStep));
    let removed = 0;
    for (let i = first; i <= last; i++) {
      const d = i * ridgeStep - x;
      const floorH = targets[i] * 0.22;
      const avail = Math.max(0, heights[i] - floorH);
      const cut = Math.min(avail, 1.45 * force * Math.exp((-d * d) / (2 * 14 * 14)));
      heights[i] -= cut;
      removed += cut;
    }
    const crest = x + Math.sign(dx || 1) * 19;
    const crestStart = Math.max(1, Math.ceil((crest - 16) / ridgeStep));
    const crestEnd = Math.min(heights.length - 2, Math.floor((crest + 16) / ridgeStep));
    let weights = 0;
    for (let i = crestStart; i <= crestEnd; i++) {
      if (targets[i] > 0) weights += Math.exp(-Math.pow(i * ridgeStep - crest, 2) / 112);
    }
    if (weights > 0 && removed > 0) {
      for (let i = crestStart; i <= crestEnd; i++) {
        if (targets[i] <= 0) continue;
        heights[i] = Math.min(
          targets[i] + 4.5,
          heights[i] + (0.42 * removed * Math.exp(-Math.pow(i * ridgeStep - crest, 2) / 112)) / weights,
        );
      }
    }
    if (removed > 0.01) {
      ridgeDirty = true;
      ridgeSettled = false;
    }
    return removed * ridgeStep;
  }

  function emitPuff(count, x, drift, spread) {
    if (!ridgeWidth || cachedReducedMotion) return;
    if (puffs.length + count > 260) puffs.splice(0, puffs.length + count - 260);
    for (let i = 0; i < count; i++) {
      const origin = clamp(x + random(-spread, spread) + random(-4, 4), 0, ridgeWidth);
      const j = clamp(Math.round(origin / ridgeStep), 0, heights.length - 1);
      const crystalPuff = Math.random() < 0.30;
      const radius = random(2.2, 5.2);
      puffs.push({
        x: origin,
        y: BASE + corners[j] - heights[j] - 1,
        vx: random(-22, 22) + drift * 0.35,
        vy: -random(24, 66),
        size: crystalPuff ? random(6, 11) : radius * 2,
        crystal: crystalPuff,
        angle: random(0, TAU),
        spin: random(-2.5, 2.5),
        life: random(0.42, 0.85),
        age: 0,
        alpha: random(0.60, 0.95),
        form: Math.floor(random(0, crystalPuff ? 4 : 2)),
      });
    }
    puffsHadActive = true;
  }

  function updateStage(dt, ts) {
    if (!stageSurf || stageSurf.w <= 0 || stageSurf.h <= 0) return;
    const W = stageSurf.w;
    const H = stageSurf.h;
    const damping = Math.pow(0.94, dt * 60);
    pointer.vx *= damping;
    pointer.vy *= damping;
    const pointerVelSq = pointer.vx * pointer.vx + pointer.vy * pointer.vy;
    const hasPointer = pointer.active && ts < pointer.motionUntil;
    if (!hasPointer) {
      pointer.vx = 0;
      pointer.vy = 0;
    }
    const hasWake = wake.life > 0.01;
    const offsetX = composerRect.left - stageRect.left;
    const ridgeY = composerRect.top - stageRect.top;

    for (let layer = 0; layer < pools.length; layer++) {
      const pool = pools[layer];
      const windScale = 0.70 + 0.28 * layer;
      for (let idx = 0; idx < pool.length; idx++) {
        const f = pool[idx];
        const oldY = f.y;
        const wind =
          -6.5 +
          9 * Math.sin(f.y * 0.008 + clock * 0.55) * Math.cos(f.x * 0.005 - clock * 0.35) +
          4.5 * Math.sin(clock * 0.28 + f.phase);
        f.sx *= damping;
        f.sy *= damping;
        if (hasPointer) {
          const dx = f.x - pointer.x;
          const dy = f.y - pointer.y;
          const distSq = dx * dx + dy * dy;
          if (distSq < 12100 && distSq > 0.0001) {
            const dist = Math.sqrt(distSq);
            const strength = 1 - smoothstep(0, 110, dist);
            const vel = Math.sqrt(pointerVelSq);
            const push = strength * Math.min(420, vel * 0.67);
            const swirl = strength * clamp((pointer.vx * dy - pointer.vy * dx) / dist, -400, 400) * 0.36;
            f.sx += ((dx * push - dy * swirl) / dist + pointer.vx * strength * 0.12) * dt;
            f.sy += ((dy * push + dx * swirl) / dist + pointer.vy * strength * 0.12) * dt;
          }
        }
        if (hasWake) {
          const dx = f.x - wake.x;
          const dy = f.y - wake.y;
          const distSq = dx * dx + dy * dy;
          if (distSq < 12996) {
            const dist = Math.sqrt(distSq);
            const force = (1 - smoothstep(0, 114, dist)) * wake.life;
            f.sx += wake.speed * force * dt;
            f.sy -= 120 * force * dt;
          }
        }
        f.x += (wind * windScale + f.sx) * dt;
        f.y += (f.vy + f.sy) * dt;
        f.angle += f.spin * dt;
        f.tumble += f.tumbleRate * dt;

        if (layer === 0 && ridgeWidth > 28 && !ridgeSettled && clock - lastDeposit > 0.45) {
          const lx = f.x - offsetX;
          if (lx > 24 && lx < ridgeWidth - 24) {
            const i = clamp(Math.round(lx / ridgeStep), 0, heights.length - 1);
            const top = ridgeY + corners[i] - heights[i];
            if (oldY < top && f.y >= top && Math.random() < 0.32) {
              deposit(lx, random(0.24, 0.50));
              lastDeposit = clock;
              f.y = -f.size;
              f.x = spawnStageX(layer, W);
            }
          }
        }

        const margin = f.size;
        if (f.y > H + margin) {
          f.y = -margin;
          f.x = spawnStageX(layer, W);
          f.sx = 0;
          f.sy = 0;
        } else if (f.y < -margin * 2) {
          f.y = H + margin;
        }
        if (layer === 2) {
          if (f.x < W * 0.43 - margin) f.x = W + margin;
          else if (f.x > W + margin * 1.5) f.x = W * 0.48;
        } else {
          if (f.x < -margin) f.x = W + margin;
          else if (f.x > W + margin) f.x = -margin;
        }
      }
    }
  }

  function updateRidge(dt) {
    if (ridgeWidth > 0 && !ridgeSettled) {
      const end = heights.length - 1;
      let maxDelta = 0;
      for (let round = 0; round < 3; round++) {
        const dir = round === 1 ? -1 : 1;
        for (let j = 0; j < end; j++) {
          const i = dir === 1 ? j : end - 1 - j;
          const diff = heights[i] - heights[i + 1];
          if (Math.abs(diff) <= 1.15) continue;
          const amount = (diff - Math.sign(diff) * 1.15) * 0.35;
          heights[i] -= amount;
          heights[i + 1] += amount;
          const absA = Math.abs(amount);
          if (absA > maxDelta) maxDelta = absA;
        }
        heights[0] = 0;
        heights[end] = 0;
      }
      let maxDev = 0;
      for (let i = 1; i < end; i++) {
        const diff = targets[i] - heights[i];
        if (diff > 0) {
          const stepH = Math.min(diff, 0.15 * dt);
          heights[i] += stepH;
          if (stepH > maxDelta) maxDelta = stepH;
        } else if (diff < 0) {
          const stepH = Math.min(-diff, 0.23 * dt);
          heights[i] -= stepH;
          if (stepH > maxDelta) maxDelta = stepH;
        }
        const dev = Math.abs(targets[i] - heights[i]);
        if (dev > maxDev) maxDev = dev;
      }
      if (maxDev <= 0.04) {
        for (let i = 1; i < end; i++) heights[i] = targets[i];
        ridgeSettled = true;
        ridgeDirty = true;
      } else if (maxDelta > 0.001) {
        ridgeDirty = true;
      }
    }

    if (puffs.length > 0) {
      const drag = Math.pow(0.95, dt * 60);
      let alive = 0;
      for (let i = 0; i < puffs.length; i++) {
        const p = puffs[i];
        p.age += dt;
        if (p.age >= p.life) continue;
        p.vx *= drag;
        p.vy = p.vy * drag + 62 * dt;
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.angle += p.spin * dt;
        puffs[alive++] = p;
      }
      puffs.length = alive;
    }
  }

  function updateFrost(dt) {
    const diff = cachedMeltTarget - melt;
    if (Math.abs(diff) <= 0.0005) {
      melt = cachedMeltTarget;
      return;
    }
    const rate = diff < 0 ? 3.4 : 1.1;
    melt += Math.sign(diff) * Math.min(Math.abs(diff), rate * dt);
  }

  function drawStage() {
    if (!stageSurf || !foreSurf || !stageSurf.ctx || !foreSurf.ctx) return;
    clearSurface(stageSurf);
    clearSurface(foreSurf);
    if (stageSurf.w <= 0 || stageSurf.h <= 0) return;
    const sprites = getAtlas();
    if (!sprites) return;
    const W = stageSurf.w;
    const H = stageSurf.h;
    const hasFore = foreSurf.w > 0 && foreSurf.h > 0;
    const sDprX = stageSurf.sx;
    const sDprY = stageSurf.sy;
    const fDprX = foreSurf.sx;
    const fDprY = foreSurf.sy;

    for (let layer = 0; layer < pools.length; layer++) {
      const pool = pools[layer];
      const spriteGroup = sprites[layer];
      for (let i = 0; i < pool.length; i++) {
        const f = pool[i];
        const u = f.x / W;
        const v = f.y / H;
        const vertical = clamp(f.y / 44) * clamp((H - f.y) / 60);
        const weight = 0.13 + 0.87 * smoothstep(0.24, 0.52, u);
        const faceDist = Math.hypot((u - 0.775) / 0.088, (v - 0.30) / 0.135);
        const faceSoft = layer === 0 ? 1 : 0.24 + 0.76 * smoothstep(0.45, 1.38, faceDist);
        const alpha = f.alpha * vertical * weight * faceSoft;
        if (alpha < 0.004) continue;
        const image = spriteGroup[f.form];
        const tumble = layer === 1 ? 0.74 + 0.26 * Math.cos(f.tumble) : 1;
        const extent = f.size * Math.SQRT1_2 + 1;
        const entry = (layer === 2 ? W * 0.46 : W * 0.50) + extent;
        const front = hasFore ? smoothstep(entry, entry + Math.max(18, W * 0.065), f.x) : 0;
        if (hasFore && (layer === 2 || f.cross)) {
          const fx = f.x - foreOffsetX;
          if (fx + extent > 0 && fx - extent < foreSurf.w) {
            drawSpriteFast(foreSurf.ctx, fDprX, fDprY, image, fx, f.y, f.size, f.angle, tumble, alpha * front);
          }
        }
        if (layer < 2) {
          drawSpriteFast(
            stageSurf.ctx,
            sDprX,
            sDprY,
            image,
            f.x,
            f.y,
            f.size,
            f.angle,
            tumble,
            alpha * (f.cross ? 1 - front : 1),
          );
        }
      }
    }
    resetSurfaceTransform(stageSurf);
    resetSurfaceTransform(foreSurf);
  }

  function topPath(ctx, offset, closed) {
    ctx.beginPath();
    ctx.moveTo(PAD, BASE + corners[0] - heights[0] + offset);
    for (let i = 1; i < heights.length; i++) {
      ctx.lineTo(PAD + i * ridgeStep, BASE + corners[i] - heights[i] + offset);
    }
    if (closed) {
      for (let i = heights.length - 1; i >= 0; i--) {
        ctx.lineTo(PAD + i * ridgeStep, BASE + corners[i] + offset);
      }
      ctx.closePath();
    }
  }

  function ensureRidgeCache() {
    if (!ridgeSurf || ridgeSurf.w <= 0 || ridgeSurf.h <= 0) return false;
    let allocated = false;
    if (!ridgeCacheCanvas) {
      ridgeCacheCanvas = document.createElement('canvas');
      ridgeCacheCtx = safeGetContext(ridgeCacheCanvas);
      allocated = true;
    }
    if (!ridgeCacheCtx) return false;
    if (allocated || ridgeCacheW !== ridgeSurf.w || ridgeCacheH !== ridgeSurf.h || ridgeCacheDpr !== ridgeSurf.dpr) {
      ridgeCacheW = ridgeSurf.w;
      ridgeCacheH = ridgeSurf.h;
      ridgeCacheDpr = ridgeSurf.dpr;
      ridgeCacheCanvas.width = ridgeSurf.canvas.width;
      ridgeCacheCanvas.height = ridgeSurf.canvas.height;
      if (typeof ridgeCacheCtx.setTransform === 'function') {
        ridgeCacheCtx.setTransform(ridgeSurf.sx, 0, 0, ridgeSurf.sy, 0, 0);
      }
      ridgeGradKey = '';
      // 新分配或重置尺寸的离屏缓冲为空画布，必须标脏以防把透明空画布直接盖到可见雪脊上
      ridgeDirty = true;
    }
    return true;
  }

  function drawRidgeGrainsBatch(ctx, maxIdx, matchLight, fillStyle) {
    ctx.fillStyle = fillStyle;
    ctx.beginPath();
    for (let gi = 0; gi < ridgeGrains.length; gi++) {
      const g = ridgeGrains[gi];
      if (g.light !== matchLight) continue;
      const j = clamp(Math.round(g.u * maxIdx), 0, maxIdx);
      const hr = heights[j];
      if (hr < 1.8) continue;
      const gx = PAD + j * ridgeStep;
      const gy = BASE + corners[j] - hr * (1 - g.v);
      ctx.moveTo(gx + g.r, gy);
      ctx.arc(gx, gy, g.r, 0, TAU);
    }
    ctx.fill();
  }

  function paintRidgeStatic(ctx, w, h) {
    ctx.clearRect(0, 0, w, h);
    if (ridgeWidth <= 0) return;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    let peak = 0;
    for (let i = 0; i < heights.length; i++) {
      peak = Math.max(peak, heights[i] - corners[i]);
    }
    if (peak <= 0.025) return;

    const gradKey = `${Math.round(ridgeWidth)}:${Math.round(peak * 10)}`;
    if (gradKey !== ridgeGradKey || !ridgeBodyGrad || !ridgeStrokeGrad) {
      ridgeGradKey = gradKey;
      ridgeBodyGrad = ctx.createLinearGradient(0, BASE - peak, 0, BASE + 1.0);
      ridgeBodyGrad.addColorStop(0, 'rgba(255,253,249,0.99)');
      ridgeBodyGrad.addColorStop(0.46, 'rgba(247,250,255,0.98)');
      ridgeBodyGrad.addColorStop(0.82, 'rgba(220,231,246,0.96)');
      ridgeBodyGrad.addColorStop(1, 'rgba(198,214,238,0.90)');

      ridgeStrokeGrad = ctx.createLinearGradient(PAD, 0, PAD + ridgeWidth, 0);
      ridgeStrokeGrad.addColorStop(0, 'rgba(93,118,171,0)');
      ridgeStrokeGrad.addColorStop(0.06, 'rgba(93,118,171,0.34)');
      ridgeStrokeGrad.addColorStop(0.94, 'rgba(93,118,171,0.34)');
      ridgeStrokeGrad.addColorStop(1, 'rgba(93,118,171,0)');
    }

    ctx.save();
    ctx.shadowColor = 'rgba(72,96,146,0.18)';
    ctx.shadowBlur = 5.5;
    ctx.shadowOffsetY = 2.0;
    topPath(ctx, 0.5, true);
    ctx.fillStyle = 'rgba(218,229,246,0.42)';
    ctx.fill();
    ctx.restore();

    topPath(ctx, 0, true);
    ctx.fillStyle = ridgeBodyGrad;
    ctx.fill();

    ctx.save();
    ctx.clip();
    // 2 批次合并绘制全部粉雪颗粒，取代 200 次独立 arc+fill
    const maxIdx = heights.length - 1;
    drawRidgeGrainsBatch(ctx, maxIdx, true, 'rgba(255,253,249,0.42)');
    drawRidgeGrainsBatch(ctx, maxIdx, false, 'rgba(134,156,200,0.16)');

    topPath(ctx, 1.4, false);
    ctx.strokeStyle = rgba(COLORS.gouacheWhite, 0.96);
    ctx.lineWidth = 2.0;
    ctx.stroke();
    ctx.restore();

    ctx.lineWidth = 0.80;
    ctx.strokeStyle = rgba(COLORS.gouacheWhite, 0.58);
    ctx.beginPath();
    for (let i = 0; i < peaks.length; i++) {
      const j = peaks[i];
      if (heights[j] < 1.8) continue;
      const x = PAD + j * ridgeStep;
      const y = BASE + corners[j] - heights[j] + 0.8;
      ctx.moveTo(x - 1.4, y);
      ctx.lineTo(x + 1.4, y);
      ctx.moveTo(x, y - 1.4);
      ctx.lineTo(x, y + 1.4);
    }
    ctx.stroke();

    ctx.strokeStyle = ridgeStrokeGrad;
    ctx.lineWidth = 0.85;
    topPath(ctx, 0, false);
    ctx.stroke();
  }

  function drawRidge() {
    if (!ridgeSurf || !ridgeSurf.ctx) return;
    if (ridgeWidth <= 0) {
      if (ridgePresented) {
        clearSurface(ridgeSurf);
        ridgePresented = false;
      }
      return;
    }
    const hasPuffs = puffs.length > 0;
    // 完全静止态：0 次 clearRect、0 次路径重算、0 次 shadowBlur
    if (!ridgeDirty && !hasPuffs && !puffsHadActive && ridgePresented) {
      return;
    }

    const ctx = ridgeSurf.ctx;
    const needCache = hasPuffs || puffsHadActive;
    if (needCache && ensureRidgeCache()) {
      if (ridgeDirty) {
        paintRidgeStatic(ridgeCacheCtx, ridgeCacheW, ridgeCacheH);
        ridgeDirty = false;
      }
      clearSurface(ridgeSurf);
      ctx.drawImage(ridgeCacheCanvas, 0, 0, ridgeSurf.w, ridgeSurf.h);
    } else {
      paintRidgeStatic(ctx, ridgeSurf.w, ridgeSurf.h);
      ridgeDirty = false;
      if (ridgeCacheCanvas) {
        // 无扬雪粒子时已直接绘制至主画布，立即释放离屏副本避免双份 RGBA 缓冲常驻显存
        dropIdleRidgeCache();
      }
    }
    ridgePresented = true;

    if (hasPuffs) {
      const sprites = getAtlas();
      if (sprites) {
        const rDprX = ridgeSurf.sx;
        const rDprY = ridgeSurf.sy;
        for (let i = 0; i < puffs.length; i++) {
          const p = puffs[i];
          const elapsed = p.age / p.life;
          const alpha = p.alpha * (1 - smoothstep(0.14, 1, elapsed));
          if (p.crystal) {
            drawSpriteFast(
              ctx,
              rDprX,
              rDprY,
              sprites[1][p.form],
              PAD + p.x,
              p.y,
              p.size * (0.95 + elapsed * 0.15),
              p.angle,
              1,
              alpha * 0.92,
            );
          } else {
            drawSpriteFast(
              ctx,
              rDprX,
              rDprY,
              sprites[3][p.form % 2],
              PAD + p.x,
              p.y,
              p.size * (1.15 + elapsed * 0.55),
              p.angle,
              1,
              alpha * 0.95,
            );
          }
        }
        resetSurfaceTransform(ridgeSurf);
      }
      puffsHadActive = true;
    } else {
      puffsHadActive = false;
    }
  }

  function buildFrost() {
    if (!frostSurf || !frostSurf.ctx || frostSurf.w <= 4 || frostSurf.h <= 4) return [];
    const W = frostSurf.w;
    const H = frostSurf.h;
    const baseScale = Math.min(1, (W * 0.92) / 238);
    if (!baseScale) return [];
    const specs = [
      [1, 7, 0.72, 0.52],
      [3, 23, 0.42, 0.42],
    ];
    const scene = [];
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      const cr = cardCorners[sp[0]] || [13, 13];
      scene.push({
        corner: makeWatercolorFrostCorner(frostSurf.ctx, sp[1], sp[0], W, H, cr[0], cr[1], baseScale * sp[2]),
        grow: sp[3],
      });
    }
    return scene;
  }

  function drawFrost() {
    if (!frostSurf || !frostSurf.ctx) return;
    const key = Math.round(melt * 220);
    if (key === frostDrawn) return;
    frostDrawn = key;
    clearSurface(frostSurf);
    if (!key || frostSurf.w <= 4 || frostSurf.h <= 4) return;
    if (!frostScene) frostScene = buildFrost();
    if (!frostScene.length) return;
    const ctx = frostSurf.ctx;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.save();
    roundPath(ctx, frostSurf.w, frostSurf.h, cardCorners, 0);
    ctx.clip();

    for (let i = 0; i < frostScene.length; i++) {
      const entry = frostScene[i];
      const corner = entry.corner;
      const grow = (key / 220) * entry.grow;
      strokeFrostCorner(ctx, corner, grow);
      const reach = corner.span * clamp(grow * 1.12);
      if (reach < 2) continue;
      const edges = [
        [0.85, COLORS.periwinkleMid, 0.26],
        [2.0, COLORS.gouacheWhite, 0.56],
      ];
      for (let e = 0; e < edges.length; e++) {
        const inset = edges[e][0];
        const rgb = edges[e][1];
        const op = edges[e][2];
        if (frostSurf.w <= inset * 2 || frostSurf.h <= inset * 2) continue;
        const edge = ctx.createRadialGradient(corner.x, corner.y, 0, corner.x, corner.y, reach);
        const alpha = op * clamp(grow * 1.5);
        edge.addColorStop(0, rgba(rgb, alpha));
        edge.addColorStop(0.56, rgba(rgb, alpha * 0.62));
        edge.addColorStop(1, rgba(rgb, 0));
        ctx.strokeStyle = edge;
        ctx.lineWidth = inset < 1 ? 1.0 : 0.80;
        roundPath(ctx, frostSurf.w, frostSurf.h, cardCorners, inset);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function renderAll() {
    drawStage();
    drawRidge();
    drawFrost();
    staticFrameDirty = false;
  }

  function isActive() {
    if (dead) return false;
    if (!isLightTheme()) return false;
    if (document.hidden) return false;
    if (!windowFocused) return false;
    if (stageEl && !stageIntersecting) return false;
    if (!stageEl && !composerFrameEl) return false;
    return true;
  }

  function stopClock() {
    if (frameId !== null) {
      const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
      cancel(frameId);
      frameId = null;
    }
    lastFrame = null;
    lastRenderAt = -Infinity;
  }

  function syncReducedMotionMelt() {
    if (cachedReducedMotion && Math.abs(melt - cachedMeltTarget) > 0.002) {
      melt = cachedMeltTarget;
      staticFrameDirty = true;
    }
  }

  function needsStaticRender() {
    syncReducedMotionMelt();
    if (staticFrameDirty) return true;
    if (ridgeSurf && ridgeDirty) return true;
    if (frostSurf && Math.round(melt * 220) !== frostDrawn) return true;
    return false;
  }

  function schedule() {
    if (dead || frameId !== null || !isActive()) return;
    if (cachedReducedMotion) {
      if (pendingResize) readLayout();
      if (needsStaticRender()) {
        renderAll();
      }
      return;
    }
    if (rafSyncDetected || inRafDispatch) {
      rafSyncDetected = true;
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      let ranSync = false;
      inRafDispatch = true;
      let id = null;
      try {
        id = requestAnimationFrame((ts) => {
          if (inRafDispatch) {
            ranSync = true;
          }
          tick(ts);
        });
      } finally {
        inRafDispatch = false;
      }
      if (ranSync) {
        rafSyncDetected = true;
        frameId = null;
      } else {
        frameId = id;
      }
    } else if (typeof setTimeout === 'function') {
      frameId = setTimeout(() => tick(nowMs()), 33);
    }
  }

  function tick(now) {
    frameId = null;
    if (!isActive()) return;
    if (pendingResize) readLayout();
    if (cachedReducedMotion) {
      if (needsStaticRender()) {
        renderAll();
      }
      return;
    }
    const ts = typeof now === 'number' ? now : nowMs();
    const pointerMoving = pointer.active && ts < pointer.motionUntil;
    const interactive = Boolean(
      puffs.length > 0 ||
        pointerMoving ||
        wake.life > 0.02 ||
        Math.abs(cachedMeltTarget - melt) > 0.005,
    );
    const minIntervalMs = interactive ? 16.4 : 33.2;
    if (lastRenderAt > 0 && ts - lastRenderAt < minIntervalMs) {
      schedule();
      return;
    }
    lastRenderAt = ts;
    const elapsed = lastFrame === null ? 0 : Math.max(0, (ts - lastFrame) / 1000);
    const dt = Math.min(elapsed, 0.05);
    lastFrame = ts;
    clock += dt;
    if (dt > 0) {
      updateRidge(dt);
      if (stageIntersecting) {
        updateStage(dt, ts);
      }
      wake.life = Math.max(0, wake.life - dt * 2.5);
      updateFrost(dt);
    }
    if (stageIntersecting) {
      drawStage();
    }
    drawRidge();
    drawFrost();
    staticFrameDirty = false;
    schedule();
  }

  function resetPointer() {
    pointer.active = false;
    pointer.vx = 0;
    pointer.vy = 0;
    pointer.motionUntil = 0;
    brush.active = false;
    brushDistance = 0;
  }

  function onPointerMove(event) {
    if (!isActive() || cachedReducedMotion || event.pointerType === 'touch') return;
    const perfNow = nowMs();
    if (pendingResize) readLayout();
    else refreshRectsIfNeeded(perfNow);
    const evTime = typeof event.timeStamp === 'number' ? event.timeStamp : perfNow;

    if (stageEl && stageIntersecting) {
      const cur = stageRect;
      if (
        event.clientX >= cur.left &&
        event.clientX <= cur.left + cur.width &&
        event.clientY >= cur.top &&
        event.clientY <= cur.top + cur.height
      ) {
        const x = event.clientX - cur.left;
        const y = event.clientY - cur.top;
        const dt = (evTime - pointer.stamp) / 1000;
        if (pointer.active && dt > 0 && dt < 0.15) {
          const denom = Math.max(0.008, dt);
          pointer.vx = mix(pointer.vx, clamp((x - pointer.x) / denom, -950, 950), 0.55);
          pointer.vy = mix(pointer.vy, clamp((y - pointer.y) / denom, -950, 950), 0.55);
        } else {
          pointer.vx = 0;
          pointer.vy = 0;
        }
        pointer.x = x;
        pointer.y = y;
        pointer.stamp = evTime;
        pointer.motionUntil = perfNow + 280;
        pointer.active = true;
      } else {
        pointer.active = false;
      }
    }

    if (!composerFrameEl || !ridgeWidth) return;
    const rect = composerRect;
    const lx = event.clientX - rect.left;
    const ly = event.clientY - rect.top;
    if (lx < -10 || lx > rect.width + 10 || ly < -34 || ly > 24) {
      brush.active = false;
      brushDistance = 0;
      return;
    }
    const hadPrev = brush.active && brush.id === event.pointerId && evTime - brush.stamp <= 600;
    const prevX = brush.x;
    const prevY = brush.y;
    const prevStamp = brush.stamp;
    brush.active = true;
    brush.x = lx;
    brush.y = ly;
    brush.id = event.pointerId;
    brush.stamp = evTime;
    if (!hadPrev) {
      brushDistance = 0;
      return;
    }
    const dx = lx - prevX;
    const dy = ly - prevY;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.75) return;
    const dt = Math.max(0.008, (evTime - prevStamp) / 1000);
    const slices = Math.max(1, Math.ceil(Math.abs(dx) / 14));
    let removed = 0;
    for (let i = 1; i <= slices; i++) {
      removed += excavate(mix(prevX, lx, i / slices), dx / slices);
    }
    brushDistance += dist;
    const vel = clamp(dx / dt, -240, 240);
    wake.x = rect.left - stageRect.left + lx;
    wake.y = rect.top - stageRect.top - 12;
    wake.speed = clamp(vel, -550, 550);
    wake.life = 1;
    if (removed > 0.1 && brushDistance >= 8 && evTime - lastPuff >= 28) {
      emitPuff(Math.round(random(8, 13)), lx, vel, 4);
      lastPuff = evTime;
      brushDistance = 0;
    }
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopClock();
      resetPointer();
      clearHiddenReleaseTimer();
      if (typeof setTimeout === 'function') {
        hiddenReleaseTimer = setTimeout(releaseBackingStores, HIDDEN_RELEASE_MS);
      }
    } else {
      clearHiddenReleaseTimer();
      pendingResize = true;
      rectsDirty = true;
      staticFrameDirty = true;
      ridgeDirty = true;
      frostDrawn = -1;
      lastTextLen = refreshEditorMetrics();
      syncReducedMotionMelt();
      const needImmediateRestore = Boolean(
        (stageSurf && stageSurf.canvas && stageSurf.canvas.width === 0) ||
          (ridgeSurf && ridgeSurf.canvas && ridgeSurf.canvas.width === 0),
      );
      if (isLightTheme() && (stageEl || composerFrameEl) && (needImmediateRestore || !isActive())) {
        readLayout();
        renderAll();
      }
      if (isActive()) {
        schedule();
      }
    }
  }

  function onWindowBlur() {
    windowFocused = false;
    stopClock();
    resetPointer();
  }

  function onWindowFocus() {
    windowFocused = true;
    clearHiddenReleaseTimer();
    lastTextLen = refreshEditorMetrics();
    syncReducedMotionMelt();
    if (isActive()) {
      pendingResize = true;
      rectsDirty = true;
      schedule();
    }
  }

  function onResize() {
    pendingResize = true;
    rectsDirty = true;
    staticFrameDirty = true;
    if (isActive()) schedule();
  }

  function onScroll() {
    rectsDirty = true;
  }

  addGlobalListener(document, 'visibilitychange', onVisibilityChange);
  if (typeof window === 'object' && window) {
    addGlobalListener(window, 'blur', onWindowBlur);
    addGlobalListener(window, 'focus', onWindowFocus);
    addGlobalListener(window, 'resize', onResize, { passive: true });
    addGlobalListener(window, 'scroll', onScroll, { passive: true, capture: true });
    addGlobalListener(window, 'pointermove', onPointerMove, { passive: true });
    addGlobalListener(window, 'pointercancel', resetPointer, { passive: true });
    if (reducedMotionMq) {
      const onMotionChange = () => {
        cachedReducedMotion = Boolean(reducedMotionMq && reducedMotionMq.matches);
        stopClock();
        puffs.length = 0;
        puffsHadActive = false;
        staticFrameDirty = true;
        if (cachedReducedMotion) {
          melt = cachedMeltTarget;
          ridgeDirty = true;
          dropIdleRidgeCache();
        }
        if (isActive()) {
          pendingResize = true;
          schedule();
        }
      };
      if (typeof reducedMotionMq.addEventListener === 'function') {
        addGlobalListener(reducedMotionMq, 'change', onMotionChange);
      } else if (typeof reducedMotionMq.addListener === 'function') {
        reducedMotionMq.addListener(onMotionChange);
        globalListeners.push(() => {
          try {
            reducedMotionMq.removeListener(onMotionChange);
          } catch {
            // 忽略解绑异常
          }
        });
      }
    }
  }

  function sync(params) {
    if (dead) return;
    if (!isLightTheme()) {
      clearHiddenReleaseTimer();
      stopClock();
      resetPointer();
      unmountStageCanvases();
      unmountComposerCanvases();
      releaseAtlas();
      puffs.length = 0;
      puffsHadActive = false;
      for (let i = 0; i < pools.length; i++) pools[i].length = 0;
      return;
    }

    const nextStage =
      params && Object.prototype.hasOwnProperty.call(params, 'stageEl')
        ? params.stageEl
        : document.querySelector('[data-dxl-stage="conversation"]');
    const validStage = nextStage && nextStage.isConnected && !isStageBlocked(nextStage) ? nextStage : null;
    mountStage(validStage);

    const comp = findComposerElements(validStage);
    mountComposer(comp.frame, comp.card, comp.editor);
    rectsDirty = true;

    const nextLen = refreshEditorMetrics();
    if (!windowFocused) {
      lastTextLen = nextLen;
    }
    if (!frostInitialized || cachedReducedMotion) {
      if (Math.abs(melt - cachedMeltTarget) > 0.002) {
        melt = cachedMeltTarget;
        staticFrameDirty = true;
      }
      frostInitialized = true;
    }

    if (document.hidden) {
      stopClock();
      pendingResize = true;
      const hasLiveBacking = Boolean(
        (stageSurf && stageSurf.canvas && stageSurf.canvas.width > 0) ||
          (ridgeSurf && ridgeSurf.canvas && ridgeSurf.canvas.width > 0),
      );
      if (hasLiveBacking && hiddenReleaseTimer === null && typeof setTimeout === 'function') {
        hiddenReleaseTimer = setTimeout(releaseBackingStores, HIDDEN_RELEASE_MS);
      }
      return;
    }
    if (pendingResize) {
      readLayout();
    }
    if (!isActive()) {
      stopClock();
      if ((stageEl || composerFrameEl) && needsStaticRender()) {
        renderAll();
      }
      return;
    }
    schedule();
  }

  function isHealthy() {
    if (dead) return true;
    if (!isLightTheme()) {
      return !stageEl && !composerFrameEl;
    }
    if (
      stageEl &&
      (!stageEl.isConnected ||
        isStageBlocked(stageEl) ||
        !stageSurf ||
        !stageSurf.canvas.isConnected ||
        stageSurf.canvas.parentElement !== stageEl ||
        !foreSurf ||
        !foreSurf.canvas.isConnected ||
        foreSurf.canvas.parentElement !== stageEl)
    ) {
      return false;
    }
    if (
      composerFrameEl &&
      (!composerFrameEl.isConnected ||
        !composerCardEl ||
        !composerCardEl.isConnected ||
        (composerCardEl !== composerFrameEl &&
          typeof composerFrameEl.contains === 'function' &&
          !composerFrameEl.contains(composerCardEl)) ||
        !ridgeSurf ||
        !ridgeSurf.canvas.isConnected ||
        ridgeSurf.canvas.parentElement !== composerFrameEl ||
        !frostSurf ||
        !frostSurf.canvas.isConnected ||
        frostSurf.canvas.parentElement !== composerCardEl)
    ) {
      return false;
    }
    // O(1) 快路径：验证舞台、输入框外框、内卡及编辑器均连通且归属稳定；缺失编辑器时回落查找新挂节点
    if (
      stageEl &&
      composerFrameEl &&
      composerCardEl &&
      editorEl &&
      editorEl.isConnected &&
      (typeof composerCardEl.contains !== 'function' || composerCardEl.contains(editorEl))
    ) {
      return true;
    }
    const comp = findComposerElements(stageEl);
    if (comp.frame !== composerFrameEl || comp.card !== composerCardEl || comp.editor !== editorEl) {
      return false;
    }
    return true;
  }

  function destroy() {
    if (dead) return;
    dead = true;
    clearHiddenReleaseTimer();
    stopClock();
    resetPointer();
    unmountStageCanvases();
    unmountComposerCanvases();
    releaseAtlas();
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
      resizeObserver = null;
    }
    if (intersectionObserver) {
      try {
        intersectionObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
      intersectionObserver = null;
    }
    for (let i = 0; i < globalListeners.length; i++) {
      globalListeners[i]();
    }
    globalListeners.length = 0;
    for (let i = 0; i < pools.length; i++) pools[i].length = 0;
    puffs.length = 0;
    puffsHadActive = false;
    const leftovers = document.querySelectorAll('canvas[data-dxl-snow]');
    for (let i = 0; i < leftovers.length; i++) {
      if (leftovers[i] !== document.documentElement) leftovers[i].remove();
    }
  }

  return {
    sync,
    isHealthy,
    isRunning: () => frameId !== null,
    destroy,
  };
}
