/**
 * 冬雪莲（Dongxuelian）窗外初雪与暖纸霜晶运行时引擎。
 * `createSnowController` 严格保持零外部闭包依赖，可直接通过 `.toString()` 序列化注入 Antigravity 页面。
 */

/**
 * 创建冬雪莲浅色模式微雪与输入框暖纸雪脊/水彩霜息控制器（默认模式 A：窗外初雪）。
 * 支持真实 Antigravity 2.38.0 React 重渲染自动重挂、浅/深色自动启停、失焦/隐藏 0% CPU 休眠、
 * `prefers-reduced-motion` 静帧降级与独立零残留卸载。
 * @param {object} [options]
 * @returns {{ sync: (params?: { stageEl?: Element|null }) => void, isHealthy: () => boolean, isRunning: () => boolean, destroy: () => void }}
 */
export function createSnowController(options = {}) {
  const TAU = Math.PI * 2;
  const SIXTH = Math.PI / 3;
  const PAD = 18;
  const BASE = 128;
  const RIDGE_HEIGHT = 156;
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

  function drawSprite(ctx, image, x, y, size, angle, scaleX, alpha) {
    if (!ctx || !image || alpha < 0.004) return;
    ctx.save();
    ctx.globalAlpha = clamp(alpha);
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.scale(scaleX, 1);
    ctx.drawImage(image, -size / 2, -size / 2, size, size);
    ctx.restore();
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
    target.canvas.width = Math.max(1, Math.round(w * dpr));
    target.canvas.height = Math.max(1, Math.round(h * dpr));
    if (typeof target.ctx.setTransform === 'function') {
      target.ctx.setTransform(
        target.canvas.width / (w || 1),
        0,
        0,
        target.canvas.height / (h || 1),
        0,
        0,
      );
    }
    return true;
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
  const hasReducedMotion = () =>
    Boolean(
      typeof window === 'object' &&
      window &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );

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

  let dead = false;
  let windowFocused = typeof options.assumeFocused === 'boolean' ? options.assumeFocused : isFocusedWindow();
  let stageEl = null;
  let composerFrameEl = null;
  let composerCardEl = null;
  let editorEl = null;
  let editorRemoveListener = null;

  let stageSurf = null;
  let foreSurf = null;
  let ridgeSurf = null;
  let frostSurf = null;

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
  let melt = 1;
  let lastTextLen = 0;

  let stageRect = { left: 0, top: 0, width: 0, height: 0 };
  let composerRect = { left: 0, top: 0, width: 0, height: 0 };
  let clock = 0;
  let pendingResize = false;
  let frameId = null;
  let inRafDispatch = false;
  let rafSyncDetected = false;
  let lastFrame = null;
  let lastRenderAt = -Infinity;
  let lastDeposit = -Infinity;
  let lastPuff = -Infinity;
  let brushDistance = 0;
  let brushPoint = null;
  const pointer = { active: false, x: 0, y: 0, vx: 0, vy: 0, stamp: 0 };
  const wake = { x: 0, y: 0, speed: 0, life: 0 };

  let resizeObserver = null;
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
    };
  }

  function readEditorTextLength() {
    if (!editorEl) return 0;
    const raw = typeof editorEl.value === 'string' ? editorEl.value : editorEl.textContent || '';
    return raw.trim().length;
  }

  function textMeltTarget() {
    return 1 - Math.min(1, readEditorTextLength() / 24) * 0.94;
  }

  function isStageBlocked(el) {
    if (!el || typeof el.querySelector !== 'function') return false;
    return Boolean(el.querySelector('[data-browser-hole="true"]'));
  }

  function findComposerElements(stage) {
    let frame = null;
    if (stage && typeof stage.querySelector === 'function') {
      frame = stage.querySelector('#antigravity\\.agentSidePanelInputBox');
    }
    if (!frame && typeof document.getElementById === 'function') {
      const candidate = document.getElementById('antigravity.agentSidePanelInputBox');
      if (
        candidate &&
        (!candidate.closest ||
          (!candidate.closest('[role="dialog"]') && !candidate.closest('[aria-modal="true"]')))
      ) {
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
  }

  function attachEditor(nextEditor) {
    if (editorEl === nextEditor) return;
    detachEditor();
    editorEl = nextEditor;
    lastTextLen = readEditorTextLength();
    if (!editorEl || typeof editorEl.addEventListener !== 'function') return;
    const onInput = () => {
      if (dead || !isActive()) return;
      const len = readEditorTextLength();
      if (len > lastTextLen && ridgeWidth > 28) {
        const cx = ridgeWidth * random(0.18, 0.82);
        const first = Math.max(1, Math.ceil((cx - 32) / ridgeStep));
        const last = Math.min(heights.length - 2, Math.floor((cx + 32) / ridgeStep));
        for (let i = first; i <= last; i++) {
          const d = i * ridgeStep - cx;
          heights[i] *= 1 - 0.14 * Math.exp((-d * d) / 260);
        }
        emitPuff(6, cx, random(-22, 22), 22);
      }
      lastTextLen = len;
      if (hasReducedMotion()) {
        melt = textMeltTarget();
        drawFrost();
      } else {
        schedule();
      }
    };
    editorEl.addEventListener('input', onInput);
    editorRemoveListener = () => {
      try {
        editorEl.removeEventListener('input', onInput);
      } catch {
        // 忽略解绑异常
      }
    };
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
    stageSurf = null;
    foreSurf = null;
    stageEl = null;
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
    ridgeSurf = null;
    frostSurf = null;
    composerFrameEl = null;
    composerCardEl = null;
    frostScene = null;
    frostDrawn = -1;
    ridgeWidth = 0;
  }

  function ensureResizeObserver() {
    if (resizeObserver || typeof ResizeObserver !== 'function') return resizeObserver;
    resizeObserver = new ResizeObserver(() => {
      pendingResize = true;
      schedule();
    });
    return resizeObserver;
  }

  function mountStage(nextStage) {
    if (stageEl === nextStage && stageSurf && stageSurf.canvas.isConnected && foreSurf && foreSurf.canvas.isConnected) {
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
    pendingResize = true;
  }

  function mountComposer(nextFrame, nextCard, nextEditor) {
    const intact =
      composerFrameEl === nextFrame &&
      composerCardEl === nextCard &&
      ridgeSurf &&
      ridgeSurf.canvas.isConnected &&
      frostSurf &&
      frostSurf.canvas.isConnected;
    if (intact) {
      attachEditor(nextEditor);
      return;
    }
    unmountComposerCanvases();
    if (!nextFrame) return;
    composerFrameEl = nextFrame;
    composerCardEl = nextCard || nextFrame;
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
          alpha: 0.14 + grainRng() * 0.30,
        });
      }
    }
  }

  function readLayout() {
    pendingResize = false;
    const dpr = Math.min(2, (typeof window === 'object' && window && window.devicePixelRatio) || 1);
    if (stageEl && stageSurf && foreSurf) {
      const oldW = stageSurf.w;
      const oldH = stageSurf.h;
      stageRect = getSafeRect(stageEl);
      const changed = resizeSurface(stageSurf, stageRect.width, stageRect.height, dpr);
      resizeSurface(foreSurf, stageRect.width, stageRect.height, dpr);
      if (changed) syncPools(oldW, oldH);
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
      resizeSurface(ridgeSurf, ridgeWidth + PAD * 2, RIDGE_HEIGHT, dpr);
      if (oldW !== ridgeWidth || oldR !== ridgeRadius) {
        buildRidge(oldW > 0);
        const ratio = oldW > 0 ? ridgeWidth / oldW : 1;
        for (let i = 0; i < puffs.length; i++) puffs[i].x *= ratio;
      }
      const nextCorners = cardRadii(getSafeStyle(composerCardEl || composerFrameEl), cardRect.width, cardRect.height);
      const changedCorners = String(nextCorners) !== String(cardCorners);
      cardCorners = nextCorners;
      const frostChanged = resizeSurface(frostSurf, cardRect.width, cardRect.height, dpr);
      if (frostChanged || changedCorners) {
        frostScene = null;
        frostDrawn = -1;
      }
    }
  }

  function deposit(x, amount) {
    const first = Math.max(1, Math.ceil((x - 12) / ridgeStep));
    const last = Math.min(heights.length - 2, Math.floor((x + 12) / ridgeStep));
    for (let i = first; i <= last; i++) {
      if (targets[i] <= 0) continue;
      const d = i * ridgeStep - x;
      const room = Math.max(0, targets[i] + 0.65 - heights[i]);
      heights[i] += Math.min(room, amount * Math.exp((-d * d) / 50));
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
    return removed * ridgeStep;
  }

  function emitPuff(count, x, drift, spread) {
    if (!ridgeWidth || hasReducedMotion()) return;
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
  }

  function updateStage(dt) {
    if (!stageSurf || stageSurf.w <= 0 || stageSurf.h <= 0) return;
    const W = stageSurf.w;
    const H = stageSurf.h;
    const damping = Math.pow(0.94, dt * 60);
    const hasPointer = pointer.active;
    const hasWake = wake.life > 0;
    const offsetX = composerRect.left - stageRect.left;
    const ridgeY = composerRect.top - stageRect.top;
    pointer.vx *= damping;
    pointer.vy *= damping;

    for (let layer = 0; layer < pools.length; layer++) {
      const pool = pools[layer];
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
          const dist = Math.hypot(dx, dy);
          if (dist < 110 && dist > 0.01) {
            const strength = 1 - smoothstep(0, 110, dist);
            const vel = Math.hypot(pointer.vx, pointer.vy);
            const push = strength * Math.min(420, vel * 0.67);
            const swirl = strength * clamp((pointer.vx * dy - pointer.vy * dx) / dist, -400, 400) * 0.36;
            f.sx += ((dx * push - dy * swirl) / dist + pointer.vx * strength * 0.12) * dt;
            f.sy += ((dy * push + dx * swirl) / dist + pointer.vy * strength * 0.12) * dt;
          }
        }
        if (hasWake) {
          const dx = f.x - wake.x;
          const dy = f.y - wake.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 114) {
            const force = (1 - smoothstep(0, 114, dist)) * wake.life;
            f.sx += wake.speed * force * dt;
            f.sy -= 120 * force * dt;
          }
        }
        f.x += (wind * (0.70 + 0.28 * layer) + f.sx) * dt;
        f.y += (f.vy + f.sy) * dt;
        f.angle += f.spin * dt;
        f.tumble += f.tumbleRate * dt;

        if (layer === 0 && ridgeWidth > 28 && clock - lastDeposit > 0.40) {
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
    wake.life = Math.max(0, wake.life - dt * 2.5);
  }

  function updateRidge(dt) {
    if (ridgeWidth > 0) {
      const end = heights.length - 1;
      for (let round = 0; round < 3; round++) {
        const dir = round === 1 ? -1 : 1;
        for (let j = 0; j < end; j++) {
          const i = dir === 1 ? j : end - 1 - j;
          const diff = heights[i] - heights[i + 1];
          if (Math.abs(diff) <= 1.15) continue;
          const amount = (diff - Math.sign(diff) * 1.15) * 0.35;
          heights[i] -= amount;
          heights[i + 1] += amount;
        }
        heights[0] = 0;
        heights[end] = 0;
      }
      for (let i = 1; i < end; i++) {
        const diff = targets[i] - heights[i];
        if (diff > 0) heights[i] += Math.min(diff, 0.15 * dt);
        else if (diff < 0) heights[i] -= Math.min(-diff, 0.23 * dt);
      }
    }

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

  function updateFrost(dt) {
    const goal = textMeltTarget();
    const diff = goal - melt;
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

    for (let layer = 0; layer < pools.length; layer++) {
      const pool = pools[layer];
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
        const image = sprites[layer][f.form];
        const tumble = layer === 1 ? 0.74 + 0.26 * Math.cos(f.tumble) : 1;
        const extent = f.size * Math.SQRT1_2 + 1;
        const entry = (layer === 2 ? W * 0.46 : W * 0.50) + extent;
        const front = smoothstep(entry, entry + Math.max(18, W * 0.065), f.x);
        if (layer === 2 || f.cross) {
          drawSprite(foreSurf.ctx, image, f.x, f.y, f.size, f.angle, tumble, alpha * front);
        }
        if (layer < 2) {
          drawSprite(stageSurf.ctx, image, f.x, f.y, f.size, f.angle, tumble, alpha * (f.cross ? 1 - front : 1));
        }
      }
    }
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

  function drawRidge() {
    if (!ridgeSurf || !ridgeSurf.ctx) return;
    clearSurface(ridgeSurf);
    if (ridgeWidth <= 0) return;
    const ctx = ridgeSurf.ctx;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    let peak = 0;
    for (let i = 0; i < heights.length; i++) {
      peak = Math.max(peak, heights[i] - corners[i]);
    }
    if (peak > 0.025) {
      ctx.save();
      ctx.shadowColor = 'rgba(72,96,146,0.18)';
      ctx.shadowBlur = 5.5;
      ctx.shadowOffsetY = 2.0;
      topPath(ctx, 0.5, true);
      ctx.fillStyle = 'rgba(218,229,246,0.42)';
      ctx.fill();
      ctx.restore();

      const body = ctx.createLinearGradient(0, BASE - peak, 0, BASE + 1.0);
      body.addColorStop(0, 'rgba(255,253,249,0.99)');
      body.addColorStop(0.46, 'rgba(247,250,255,0.98)');
      body.addColorStop(0.82, 'rgba(220,231,246,0.96)');
      body.addColorStop(1, 'rgba(198,214,238,0.90)');
      topPath(ctx, 0, true);
      ctx.fillStyle = body;
      ctx.fill();

      ctx.save();
      ctx.clip();
      for (let gi = 0; gi < ridgeGrains.length; gi++) {
        const g = ridgeGrains[gi];
        const j = clamp(Math.round(g.u * (heights.length - 1)), 0, heights.length - 1);
        const h = heights[j];
        if (h < 1.8) continue;
        const gx = PAD + j * ridgeStep;
        const gy = BASE + corners[j] - h * (1 - g.v);
        ctx.fillStyle = g.light
          ? rgba(COLORS.gouacheWhite, g.alpha * 1.45)
          : rgba(COLORS.periwinkleMid, g.alpha * 0.55);
        dot(ctx, gx, gy, g.r);
      }
      topPath(ctx, 1.4, false);
      ctx.strokeStyle = rgba(COLORS.gouacheWhite, 0.96);
      ctx.lineWidth = 2.0;
      ctx.stroke();
      ctx.restore();

      ctx.lineWidth = 0.80;
      for (let i = 0; i < peaks.length; i++) {
        const j = peaks[i];
        if (heights[j] < 1.8) continue;
        const glow = 0.42 + 0.24 * Math.sin(clock * 0.85 + i * 1.73);
        ctx.strokeStyle = rgba(COLORS.gouacheWhite, glow * 0.95);
        const x = PAD + j * ridgeStep;
        const y = BASE + corners[j] - heights[j] + 0.8;
        line(ctx, x - 1.4, y, x + 1.4, y);
        line(ctx, x, y - 1.4, x, y + 1.4);
      }

      const strokeGrad = ctx.createLinearGradient(PAD, 0, PAD + ridgeWidth, 0);
      strokeGrad.addColorStop(0, 'rgba(93,118,171,0)');
      strokeGrad.addColorStop(0.06, 'rgba(93,118,171,0.34)');
      strokeGrad.addColorStop(0.94, 'rgba(93,118,171,0.34)');
      strokeGrad.addColorStop(1, 'rgba(93,118,171,0)');
      ctx.strokeStyle = strokeGrad;
      ctx.lineWidth = 0.85;
      topPath(ctx, 0, false);
      ctx.stroke();
    }

    const sprites = getAtlas();
    if (!sprites) return;
    for (let i = 0; i < puffs.length; i++) {
      const p = puffs[i];
      const elapsed = p.age / p.life;
      const alpha = p.alpha * (1 - smoothstep(0.14, 1, elapsed));
      if (p.crystal) {
        drawSprite(ctx, sprites[1][p.form], PAD + p.x, p.y, p.size * (0.95 + elapsed * 0.15), p.angle, 1, alpha * 0.92);
      } else {
        drawSprite(ctx, sprites[3][p.form % 2], PAD + p.x, p.y, p.size * (1.15 + elapsed * 0.55), p.angle, 1, alpha * 0.95);
      }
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
  }

  function isActive() {
    if (dead) return false;
    if (!isLightTheme()) return false;
    if (document.hidden) return false;
    if (!windowFocused) return false;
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

  function schedule() {
    if (dead || frameId !== null || !isActive()) return;
    if (hasReducedMotion()) {
      if (pendingResize) readLayout();
      renderAll();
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
      frameId = setTimeout(() => tick(Date.now()), 22);
    }
  }

  function tick(now) {
    frameId = null;
    if (!isActive()) return;
    if (pendingResize) readLayout();
    if (hasReducedMotion()) {
      renderAll();
      return;
    }
    const ts = typeof now === 'number' ? now : Date.now();
    const interactive = Boolean(
      puffs.length > 0 || pointer.active || wake.life > 0 || Math.abs(textMeltTarget() - melt) > 0.005,
    );
    const minIntervalMs = interactive ? 16.4 : 21.8;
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
      updateStage(dt);
      updateFrost(dt);
    }
    renderAll();
    schedule();
  }

  function resetPointer() {
    pointer.active = false;
    pointer.vx = 0;
    pointer.vy = 0;
    brushPoint = null;
    brushDistance = 0;
  }

  function onPointerMove(event) {
    if (!isActive() || hasReducedMotion() || event.pointerType === 'touch') return;
    if (stageEl) {
      const cur = getSafeRect(stageEl);
      if (
        event.clientX >= cur.left &&
        event.clientX <= cur.left + cur.width &&
        event.clientY >= cur.top &&
        event.clientY <= cur.top + cur.height
      ) {
        const x = event.clientX - cur.left;
        const y = event.clientY - cur.top;
        const dt = (event.timeStamp - pointer.stamp) / 1000;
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
        pointer.stamp = event.timeStamp;
        pointer.active = true;
      } else {
        pointer.active = false;
      }
    }

    if (!composerFrameEl || !ridgeWidth) return;
    const rect = getSafeRect(composerFrameEl);
    const lx = event.clientX - rect.left;
    const ly = event.clientY - rect.top;
    if (lx < -10 || lx > rect.width + 10 || ly < -34 || ly > 24) {
      brushPoint = null;
      brushDistance = 0;
      return;
    }
    if (pendingResize) readLayout();
    const prev = brushPoint;
    brushPoint = { x: lx, y: ly, id: event.pointerId, stamp: event.timeStamp };
    if (!prev || prev.id !== event.pointerId || event.timeStamp - prev.stamp > 600) {
      brushDistance = 0;
      return;
    }
    const dx = lx - prev.x;
    const dy = ly - prev.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.75) return;
    const dt = Math.max(0.008, (event.timeStamp - prev.stamp) / 1000);
    const slices = Math.max(1, Math.ceil(Math.abs(dx) / 14));
    let removed = 0;
    for (let i = 1; i <= slices; i++) {
      removed += excavate(mix(prev.x, lx, i / slices), dx / slices);
    }
    brushDistance += dist;
    const vel = clamp(dx / dt, -240, 240);
    wake.x = rect.left - stageRect.left + lx;
    wake.y = rect.top - stageRect.top - 12;
    wake.speed = clamp(vel, -550, 550);
    wake.life = 1;
    if (removed > 0.1 && brushDistance >= 8 && event.timeStamp - lastPuff >= 28) {
      emitPuff(Math.round(random(8, 13)), lx, vel, 4);
      lastPuff = event.timeStamp;
      brushDistance = 0;
    }
  }

  function onVisibilityChange() {
    if (document.hidden) {
      stopClock();
      resetPointer();
    } else if (isActive()) {
      pendingResize = true;
      schedule();
    }
  }

  function onWindowBlur() {
    windowFocused = false;
    stopClock();
    resetPointer();
  }

  function onWindowFocus() {
    windowFocused = true;
    if (isActive()) {
      pendingResize = true;
      schedule();
    }
  }

  function onResize() {
    pendingResize = true;
    if (isActive()) schedule();
  }

  addGlobalListener(document, 'visibilitychange', onVisibilityChange);
  if (typeof window === 'object' && window) {
    addGlobalListener(window, 'blur', onWindowBlur);
    addGlobalListener(window, 'focus', onWindowFocus);
    addGlobalListener(window, 'resize', onResize, { passive: true });
    addGlobalListener(window, 'pointermove', onPointerMove, { passive: true });
    addGlobalListener(window, 'pointercancel', resetPointer, { passive: true });
    if (typeof window.matchMedia === 'function') {
      const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
      const onMotionChange = () => {
        stopClock();
        puffs.length = 0;
        if (isActive()) {
          pendingResize = true;
          schedule();
        }
      };
      if (typeof mq.addEventListener === 'function') {
        addGlobalListener(mq, 'change', onMotionChange);
      } else if (typeof mq.addListener === 'function') {
        mq.addListener(onMotionChange);
        globalListeners.push(() => {
          try {
            mq.removeListener(onMotionChange);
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
      stopClock();
      resetPointer();
      unmountStageCanvases();
      unmountComposerCanvases();
      puffs.length = 0;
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

    if (pendingResize) {
      readLayout();
    }
    melt = textMeltTarget();
    if (!isActive()) {
      stopClock();
      if (!document.hidden && (stageEl || composerFrameEl)) {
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
    if (stageEl && (!stageEl.isConnected || isStageBlocked(stageEl) || !stageSurf || !stageSurf.canvas.isConnected)) {
      return false;
    }
    if (
      composerFrameEl &&
      (!composerFrameEl.isConnected || !ridgeSurf || !ridgeSurf.canvas.isConnected || !frostSurf || !frostSurf.canvas.isConnected)
    ) {
      return false;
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
    stopClock();
    resetPointer();
    unmountStageCanvases();
    unmountComposerCanvases();
    if (resizeObserver) {
      try {
        resizeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
      resizeObserver = null;
    }
    for (let i = 0; i < globalListeners.length; i++) {
      globalListeners[i]();
    }
    globalListeners.length = 0;
    for (let i = 0; i < pools.length; i++) pools[i].length = 0;
    puffs.length = 0;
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
