import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';

export const DEBUG_PORT_FLAG = '--remote-debugging-port=0';
export const DEBUG_ADDRESS_FLAG = '--remote-debugging-address=127.0.0.1';
export const DEBUG_ARGS = Object.freeze([DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG]);
export const DESKTOP_MANAGED_MARKER = 'X-Dongxuelian-Theme-Managed=true';

function isSymlinkQuietly(targetPath) {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function scanShellTokens(argsText) {
  const text = String(argsText || '');
  const tokens = [];
  let current = '';
  let quote = '';
  let quoted = false;
  let inToken = false;
  let tokenStart = -1;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      inToken = true;
      if (quote === '"' && ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === '\\')) {
        current += ch + text[i + 1];
        i += 1;
        continue;
      }
      current += ch;
      if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ raw: current, start: tokenStart, end: i, quoted });
        current = '';
        quoted = false;
        inToken = false;
        tokenStart = -1;
      }
      continue;
    }
    if (!inToken) {
      inToken = true;
      tokenStart = i;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      quoted = true;
      current += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length && (text[i + 1] === '"' || text[i + 1] === "'")) {
      current += ch + text[i + 1];
      i += 1;
      continue;
    }
    current += ch;
  }
  if (inToken) {
    tokens.push({ raw: current, start: tokenStart, end: text.length, quoted });
  }
  return tokens;
}

function tokenizeArgs(argsText) {
  return scanShellTokens(argsText).map((item) => item.raw);
}

function stripQuotes(token) {
  return token.replace(/^["']|["']$/g, '');
}

function isExecLineConfigured(line) {
  const match = String(line || '').match(/^\s*Exec\s*=\s*(.+)$/);
  if (!match) return false;
  const { hasPort, hasAddress } = hasDebugFlags(match[1]);
  return hasPort && hasAddress;
}

export function serializeAsciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * 解析 Windows Shell Link (`.lnk`) 二进制结构中的目标程序与参数字段，仅用于识别快捷方式。
 * @param {Buffer} data
 * @returns {{ target: string|null, args?: string, icon?: string, workdir?: string, name?: string, rel?: string }|null}
 */
export function parseLnkBuffer(data) {
  if (!Buffer.isBuffer(data) || data.length < 76 || data.length > 1024 * 1024 || data.readUInt32LE(0) !== 0x4c) {
    return null;
  }
  const flags = data.readUInt32LE(0x14);
  const unicodeStr = Boolean(flags & 0x80);
  let pos = 76;
  if (flags & 0x01) {
    if (pos + 2 > data.length) return null;
    pos += 2 + data.readUInt16LE(pos);
  }
  if (pos > data.length) return null;

  let target = null;
  if (flags & 0x02) {
    if (pos + 12 > data.length) return null;
    const infoLen = data.readUInt32LE(pos);
    const infoHdrLen = data.readUInt32LE(pos + 4);
    const infoFlags = data.readUInt32LE(pos + 8);
    if (infoLen < 12 || pos + infoLen > data.length) return null;

    const readAnsiAt = (offsetField) => {
      if (infoLen < offsetField + 4) return null;
      const off = data.readUInt32LE(pos + offsetField);
      if (off <= 0 || off >= infoLen) return null;
      let end = data.indexOf(0, pos + off);
      if (end === -1 || end > pos + infoLen) end = pos + infoLen;
      return data.subarray(pos + off, end).toString('latin1');
    };
    const readUnicodeAt = (offsetField) => {
      if (infoHdrLen < 0x24 || infoLen < offsetField + 4) return null;
      const off = data.readUInt32LE(pos + offsetField);
      if (off <= 0 || off >= infoLen) return null;
      const raw = data.subarray(pos + off, pos + infoLen);
      let uend = raw.length;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        if (raw[i] === 0 && raw[i + 1] === 0) {
          uend = i;
          break;
        }
      }
      return raw.subarray(0, uend).toString('utf16le');
    };

    const localBase = (infoFlags & 0x01) ? (readUnicodeAt(28) ?? readAnsiAt(16)) : null;
    const commonSuffix = readUnicodeAt(32) ?? readAnsiAt(24);
    if (localBase && commonSuffix) {
      target = win32.join(localBase, commonSuffix);
    } else if (localBase !== null) {
      target = localBase;
    } else if (commonSuffix) {
      target = commonSuffix;
    }
    pos += infoLen;
  }

  const strings = {};
  for (const [flag, key] of [
    [0x04, 'name'],
    [0x08, 'rel'],
    [0x10, 'workdir'],
    [0x20, 'args'],
    [0x40, 'icon'],
  ]) {
    if (flags & flag) {
      if (pos + 2 > data.length) return null;
      const count = data.readUInt16LE(pos);
      pos += 2;
      const byteLen = count * (unicodeStr ? 2 : 1);
      if (pos + byteLen > data.length) return null;
      strings[key] = data.subarray(pos, pos + byteLen).toString(unicodeStr ? 'utf16le' : 'latin1');
      pos += byteLen;
    }
  }
  return { target, ...strings };
}

function hasDebugFlagsInList(argsList = []) {
  const clean = argsList.map((item) => stripQuotes(String(item)));
  return {
    hasPort: clean.some((item) => item === '--remote-debugging-port' || item.startsWith('--remote-debugging-port=')),
    hasAddress: clean.some(
      (item) => item === '--remote-debugging-address' || item.startsWith('--remote-debugging-address='),
    ),
  };
}

/**
 * 判断启动参数字符串是否已包含回环调试端口与地址参数。
 * @param {string} [argsText]
 * @returns {{ hasPort: boolean, hasAddress: boolean }}
 */
export function hasDebugFlags(argsText = '') {
  return hasDebugFlagsInList(tokenizeArgs(argsText));
}

/**
 * 判断 Windows 快捷方式是否指向 Antigravity 桌面客户端（自动排除 `--ide` 入口）。
 * @param {string} shortcutPath
 * @param {{ target?: string|null, args?: string, icon?: string }|null} info
 * @returns {boolean}
 */
export function isAntigravityDesktopShortcut(shortcutPath, info) {
  if (!info || !info.target) return false;
  const tokens = tokenizeArgs(info.args || '').map((t) => stripQuotes(t).toLowerCase());
  if (tokens.some((t) => t === '--ide' || t.startsWith('--ide='))) {
    return false;
  }
  const targetName = win32.basename(info.target).toLowerCase();
  if (targetName === 'antigravity.exe') {
    return true;
  }
  if (targetName === 'antigravityproxy.exe') {
    const lnkName = win32.basename(shortcutPath).toLowerCase();
    const iconName = info.icon ? win32.basename(info.icon).toLowerCase() : '';
    return lnkName === 'antigravity.lnk' || iconName === 'antigravity.exe';
  }
  return false;
}

/**
 * 在保留既有参数数组与 `--` 分隔符的前提下追加缺失的回环调试参数。
 * @param {readonly string[]} [argsList]
 * @returns {{ args: string[], added: string[] }}
 */
export function mergeDebugArgsArray(argsList = []) {
  const tokens = Array.from(argsList, (item) => String(item));
  const clean = tokens.map(stripQuotes);
  const { hasPort, hasAddress } = hasDebugFlagsInList(tokens);
  const added = [];
  if (!hasPort) added.push(DEBUG_PORT_FLAG);
  if (!hasAddress) added.push(DEBUG_ADDRESS_FLAG);
  if (added.length === 0) {
    return { args: tokens, added: [] };
  }
  const ddIndex = clean.indexOf('--');
  const next =
    ddIndex >= 0
      ? [...tokens.slice(0, ddIndex), ...added, ...tokens.slice(ddIndex)]
      : [...tokens, ...added];
  return { args: next, added };
}

/**
 * 在保留既有参数与 `--` 分隔符的前提下追加缺失的回环调试参数。
 * @param {string} [argsText]
 * @returns {{ args: string, added: string[] }}
 */
export function mergeDebugArguments(argsText = '') {
  const tokens = tokenizeArgs(argsText);
  const { args: next, added } = mergeDebugArgsArray(tokens);
  if (added.length === 0) {
    return { args: argsText || '', added: [] };
  }
  return { args: next.join(' '), added };
}

/**
 * 仅从参数数组中移除指定列表内由插件添加的启动参数。
 * @param {readonly string[]} [argsList]
 * @param {readonly string[]} [removeFlags]
 * @returns {string[]}
 */
export function stripDebugArgsArray(argsList = [], removeFlags = DEBUG_ARGS) {
  const targetSet = new Set(removeFlags);
  return Array.from(argsList, (item) => String(item)).filter((token) => !targetSet.has(stripQuotes(token)));
}

/**
 * 仅移除指定列表中由插件添加的启动参数。
 * @param {string} [argsText]
 * @param {readonly string[]} [removeFlags]
 * @returns {string}
 */
export function stripDebugArguments(argsText = '', removeFlags = DEBUG_ARGS) {
  return stripDebugArgsArray(tokenizeArgs(argsText), removeFlags).join(' ');
}

/**
 * 为 Linux `.desktop` 文件注入回环调试参数并标记托管段落。
 * @param {string} text
 * @returns {string}
 */
export function mergeDesktopEntry(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let inEntry = false;
  let markerWritten = lines.some((line) => line.trim() === DESKTOP_MANAGED_MARKER);
  const pushMarkerBeforeBlankLines = () => {
    let blanks = 0;
    while (out.length > 0 && out[out.length - 1] === '') {
      out.pop();
      blanks += 1;
    }
    out.push(DESKTOP_MANAGED_MARKER);
    for (let i = 0; i < blanks; i++) {
      out.push('');
    }
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (inEntry && !markerWritten) {
        pushMarkerBeforeBlankLines();
        markerWritten = true;
      }
      inEntry = trimmed === '[Desktop Entry]';
      out.push(line);
      continue;
    }
    const execMatch = line.match(/^(\s*Exec\s*=\s*)(.+)$/);
    if (execMatch) {
      let rhs = execMatch[2].trimEnd();
      const { hasPort, hasAddress } = hasDebugFlags(rhs);
      const missing = [];
      if (!hasPort) missing.push(DEBUG_PORT_FLAG);
      if (!hasAddress) missing.push(DEBUG_ADDRESS_FLAG);
      if (missing.length > 0) {
        const tokens = scanShellTokens(rhs);
        const fieldToken = tokens.find((t) => !t.quoted && /^%[fFuUdDnNickvm]$/.test(t.raw));
        const flags = missing.join(' ');
        if (fieldToken) {
          const before = rhs.slice(0, fieldToken.start).trimEnd();
          const after = rhs.slice(fieldToken.start);
          rhs = before ? `${before} ${flags} ${after}` : `${flags} ${after}`;
        } else {
          rhs = rhs ? `${rhs} ${flags}` : flags;
        }
      }
      out.push(execMatch[1] + rhs);
      continue;
    }
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') {
    out.pop();
  }
  if (inEntry && !markerWritten) {
    out.push(DESKTOP_MANAGED_MARKER);
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

function getWindowsShortcutRoots({ home = homedir(), env = process.env } = {}) {
  const isRealHome = resolve(home) === resolve(homedir());
  const appData = isRealHome && env.APPDATA ? env.APPDATA : join(home, 'AppData', 'Roaming');
  return [
    join(home, 'Desktop'),
    join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'),
  ];
}

function iterLnkFiles(roots) {
  const results = [];
  const seen = new Set();
  const walk = (dir) => {
    if (!existsSync(dir) || isSymlinkQuietly(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink() || isSymlinkQuietly(full)) continue;
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.lnk')) {
        const key = full.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          results.push(full);
        }
      }
    }
  };
  for (const root of roots) walk(root);
  return results;
}

function getLinuxDesktopPaths({ home = homedir(), env = process.env, systemDirs } = {}) {
  const isRealHome = resolve(home) === resolve(homedir());
  const dataHome = isRealHome && env.XDG_DATA_HOME ? env.XDG_DATA_HOME : join(home, '.local', 'share');
  const sysRoots = systemDirs || ['/usr/share/applications', '/usr/local/share/applications'];
  return {
    userFile: join(dataHome, 'applications', 'antigravity.desktop'),
    sysCandidates: sysRoots.map((dir) => join(dir, 'antigravity.desktop')),
  };
}

function defaultExecPowerShell(updates) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json',
    '$ws = New-Object -ComObject WScript.Shell',
    'foreach ($u in @($payload)) {',
    '  $item = Get-Item -LiteralPath $u.path',
    "  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing linked shortcut' }",
    '  $s = $ws.CreateShortcut($u.path)',
    '  $s.Arguments = [string]$u.args',
    '  $s.Save()',
    '}',
  ].join('\n');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 10000 },
      (error) => (error ? rejectPromise(error) : resolvePromise()),
    );
    child.stdin.end(serializeAsciiJson(updates), 'utf8');
  });
}

function atomicWriteJson(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function readJsonQuietly(filePath) {
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function readStrictJsonObject(filePath) {
  if (isSymlinkQuietly(filePath) || isSymlinkQuietly(dirname(filePath))) {
    return { ok: false, error: 'symlink' };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'invalid_root' };
    }
    return { ok: true, value: parsed };
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
}

/**
 * 解析 `agy-switch` 的 `gui_config.json` 配置文件路径（支持 `ABV_DATA_DIR` 覆盖）。
 * @param {object} [options]
 * @param {string} [options.home]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {string}
 */
export function getAgySwitchConfigPath({ home = homedir(), env = process.env } = {}) {
  const isRealHome = resolve(home) === resolve(homedir());
  const envDataDir = typeof env?.ABV_DATA_DIR === 'string' ? env.ABV_DATA_DIR.trim() : '';
  if (envDataDir && (isRealHome || env !== process.env)) {
    return join(envDataDir, 'gui_config.json');
  }
  return join(home, '.antigravity_tools', 'gui_config.json');
}

/**
 * 检查本机 `agy-switch` 配置中的 `antigravity_args` 是否已包含回环 CDP 调试参数。
 * 未检测到配置文件时返回 `detected: false, configured: true`，避免误报未安装用户。
 * @param {object} [options]
 * @returns {{ detected: boolean, configured: boolean, configPath: string, args: string[]|null, error?: string }}
 */
export function inspectAgySwitchLaunch({ home = homedir(), env = process.env } = {}) {
  const configPath = getAgySwitchConfigPath({ home, env });
  if (isSymlinkQuietly(configPath)) {
    return { detected: true, configured: false, configPath, args: null, error: 'symlink' };
  }
  if (!existsSync(configPath)) {
    return { detected: false, configured: true, configPath, args: null };
  }
  const parsed = readStrictJsonObject(configPath);
  if (!parsed.ok) {
    return { detected: true, configured: false, configPath, args: null, error: parsed.error };
  }
  const rawArgs = parsed.value.antigravity_args;
  if (rawArgs === null || rawArgs === undefined) {
    return { detected: true, configured: false, configPath, args: null };
  }
  if (!Array.isArray(rawArgs)) {
    return { detected: true, configured: false, configPath, args: null, error: 'unsupported_type' };
  }
  const args = rawArgs.map(String);
  const { hasPort, hasAddress } = hasDebugFlagsInList(args);
  return {
    detected: true,
    configured: hasPort && hasAddress,
    configPath,
    args,
  };
}

/**
 * 自动为 `agy-switch` 配置文件补充 `antigravity_args` 回环调试参数并记录可逆追踪状态。
 * 遇到损坏 JSON、符号链接或非数组类型 `antigravity_args` 时拒绝写入，避免破坏原有配置。
 * @param {object} [options]
 * @returns {Promise<{ detected: boolean, configured: boolean, repaired: boolean, configPath: string, added?: string[] }>}
 */
export async function ensureAgySwitchLaunchConfig({
  home = homedir(),
  env = process.env,
  stateFile,
} = {}) {
  const configPath = getAgySwitchConfigPath({ home, env });
  if (isSymlinkQuietly(configPath)) {
    return { detected: true, configured: false, repaired: false, configPath };
  }
  if (!existsSync(configPath)) {
    return { detected: false, configured: true, repaired: false, configPath };
  }
  const parsed = readStrictJsonObject(configPath);
  if (!parsed.ok) {
    return { detected: true, configured: false, repaired: false, configPath };
  }

  const config = parsed.value;
  const hasOwn = Object.prototype.hasOwnProperty.call(config, 'antigravity_args');
  const wasMissing = !hasOwn;
  const wasNull = hasOwn && config.antigravity_args === null;
  if (hasOwn && config.antigravity_args !== null && config.antigravity_args !== undefined && !Array.isArray(config.antigravity_args)) {
    return { detected: true, configured: false, repaired: false, configPath };
  }

  const currentArgs = Array.isArray(config.antigravity_args) ? config.antigravity_args.map(String) : [];
  const merged = mergeDebugArgsArray(currentArgs);
  if (merged.added.length === 0) {
    return { detected: true, configured: true, repaired: false, configPath };
  }

  config.antigravity_args = merged.args;
  try {
    atomicWriteJson(configPath, config);
  } catch {
    return { detected: true, configured: false, repaired: false, configPath };
  }

  if (stateFile) {
    try {
      const state = readJsonQuietly(stateFile);
      const tracked =
        state.agySwitch && typeof state.agySwitch === 'object' && !Array.isArray(state.agySwitch)
          ? { ...state.agySwitch }
          : {};
      const prev = tracked[configPath] && typeof tracked[configPath] === 'object' ? tracked[configPath] : null;
      const flags = Array.isArray(prev?.flags) ? prev.flags.filter((f) => DEBUG_ARGS.includes(f)) : [];
      for (const flag of merged.added) {
        if (!flags.includes(flag)) flags.push(flag);
      }
      tracked[configPath] = {
        flags,
        restoreNull: prev ? Boolean(prev.restoreNull) : wasNull,
        restoreMissing: prev ? Boolean(prev.restoreMissing) : wasMissing,
      };
      state.agySwitch = tracked;
      atomicWriteJson(stateFile, state);
    } catch {
      // 状态写入失败不影响主配置已生效
    }
  }

  return { detected: true, configured: true, repaired: true, configPath, added: merged.added };
}

/**
 * 仅撤回此前由本工具记录添加到 `agy-switch` 配置中的调试参数，并按需还原 `null` 或缺省状态。
 * @param {object} [options]
 * @returns {Promise<{ revertedCount: number }>}
 */
export async function removeAgySwitchLaunchConfig({ stateFile } = {}) {
  if (!stateFile || !existsSync(stateFile)) {
    return { revertedCount: 0 };
  }
  const state = readJsonQuietly(stateFile);
  if (!state.agySwitch || typeof state.agySwitch !== 'object' || Array.isArray(state.agySwitch)) {
    return { revertedCount: 0 };
  }

  let revertedCount = 0;
  const remaining = {};
  for (const [configPath, entry] of Object.entries(state.agySwitch)) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.flags)) continue;
    if (!existsSync(configPath) && !isSymlinkQuietly(configPath)) continue;
    if (isSymlinkQuietly(configPath)) {
      remaining[configPath] = entry;
      continue;
    }
    const parsed = readStrictJsonObject(configPath);
    if (!parsed.ok) {
      remaining[configPath] = entry;
      continue;
    }
    const config = parsed.value;
    if (!Array.isArray(config.antigravity_args)) continue;
    const allowed = entry.flags.filter((f) => DEBUG_ARGS.includes(f));
    const currentArgs = config.antigravity_args.map(String);
    const stripped = stripDebugArgsArray(currentArgs, allowed);
    if (stripped.length !== currentArgs.length) {
      if (stripped.length === 0 && entry.restoreMissing) {
        delete config.antigravity_args;
      } else if (stripped.length === 0 && entry.restoreNull) {
        config.antigravity_args = null;
      } else {
        config.antigravity_args = stripped;
      }
      try {
        atomicWriteJson(configPath, config);
        revertedCount += 1;
      } catch {
        remaining[configPath] = entry;
      }
    }
  }

  if (Object.keys(remaining).length > 0) {
    state.agySwitch = remaining;
  } else {
    delete state.agySwitch;
  }
  atomicWriteJson(stateFile, state);
  return { revertedCount };
}

function inspectNativeDesktopLaunch({
  platform = process.platform,
  home = homedir(),
  env = process.env,
} = {}) {
  if (platform === 'win32') {
    const entrypoints = [];
    let allReady = true;
    for (const lnk of iterLnkFiles(getWindowsShortcutRoots({ home, env }))) {
      try {
        const info = parseLnkBuffer(readFileSync(lnk));
        if (!isAntigravityDesktopShortcut(lnk, info)) continue;
        entrypoints.push(lnk);
        const { hasPort, hasAddress } = hasDebugFlags(info.args || '');
        if (!hasPort || !hasAddress) allReady = false;
      } catch {
        // 忽略无权限或损坏的快捷方式
      }
    }
    return { configured: entrypoints.length > 0 && allReady, supported: true, entrypoints };
  }

  if (platform === 'linux') {
    const { userFile } = getLinuxDesktopPaths({ home, env });
    if (isSymlinkQuietly(userFile) || !existsSync(userFile)) {
      return { configured: false, supported: true, entrypoints: [] };
    }
    try {
      const content = readFileSync(userFile, 'utf8');
      const execLines = content.split(/\r?\n/).filter((line) => /^\s*Exec\s*=/.test(line));
      const configured = execLines.length > 0 && execLines.every(isExecLineConfigured);
      return { configured, supported: true, entrypoints: [userFile] };
    } catch {
      return { configured: false, supported: true, entrypoints: [] };
    }
  }

  return { configured: false, supported: false, entrypoints: [] };
}

/**
 * 检查用户桌面快捷方式、`.desktop` 入口以及本机 `agy-switch` 配置是否均已配置回环 CDP 调试参数。
 * @param {object} [options]
 * @returns {{ configured: boolean, supported: boolean, entrypoints: string[], agySwitch: ReturnType<typeof inspectAgySwitchLaunch> }}
 */
export function inspectDesktopLaunch({
  platform = process.platform,
  home = homedir(),
  env = process.env,
} = {}) {
  const nativeStatus = inspectNativeDesktopLaunch({ platform, home, env });
  const agySwitch = inspectAgySwitchLaunch({ home, env });
  const agySwitchReady = !agySwitch.detected || agySwitch.configured;
  return {
    ...nativeStatus,
    configured: nativeStatus.supported ? nativeStatus.configured && agySwitchReady : false,
    agySwitch,
  };
}

/**
 * 自动修复当前用户拥有的 Antigravity 桌面入口与 `agy-switch` 配置参数，确保跨客户端更新与自动切号自愈。
 * @param {object} [options]
 * @returns {Promise<{ configured: boolean, repaired: boolean, supported: boolean, entrypoints: string[], agySwitch: Awaited<ReturnType<typeof ensureAgySwitchLaunchConfig>> }>}
 */
export async function ensureDesktopLaunchConfig({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  stateFile,
  execPowerShell = defaultExecPowerShell,
  systemDirs,
} = {}) {
  const nativeStatus = inspectNativeDesktopLaunch({ platform, home, env });
  let desktopConfigured = nativeStatus.configured;
  let desktopRepaired = false;
  let entrypoints = nativeStatus.entrypoints;

  if (!nativeStatus.configured) {
    if (platform === 'win32') {
      const updates = [];
      entrypoints = [];
      for (const lnk of iterLnkFiles(getWindowsShortcutRoots({ home, env }))) {
        try {
          const info = parseLnkBuffer(readFileSync(lnk));
          if (!isAntigravityDesktopShortcut(lnk, info)) continue;
          entrypoints.push(lnk);
          const merged = mergeDebugArguments(info.args || '');
          if (merged.added.length > 0) {
            updates.push({ path: lnk, args: merged.args, added: merged.added });
          }
        } catch {
          // 跳过不可读快捷方式
        }
      }
      if (updates.length === 0) {
        desktopConfigured = entrypoints.length > 0;
      } else {
        try {
          await execPowerShell(updates.map(({ path, args }) => ({ path, args })));
          if (stateFile) {
            const state = readJsonQuietly(stateFile);
            const tracked =
              state.windowsShortcuts && typeof state.windowsShortcuts === 'object'
                ? { ...state.windowsShortcuts }
                : {};
            for (const item of updates) {
              const existing = Array.isArray(tracked[item.path])
                ? tracked[item.path].filter((f) => DEBUG_ARGS.includes(f))
                : [];
              for (const flag of item.added) {
                if (!existing.includes(flag)) existing.push(flag);
              }
              tracked[item.path] = existing;
            }
            state.windowsShortcuts = tracked;
            atomicWriteJson(stateFile, state);
          }
          desktopConfigured = true;
          desktopRepaired = true;
        } catch {
          desktopConfigured = false;
        }
      }
    } else if (platform === 'linux') {
      const { userFile, sysCandidates } = getLinuxDesktopPaths({ home, env, systemDirs });
      if (isSymlinkQuietly(userFile) || isSymlinkQuietly(dirname(userFile))) {
        desktopConfigured = false;
        entrypoints = [];
      } else {
        let source = null;
        let unmanagedExisting = false;
        if (existsSync(userFile)) {
          try {
            const existing = readFileSync(userFile, 'utf8');
            if (!existing.includes(DESKTOP_MANAGED_MARKER)) {
              const execLines = existing.split(/\r?\n/).filter((line) => /^\s*Exec\s*=/.test(line));
              desktopConfigured = execLines.length > 0 && execLines.every(isExecLineConfigured);
              entrypoints = [userFile];
              unmanagedExisting = true;
            } else {
              source = existing;
            }
          } catch {
            desktopConfigured = false;
            entrypoints = [];
            unmanagedExisting = true;
          }
        } else {
          for (const candidate of sysCandidates) {
            if (isSymlinkQuietly(candidate) || !existsSync(candidate)) continue;
            try {
              source = readFileSync(candidate, 'utf8');
              break;
            } catch {
              // 尝试下一个系统模板
            }
          }
        }
        if (!unmanagedExisting && source !== null) {
          const updated = mergeDesktopEntry(source);
          try {
            mkdirSync(dirname(userFile), { recursive: true });
            const tmp = `${userFile}.${process.pid}.tmp`;
            writeFileSync(tmp, updated, { encoding: 'utf8', mode: 0o644 });
            renameSync(tmp, userFile);
            if (stateFile) {
              const state = readJsonQuietly(stateFile);
              state.linuxDesktopFile = userFile;
              atomicWriteJson(stateFile, state);
            }
            desktopConfigured = true;
            desktopRepaired = true;
            entrypoints = [userFile];
          } catch {
            desktopConfigured = false;
            entrypoints = [];
          }
        } else if (!unmanagedExisting) {
          desktopConfigured = false;
          entrypoints = [];
        }
      }
    }
  }

  const agySwitch = await ensureAgySwitchLaunchConfig({ home, env, stateFile });
  const agySwitchReady = !agySwitch.detected || agySwitch.configured;
  return {
    configured: nativeStatus.supported ? desktopConfigured && agySwitchReady : false,
    repaired: desktopRepaired || agySwitch.repaired,
    supported: nativeStatus.supported,
    entrypoints,
    agySwitch,
  };
}

/**
 * 仅撤回此前由本工具记录添加到用户启动入口与 `agy-switch` 配置中的调试参数。
 * @param {object} [options]
 * @returns {Promise<{ revertedCount: number, revertedAgySwitch: number }>}
 */
export async function removeDesktopLaunchConfig({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  stateFile,
  execPowerShell = defaultExecPowerShell,
} = {}) {
  if (!stateFile || !existsSync(stateFile)) {
    return { revertedCount: 0, revertedAgySwitch: 0 };
  }
  const state = readJsonQuietly(stateFile);
  let desktopReverted = 0;

  if (platform === 'win32' && state.windowsShortcuts && typeof state.windowsShortcuts === 'object') {
    const updates = [];
    for (const [lnkPath, flags] of Object.entries(state.windowsShortcuts)) {
      if (!Array.isArray(flags) || isSymlinkQuietly(lnkPath) || !existsSync(lnkPath)) continue;
      try {
        const info = parseLnkBuffer(readFileSync(lnkPath));
        if (!isAntigravityDesktopShortcut(lnkPath, info)) continue;
        const allowed = flags.filter((f) => DEBUG_ARGS.includes(f));
        const stripped = stripDebugArguments(info.args || '', allowed);
        if (stripped !== (info.args || '')) {
          updates.push({ path: lnkPath, args: stripped });
        }
      } catch {
        // 忽略单条失败
      }
    }
    let windowsRevertFailed = false;
    if (updates.length > 0) {
      try {
        await execPowerShell(updates);
        desktopReverted = updates.length;
      } catch {
        windowsRevertFailed = true;
      }
    }
    if (!windowsRevertFailed) {
      delete state.windowsShortcuts;
      atomicWriteJson(stateFile, state);
    }
  } else if (platform === 'linux' && typeof state.linuxDesktopFile === 'string') {
    const target = state.linuxDesktopFile;
    if (!isSymlinkQuietly(target) && existsSync(target)) {
      try {
        if (readFileSync(target, 'utf8').includes(DESKTOP_MANAGED_MARKER)) {
          unlinkSync(target);
          desktopReverted = 1;
        }
      } catch {
        // 忽略删除失败
      }
    }
    delete state.linuxDesktopFile;
    atomicWriteJson(stateFile, state);
  }

  const agySwitchRes = await removeAgySwitchLaunchConfig({ stateFile });
  return {
    revertedCount: desktopReverted + agySwitchRes.revertedCount,
    revertedAgySwitch: agySwitchRes.revertedCount,
  };
}
