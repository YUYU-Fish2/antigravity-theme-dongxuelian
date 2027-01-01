import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { MiniWebSocket, httpGetJson } from './net.js';

/**
 * 筛选 Antigravity 候选地址，回环地址仍需在页面内确认宿主身份。
 * - Antigravity 2.x 桌面端：本机回环 HTTP 或 HTTPS，端口可省略。
 * - VS Code 系 Antigravity IDE：`vscode-file://vscode-app/...`
 * 该函数零外部依赖，会被 `.toString()` 序列化注入页面做二次防护。
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAntigravityAppUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol === 'vscode-file:') {
    return parsed.hostname === 'vscode-app';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

/**
 * 根据操作系统与环境变量推导 Antigravity 的 `DevToolsActivePort` 路径。
 * @param {object} [options]
 * @param {NodeJS.Platform} [options.platform]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.home]
 * @returns {string}
 */
export function getPortFilePath({
  platform = process.platform,
  env = process.env,
  home = homedir(),
} = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(configHome, 'Antigravity', 'DevToolsActivePort');
}

/**
 * 校验端口号是否合法。
 * @param {number|string} value
 * @returns {number}
 */
export function validatePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的调试端口号：${value}`);
  }
  return port;
}

async function fetchCdpJson(url, label, { fetchImpl, timeoutMs = 2000 } = {}) {
  if (typeof fetchImpl === 'function') {
    // 兼容测试或调用方显式注入的 fetch 实现
    let response;
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw new Error(`无法连接本地 CDP 接口 ${url}：${err.message}`);
    }
    if (!response.ok) {
      throw new Error(`CDP ${label} 返回异常状态码：${response.status}`);
    }
    return response.json();
  }
  try {
    return await httpGetJson(url, { timeoutMs });
  } catch (err) {
    throw new Error(`无法连接本地 CDP 接口 ${url}：${err.message}`);
  }
}

/**
 * 从 `DevToolsActivePort` 文件或显式参数读取调试端口与 Browser 级 WebSocket 路径。
 * @param {string} [portFile]
 * @param {object} [options]
 * @param {number|string} [options.port]
 * @returns {{ port: number, browserWsPath: string }}
 */
export function readBrowserEndpoint(portFile = getPortFilePath(), options = {}) {
  if (options?.port !== undefined && options?.port !== null) {
    return {
      port: validatePort(options.port),
      browserWsPath: '/devtools/browser',
    };
  }
  if (!existsSync(portFile)) {
    throw new Error(
      `未找到 DevToolsActivePort 文件：${portFile}。请确认 Antigravity 桌面端已启动，或通过 --port <端口> 手动指定。`,
    );
  }
  const raw = readFileSync(portFile, 'utf8');
  const lines = raw.split(/\r?\n/);
  const firstLine = lines[0]?.trim();
  if (!firstLine) {
    throw new Error(`DevToolsActivePort 文件为空：${portFile}`);
  }
  const secondLine = lines[1]?.trim() || '';
  return {
    port: validatePort(firstLine),
    browserWsPath: secondLine.startsWith('/') ? secondLine : '/devtools/browser',
  };
}

/**
 * 从 `DevToolsActivePort` 文件或显式参数读取 CDP 调试端口。
 * @param {string} [portFile]
 * @param {object} [options]
 * @param {number|string} [options.port]
 * @returns {number}
 */
export function readPort(portFile = getPortFilePath(), options = {}) {
  return readBrowserEndpoint(portFile, options).port;
}

/**
 * 当仅知道端口号且缺少 Browser UUID 路径时，通过 `/json/version` 查询真实 Browser WebSocket URL。
 * @param {number} port
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<string|null>}
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/**
 * 校验 CDP WebSocket 地址必须指向本机回环地址与合法端口，防止被非本机调试 URL 误连。
 * @param {string} wsUrl
 * @param {object} [options]
 * @param {number} [options.expectedPort]
 * @returns {string}
 */
export function assertLocalCdpWsUrl(wsUrl, { expectedPort } = {}) {
  const raw = String(wsUrl);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`无效的 CDP WebSocket 地址：${wsUrl}`);
  }
  if (parsed.protocol !== 'ws:') {
    throw new Error(`仅允许 ws:// 本机 CDP 地址：${wsUrl}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`拒绝连接非本机回环 CDP 地址：${wsUrl}`);
  }
  // Node 的 URL 会把 ws:// 默认端口 :80 归一化为空字符串，此处显式区分 :80 与缺失端口
  const explicitDefaultPort = !parsed.port && /^ws:\/\/(?:\[[^\]]+\]|[^/:?#]+):80(?:[/?#]|$)/i.test(raw);
  if (!parsed.port && !explicitDefaultPort) {
    throw new Error(`CDP WebSocket 地址缺少有效端口：${wsUrl}`);
  }
  const parsedPort = validatePort(parsed.port || 80);
  if (expectedPort !== undefined && parsedPort !== expectedPort) {
    throw new Error(`CDP WebSocket 端口（${parsedPort}）与发现端口（${expectedPort}）不一致：${wsUrl}`);
  }
  return parsed.toString();
}

export async function fetchBrowserWsUrl(port, { fetchImpl, timeoutMs = 2000 } = {}) {
  const validPort = validatePort(port);
  const info = await fetchCdpJson(
    `http://127.0.0.1:${validPort}/json/version`,
    '/json/version',
    { fetchImpl, timeoutMs },
  );
  if (typeof info?.webSocketDebuggerUrl !== 'string' || !info.webSocketDebuggerUrl) {
    return null;
  }
  return assertLocalCdpWsUrl(info.webSocketDebuggerUrl, { expectedPort: validPort });
}

/**
 * 查询本地 CDP `/json/list`，仅保留候选前端页面目标。
 * @param {number} port
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<Array<{id: string, type: string, title?: string, url?: string, webSocketDebuggerUrl: string}>>}
 */
export async function listPages(port, { fetchImpl, timeoutMs = 2000 } = {}) {
  const validPort = validatePort(port);
  const url = `http://127.0.0.1:${validPort}/json/list`;
  const list = await fetchCdpJson(url, '/json/list', { fetchImpl, timeoutMs });
  if (!Array.isArray(list)) {
    throw new Error('CDP /json/list 返回格式不是数组');
  }
  return list.filter((item) => {
    if (!item || item.type !== 'page') {
      return false;
    }
    if (typeof item.webSocketDebuggerUrl !== 'string' || !item.webSocketDebuggerUrl) {
      return false;
    }
    try {
      assertLocalCdpWsUrl(item.webSocketDebuggerUrl, { expectedPort: validPort });
    } catch {
      return false;
    }
    return isAntigravityAppUrl(item.url);
  });
}

async function decodeWsData(data) {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (data && typeof data.text === 'function') {
    return data.text();
  }
  return String(data);
}

/**
 * 基于 Node 原生 `WebSocket` 的轻量 CDP 会话客户端，零第三方依赖。
 */
export class CdpSession {
  /**
   * @param {string} wsUrl
   * @param {object} [options]
   * @param {typeof WebSocket} [options.WebSocketImpl]
   * @param {number} [options.timeoutMs]
   */
  constructor(wsUrl, { WebSocketImpl = MiniWebSocket, timeoutMs = 5000 } = {}) {
    if (typeof WebSocketImpl !== 'function') {
      throw new Error('WebSocketImpl 必须是 WebSocket 构造函数');
    }
    this.wsUrl = assertLocalCdpWsUrl(wsUrl);
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.closed = false;
  }

  /**
   * 建立 WebSocket 连接并开始监听响应与事件。
   * @returns {Promise<this>}
   */
  async connect() {
    if (this.ws && !this.closed && this.ws.readyState === 1) {
      return this;
    }
    this.closed = false;
    return new Promise((resolve, reject) => {
      const ws = new this.WebSocketImpl(this.wsUrl);
      this.ws = ws;
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.close();
          } catch {
            // 忽略关闭异常
          }
          reject(new Error(`连接 CDP WebSocket 超时（${this.timeoutMs}ms）：${this.wsUrl}`));
        }
      }, this.timeoutMs);

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this);
        }
      });

      ws.addEventListener('error', (event) => {
        if (this.ws !== ws) return;
        const reason = event?.message || event?.error?.message || 'WebSocket 连接失败';
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket 错误：${reason}`));
        }
      });

      ws.addEventListener('message', (event) => {
        if (this.ws !== ws) return;
        void this.#handleMessage(event.data);
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.closed = true;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`CDP WebSocket 连接在就绪前关闭：${this.wsUrl}`));
        }
        for (const [id, entry] of this.pending.entries()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(`CDP 会话已关闭（未完成请求 #${id}: ${entry.method}）`));
        }
        this.pending.clear();
        this.#emit('close', {});
      });
    });
  }

  async #handleMessage(rawData) {
    let payload;
    try {
      const text = await decodeWsData(rawData);
      // 无人订阅 CDP 事件时直接丢弃事件帧，省去 JSON 解析开销（响应帧以 {"id" 开头）
      if (text.startsWith('{"method"') && !this.#hasEventListeners()) {
        return;
      }
      payload = JSON.parse(text);
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') {
      return;
    }

    if (payload.id !== undefined) {
      const entry = this.pending.get(payload.id);
      if (!entry) {
        return;
      }
      this.pending.delete(payload.id);
      clearTimeout(entry.timer);
      if (payload.error) {
        const msg = payload.error.message || '未知 CDP 错误';
        const code = payload.error.code !== undefined ? ` (${payload.error.code})` : '';
        entry.reject(new Error(`${entry.method} 失败${code}：${msg}`));
      } else {
        entry.resolve(payload.result ?? {});
      }
      return;
    }

    if (payload.method) {
      this.#emit(payload.method, payload.params ?? {});
      this.#emit('*', { method: payload.method, params: payload.params ?? {} });
    }
  }

  #hasEventListeners() {
    for (const [name, handlers] of this.listeners) {
      if (name !== 'close' && handlers.size > 0) {
        return true;
      }
    }
    return false;
  }

  #emit(eventName, detail) {
    const handlers = this.listeners.get(eventName);
    if (!handlers) {
      return;
    }
    for (const fn of handlers) {
      try {
        fn(detail);
      } catch {
        // 事件回调异常不影响会话主循环
      }
    }
  }

  /**
   * 订阅 CDP 事件或 `close` 事件。
   * @param {string} eventName
   * @param {(detail: any) => void} handler
   * @returns {() => void}
   */
  on(eventName, handler) {
    if (!this.listeners.has(eventName)) {
      this.listeners.set(eventName, new Set());
    }
    const set = this.listeners.get(eventName);
    set.add(handler);
    return () => {
      set.delete(handler);
    };
  }

  /**
   * 发送已预序列化的 `params` JSON 片段，避免大脚本文本在同一批次内被反复 `JSON.stringify`。
   * @param {string} method
   * @param {string} [rawParamsJson]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  sendRaw(method, rawParamsJson = '{}', timeoutMs = this.timeoutMs) {
    if (!this.ws || this.closed || this.ws.readyState !== 1) {
      return Promise.reject(new Error(`CDP 会话未连接或已关闭，无法执行 ${method}`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时（${timeoutMs}ms）：${method}`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.ws.send(`{"id":${id},"method":${JSON.stringify(method)},"params":${rawParamsJson}}`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /**
   * 发送 CDP 命令并等待响应。
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>}
   */
  send(method, params = {}, timeoutMs = this.timeoutMs) {
    let rawParamsJson;
    try {
      rawParamsJson = JSON.stringify(params);
    } catch (err) {
      return Promise.reject(err);
    }
    return this.sendRaw(method, rawParamsJson, timeoutMs);
  }

  /**
   * 使用已通过 `JSON.stringify` 转义的表达式字面量执行 `Runtime.evaluate`。
   * @param {string} escapedExpressionJson
   * @param {object} [options]
   * @param {boolean} [options.awaitPromise]
   * @param {boolean} [options.returnByValue]
   * @returns {Promise<any>}
   */
  async evaluateRaw(escapedExpressionJson, { awaitPromise = true, returnByValue = true } = {}) {
    const res = await this.sendRaw(
      'Runtime.evaluate',
      `{"expression":${escapedExpressionJson},"awaitPromise":${awaitPromise ? 'true' : 'false'},"returnByValue":${returnByValue ? 'true' : 'false'}}`,
    );
    if (res?.exceptionDetails) {
      const ex = res.exceptionDetails;
      const detail = ex.exception?.description || ex.text || 'Runtime.evaluate 执行异常';
      throw new Error(detail);
    }
    return res?.result?.value;
  }

  /**
   * 在页面上下文执行 JS 表达式并返回序列化值。
   * @param {string} expression
   * @param {object} [options]
   * @param {boolean} [options.awaitPromise]
   * @param {boolean} [options.returnByValue]
   * @returns {Promise<any>}
   */
  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    return this.evaluateRaw(JSON.stringify(expression), { awaitPromise, returnByValue });
  }

  /**
   * 关闭 WebSocket 连接。
   * @returns {Promise<void>}
   */
  async close() {
    if (!this.ws || this.closed || this.ws.readyState >= 3) {
      this.closed = true;
      return;
    }
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.closed = true;
        resolve();
      };
      const timer = setTimeout(done, 400);
      this.ws.addEventListener('close', done, { once: true });
      if (this.ws.readyState < 2) {
        try {
          this.ws.close(1000, 'dxl-theme-done');
        } catch {
          done();
        }
      }
    });
  }
}
