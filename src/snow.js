/**
 * 窗边细雪。注入器会单独序列化此函数，所有运行时依赖均在函数内。
 * @param {{ assumeFocused?: boolean, hiddenReleaseMs?: number }} [options]
 */
export function createSnowController(options = {}) {
  const releaseMs = Number.isFinite(options.hiddenReleaseMs) && options.hiddenReleaseMs >= 0
    ? options.hiddenReleaseMs
    : 3000;
  const frameMs = 1000 / 20;
  const random = (min, max) => min + Math.random() * (max - min);
  const isLight = () => document.body?.classList.contains('theme-light');
  const blocked = (el) => el.getAttribute('data-browser-hole') === 'true' || el.querySelector('[data-browser-hole="true"]');

  let destroyed = false;
  let stage = null;
  let canvas = null;
  let ctx = null;
  let fineWash = null;
  let softWash = null;
  let resizeObserver = null;
  let intersectionObserver = null;
  let tracks = new Set();
  let motion = null;
  let focused = true;
  let intersecting = true;
  let releaseTimer = null;
  let frameId = null;
  let lastFrame = null;
  let nextFrame = 0;
  let width = 0;
  let height = 0;
  let left = 0;
  const flakes = [];
  const listeners = [];

  function smooth(value) {
    const t = Math.min(1, Math.max(0, value));
    return t * t * (3 - 2 * t);
  }

  // 两种渐变都使用单位圆，绘制时只变换位置和半径。
  function makeWash(soft) {
    const wash = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    wash.addColorStop(0, 'rgba(255,253,249,1)');
    wash.addColorStop(0.38, soft ? 'rgba(255,253,249,0.42)' : 'rgba(255,253,249,0.76)');
    wash.addColorStop(0.72, soft ? 'rgba(168,186,220,0.07)' : 'rgba(168,186,220,0.13)');
    wash.addColorStop(1, 'rgba(168,186,220,0)');
    return wash;
  }

  function makeFlake(index) {
    const soft = index % 6 === 5;
    return {
      wash: soft ? softWash : fineWash,
      radius: soft ? random(2, 3.5) : random(1, 2.5),
      alpha: soft ? random(0.22, 0.32) : random(0.3, 0.52),
      speed: random(10, 22),
      phase: random(0, Math.PI * 2),
      swing: random(2, 6),
      u: Math.random(),
      v: Math.random(),
    };
  }

  function paint(dt) {
    const sx = canvas.width / width;
    const sy = canvas.height / height;
    ctx.setTransform(sx, 0, 0, sy, 0, 0);
    ctx.clearRect(left, 0, width - left, height);
    const feather = Math.min(96, (width - left) * 0.32);
    for (const f of flakes) {
      f.phase += dt * 0.55;
      f.v += f.speed * dt / height;
      if (f.v >= 1) {
        f.v %= 1;
        f.u = Math.random();
      }

      // 在留白内部为半径和摆幅预留空间，整颗雪点始终在轨道右侧。
      const pad = f.radius + f.swing + 1;
      const x = left + pad + f.u * (width - left - 2 * pad) + Math.sin(f.phase) * f.swing;
      const y = f.v * height;
      const face = Math.hypot((x / width - 0.775) / 0.088, (f.v - 0.30) / 0.135);
      const fade = smooth((x - left) / feather) * smooth(y / 36) * smooth((height - y) / 48);
      ctx.globalAlpha = f.alpha * fade * (0.18 + 0.82 * smooth((face - 0.4) / 1.1));

      ctx.setTransform(sx * f.radius, 0, 0, sy * f.radius, sx * x, sy * y);
      ctx.fillStyle = f.wash;
      ctx.beginPath();
      ctx.arc(0, 0, 1, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function tick(now) {
    frameId = null;
    if (!stage?.isConnected || !isLight()) {
      unmount();
      return;
    }
    if (now >= nextFrame) {
      const dt = lastFrame === null ? 0 : Math.min(0.1, (now - lastFrame) / 1000);
      paint(dt);
      lastFrame = now;
      // 保留高刷屏上不足一帧的余量，长时间停顿后不追帧。
      nextFrame = nextFrame && now - nextFrame < frameMs ? nextFrame + frameMs : now + frameMs;
    }
    frameId = requestAnimationFrame(tick);
  }

  function stop() {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = null;
    lastFrame = null;
    nextFrame = 0;
  }

  function cancelRelease() {
    if (releaseTimer !== null) clearTimeout(releaseTimer);
    releaseTimer = null;
  }

  function release() {
    releaseTimer = null;
    if (canvas && (canvas.width || canvas.height)) {
      canvas.width = canvas.height = 0;
    }
  }

  function measureTracks(rect) {
    const current = new Set(stage.querySelectorAll('[data-dxl-reading-track="true"]'));
    let right = 0;
    for (const track of current) {
      if (!tracks.has(track)) resizeObserver?.observe(track);
      const box = track.getBoundingClientRect();
      if (box.width === 0) continue;
      right = Math.max(right, (box.right ?? box.left + box.width) - rect.left);
    }
    for (const track of tracks) {
      if (!current.has(track)) resizeObserver?.unobserve(track);
    }
    tracks = current;
    return right || rect.width * 0.72;
  }

  function refresh() {
    if (!stage || !ctx) return;
    if (!stage.isConnected || !isLight()) {
      unmount();
      return;
    }
    if (motion?.matches) {
      stop();
      cancelRelease();
      release();
      return;
    }
    const paused = document.hidden || !focused || !intersecting;
    if (paused && !canvas.width) return;
    const rect = stage.getBoundingClientRect();
    const boundary = measureTracks(rect);
    const space = rect.width - boundary;
    const moved = width !== rect.width || height !== rect.height || left !== boundary;
    if (rect.width < 680 || space < 140 || rect.height <= 0 || (paused && moved)) {
      stop();
      cancelRelease();
      release();
      return;
    }
    if (paused) {
      stop();
      if (releaseTimer === null) releaseTimer = setTimeout(release, releaseMs);
      return;
    }
    cancelRelease();

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const pixelWidth = Math.round(rect.width * dpr);
    const pixelHeight = Math.round(rect.height * dpr);
    const resized = canvas.width !== pixelWidth || canvas.height !== pixelHeight;
    if (resized || moved) {
      if (resized) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      } else {
        // 轨道可能只平移而不改变舞台尺寸，先擦除旧边界内的雪。
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      width = rect.width;
      height = rect.height;
      left = boundary;
      fineWash ??= makeWash(false);
      softWash ??= makeWash(true);
      const count = Math.min(52, Math.round(30 * Math.sqrt(space * height / (1440 * 0.28 * 900))));
      while (flakes.length < count) flakes.push(makeFlake(flakes.length));
      flakes.length = count;
    }
    if (frameId === null) frameId = requestAnimationFrame(tick);
  }

  function listen(target, type, fn) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, fn);
    listeners.push(() => target.removeEventListener(type, fn));
  }

  function mount(el) {
    stage = el;
    for (const stale of stage.querySelectorAll('canvas[data-dxl-snow]')) stale.remove();
    canvas = document.createElement('canvas');
    canvas.setAttribute('data-dxl-snow', 'stage');
    canvas.setAttribute('aria-hidden', 'true');
    if (canvas.style) canvas.style.pointerEvents = 'none';
    canvas.width = canvas.height = 0;
    stage.prepend(canvas);
    ctx = canvas.getContext?.('2d');
    if (!ctx) return;

    focused = options.assumeFocused ?? document.hasFocus?.() ?? true;
    intersecting = true;
    motion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    listen(motion, 'change', refresh);
    listen(document, 'visibilitychange', refresh);
    listen(window, 'resize', refresh);
    listen(window, 'blur', () => {
      focused = false;
      refresh();
    });
    listen(window, 'focus', () => {
      focused = true;
      refresh();
    });

    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(refresh);
      resizeObserver.observe(el);
    }
    if (typeof IntersectionObserver === 'function') {
      intersectionObserver = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === stage) intersecting = entry.isIntersecting;
        }
        refresh();
      });
      intersectionObserver.observe(el);
    }
  }

  function unmount() {
    stop();
    cancelRelease();
    resizeObserver?.disconnect();
    intersectionObserver?.disconnect();
    resizeObserver = intersectionObserver = null;
    tracks.clear();
    for (const remove of listeners) remove();
    listeners.length = 0;
    flakes.length = 0;
    fineWash = softWash = null;
    release();
    canvas?.remove();
    stage = canvas = ctx = motion = null;
  }

  function isHealthy() {
    if (!stage) return true;
    return Boolean(isLight() && stage.isConnected && canvas.parentElement === stage && !blocked(stage));
  }

  function sync({ stageEl = document.querySelector('[data-dxl-stage="conversation"]') } = {}) {
    if (destroyed) return;
    if (!isLight() || !stageEl?.isConnected || blocked(stageEl)) {
      unmount();
      return;
    }
    if (stage !== stageEl || canvas.parentElement !== stageEl) {
      unmount();
      mount(stageEl);
    }
    refresh();
  }

  function destroy() {
    destroyed = true;
    unmount();
  }

  return { sync, isHealthy, isRunning: () => frameId !== null, destroy };
}
