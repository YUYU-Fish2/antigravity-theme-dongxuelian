import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  cleanupExitedPidFile,
  createDaemonLogger,
  isNodeProcessPid,
  parseCliArgs,
  readLiveWatcherPid,
  removeOnce,
  rotateLogIfNeeded,
  tryStopWatcherByPidFile,
  watchLoop,
} from '../src/runner.js';
import {
  LINUX_DESKTOP_FILENAME,
  MACOS_LAUNCHD_LABEL,
  WINDOWS_REG_VALUE,
  WINDOWS_TASK_NAME,
  buildLinuxDesktopEntry,
  buildMacLaunchAgentPlist,
  buildPowerShellEncodedCommand,
  buildWatchDaemonArgs,
  buildWindowsVbsScript,
  getInstallStatus,
  installTheme,
  normalizeInstallOptions,
  uninstallTheme,
} from '../src/service.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

test('watch CLI 在加载 watch.js 前启用 .runtime 下的 V8 编译缓存', () => {
  const source = readFileSync(join(REPO_ROOT, 'bin', 'watch.js'), 'utf8');
  assert.doesNotMatch(source, /from ['"]\.\./);
  const enable = source.indexOf("nodeModule.enableCompileCache?.(join(rootDir, '.runtime', 'compile-cache'))");
  assert.ok(enable >= 0 && source.indexOf("import('../src/watch.js')") > enable);
});

test('uninstallTheme 清理包含 V8 编译缓存的整个 .runtime', async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dxl-service-cache-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const runtime = join(rootDir, '.runtime');
  const compileCache = join(runtime, 'compile-cache');
  mkdirSync(compileCache, { recursive: true });
  writeFileSync(join(compileCache, 'bytecode'), 'cached');
  await uninstallTheme({
    rootDir, home: rootDir, env: {}, platform: 'linux', portFile: join(rootDir, 'missing-port'),
    logger: { log() {}, warn() {} },
  });
  assert.equal(existsSync(runtime), false);
});

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x81, len]), payload]);
  }
  if (len < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(len), 2);
  return Buffer.concat([header, payload]);
}

function tryDecodeWsFrame(buffer) {
  if (buffer.length < 2) return null;
  const opcode = buffer[0] & 0x0f;
  const masked = (buffer[1] & 0x80) !== 0;
  let length = buffer[1] & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < offset + 2) return null;
    length = buffer.readUInt16BE(offset);
    offset += 2;
  } else if (length === 127) {
    if (buffer.length < offset + 8) return null;
    length = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
  }

  let maskKey = null;
  if (masked) {
    if (buffer.length < offset + 4) return null;
    maskKey = buffer.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buffer.length < offset + length) return null;

  const data = Buffer.from(buffer.subarray(offset, offset + length));
  if (maskKey) {
    for (let i = 0; i < data.length; i++) {
      data[i] ^= maskKey[i % 4];
    }
  }
  return {
    opcode,
    payload: data.toString('utf8'),
    bytesConsumed: offset + length,
  };
}

/** 启动轻量本地 Mock CDP 服务端，用于隔离验证真实 daemon 注入与卸载流程 */
async function startMockCdpServer() {
  const calls = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = server.address();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'page-service-test',
            type: 'page',
            title: 'Antigravity',
            url: 'vscode-file://vscode-app/workbench/workbench.html',
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/service`,
          },
        ])
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n')
    );

    sockets.add(socket);
    socket.on('error', () => {});
    let recvBuffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      while (true) {
        const frame = tryDecodeWsFrame(recvBuffer);
        if (!frame) break;
        recvBuffer = recvBuffer.subarray(frame.bytesConsumed);
        if (frame.opcode === 0x8) {
          socket.end();
          break;
        }
        if (frame.opcode === 0x1) {
          const msg = JSON.parse(frame.payload);
          calls.push(msg);
          socket.write(
            encodeWsTextFrame(
              JSON.stringify({
                id: msg.id,
                result: {
                  result: {
                    type: 'object',
                    value: {
                      applied: true,
                      removed: true,
                      styleRemoved: true,
                      attrCount: 2,
                      i18nRestored: 1,
                    },
                  },
                },
              })
            )
          );
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    calls,
    async close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitForCondition(predicate, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return predicate();
}

/** 创建隔离临时工作区，避免测试污染仓库目录与宿主机配置 */
function createIsolatedRepoCopy(prefix = 'dxl-service-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  cpSync(join(REPO_ROOT, 'package.json'), join(tempRoot, 'package.json'));
  cpSync(join(REPO_ROOT, 'bin'), join(tempRoot, 'bin'), { recursive: true });
  cpSync(join(REPO_ROOT, 'src'), join(tempRoot, 'src'), { recursive: true });
  cpSync(join(REPO_ROOT, 'assets'), join(tempRoot, 'assets'), { recursive: true });
  return tempRoot;
}

/** 构造隔离 Windows execFileImpl 模拟器，精准解析 PowerShell EncodedCommand */
function createWindowsExecMock({ failTaskRegister = false, onStartTask = null } = {}) {
  const invocations = [];
  const state = {
    taskRegistered: false,
    taskStarted: false,
    regValue: null,
  };

  async function execFileImpl(file, args = []) {
    invocations.push({ file, args: [...args] });
    const lower = String(file).toLowerCase();

    if (lower.includes('powershell')) {
      const encodedIdx = args.indexOf('-EncodedCommand');
      const script =
        encodedIdx >= 0
          ? Buffer.from(args[encodedIdx + 1], 'base64').toString('utf16le')
          : '';

      if (script.includes('Register-ScheduledTask')) {
        if (failTaskRegister) {
          throw new Error('Access is denied (simulated)');
        }
        state.taskRegistered = true;
        state.taskScript = script;
        if (script.includes('Remove-ItemProperty')) {
          state.regValue = null;
        }
        return { stdout: '', stderr: '' };
      }
      if (script.includes('Start-ScheduledTask')) {
        if (typeof onStartTask === 'function' && state.taskRegistered) {
          state.taskStarted = true;
          onStartTask();
          return { stdout: '', stderr: '' };
        }
        throw new Error('Task start skipped (mock)');
      }
      if (script.includes('Unregister-ScheduledTask')) {
        let out = '';
        if (state.taskRegistered) {
          state.taskRegistered = false;
          out += 'TASK_REMOVED\r\n';
        }
        if (script.includes('REG_REMOVED')) {
          if (state.regValue) {
            out += 'REG_REMOVED\r\n';
          }
          state.regValue = null;
        }
        return { stdout: out, stderr: '' };
      }
      if (script.includes('Get-ScheduledTask') && script.includes('REG:PRESENT')) {
        let out = '';
        if (state.taskRegistered) out += 'TASK:Ready\r\n';
        if (state.regValue) out += 'REG:PRESENT\r\n';
        return { stdout: out, stderr: '' };
      }
      if (script.includes('Get-ScheduledTask')) {
        return { stdout: state.taskRegistered ? 'Ready\r\n' : '', stderr: '' };
      }
      if (script.includes('Set-ItemProperty')) {
        const match = script.match(/-Value '((?:[^']|'')*)'/);
        state.regValue = match ? match[1].replaceAll("''", "'") : 'registered';
        return { stdout: '', stderr: '' };
      }
      if (script.includes('REG_REMOVED')) {
        const existed = Boolean(state.regValue);
        state.regValue = null;
        return { stdout: existed ? 'REG_REMOVED\r\n' : '', stderr: '' };
      }
      if (script.includes('Remove-ItemProperty')) {
        state.regValue = null;
        return { stdout: '', stderr: '' };
      }
      if (script.includes('Get-ItemProperty') && script.includes('PRESENT')) {
        return { stdout: state.regValue ? 'PRESENT\r\n' : '', stderr: '' };
      }
    }

    throw new Error(`未预期的外部命令模拟调用: ${file} ${args.join(' ')}`);
  }

  return { execFileImpl, invocations, state };
}

test('normalizeInstallOptions 与 buildWatchDaemonArgs 正确标准化选项并生成参数', () => {
  const normalized = normalizeInstallOptions(
    {
      port: 9333,
      avatar: false,
      shift: false,
      i18n: false,
      i18nOverride: './custom/i18n.json',
    },
    'E:\\示例\\主题目录'
  );

  assert.equal(normalized.port, 9333);
  assert.equal(normalized.avatar, false);
  assert.equal(normalized.shift, false);
  assert.equal(normalized.i18n, false);
  assert.equal(normalized.i18nOverride, join('E:\\示例\\主题目录', './custom/i18n.json'));

  const args = buildWatchDaemonArgs(normalized);
  assert.deepEqual(args, [
    '--daemon',
    '--if-not-running',
    '--port',
    '9333',
    '--no-avatar',
    '--no-shift',
    '--i18n-override',
    join('E:\\示例\\主题目录', './custom/i18n.json'),
  ]);

  const noGuardArgs = buildWatchDaemonArgs(
    { avatar: true, shift: true, i18n: true },
    { includeIfNotRunning: false }
  );
  assert.deepEqual(noGuardArgs, ['--daemon', '--i18n']);

  const i18nOnlyNorm = normalizeInstallOptions({ i18nOnly: true });
  assert.equal(i18nOnlyNorm.i18nOnly, true);
  assert.equal(i18nOnlyNorm.i18n, true);
  assert.equal(i18nOnlyNorm.avatar, false);
  assert.equal(i18nOnlyNorm.shift, false);
  assert.equal(i18nOnlyNorm.snow, false);
  assert.deepEqual(buildWatchDaemonArgs(i18nOnlyNorm, { includeIfNotRunning: false }), ['--daemon', '--i18n-only']);
});

test('自启模板拒绝路径、参数中的 CR、LF、NUL，Linux Exec 双层转义', () => {
  const base = { nodePath: 'node', rootDir: '/tmp/dxl', watchScriptPath: '/tmp/dxl/bin/watch.js',
    daemonArgs: ['--daemon'], logFile: '/tmp/dxl/watch.log' };
  for (const build of [buildWindowsVbsScript, buildMacLaunchAgentPlist, buildLinuxDesktopEntry]) {
    for (const control of ['\r', '\n', '\0']) {
      const bad = '/path' + control + 'Exec=other';
      for (const patch of [{ rootDir: bad }, { nodePath: bad }, { watchScriptPath: bad },
        { nodeArgs: [bad] }, { daemonArgs: [bad] }]) {
        assert.throws(() => build({ ...base, ...patch }), /控制字符/);
      }
      assert.throws(() => buildWindowsVbsScript({ ...base, pidFile: bad }), /控制字符/);
      assert.throws(() => buildMacLaunchAgentPlist({ ...base, logFile: bad }), /控制字符/);
      assert.throws(() => buildMacLaunchAgentPlist({ ...base, label: bad }), /控制字符/);
    }
  }
  const entry = buildLinuxDesktopEntry({ ...base, daemonArgs: [String.raw`a\b%U`] });
  assert.ok(entry.includes(String.raw`"a\\\\b%%U"`));
});

test('launchctl 注册失败时明确报错且不启动守护或写入成功状态', async (t) => {
  const rootDir = createIsolatedRepoCopy();
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  await assert.rejects(installTheme({
    rootDir, home: rootDir, platform: 'darwin', env: {},
    execFileImpl: async (_, [action]) => { throw new Error(action + ' failed'); },
    spawnImpl: () => assert.fail('不应在注册失败后启动'),
  }), /launchctl.*load failed/);
  assert.equal(existsSync(join(rootDir, '.runtime', 'install-state.json')), false);
});

function spawnPidFixture(t, foreign = false) {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-pid-'));
  const pidFile = join(dir, '.watch.pid');
  mkdirSync(join(dir, 'bin'));
  const entry = join(dir, 'bin', 'watch.js');
  const script = foreign ? join(dir, 'dev-server.js') : entry;
  writeFileSync(script, 'setInterval(() => {}, 1000)');
  const child = spawn(process.execPath, [script, foreign ? entry : '--daemon'], {
    stdio: 'ignore', windowsHide: true,
  });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(pidFile, String(child.pid));
  return { child, pidFile };
}

test('无关 Node 开发服务即便参数含 watch.js 也不会被识别为守护或收到终止信号', (t) => {
  const { child, pidFile } = spawnPidFixture(t, true);
  assert.equal(readLiveWatcherPid(pidFile), null);
  assert.equal(tryStopWatcherByPidFile(pidFile).signaled, false);
  assert.equal(process.kill(child.pid, 0), true);
  assert.equal(readFileSync(pidFile, 'utf8'), String(child.pid));
});

test('终止失败或刚发送信号且尚未退出时保留原 PID 文件', (t) => {
  const { child, pidFile } = spawnPidFixture(t);
  const kill = process.kill;
  let denied;
  t.mock.method(process, 'kill', (pid, signal) => {
    if (pid !== child.pid || signal !== 'SIGTERM') return kill(pid, signal);
    if (denied) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return true;
  });
  for (denied of [true, false]) {
    assert.equal(tryStopWatcherByPidFile(pidFile).signaled, !denied);
    assert.equal(readFileSync(pidFile, 'utf8'), String(child.pid));
  }
});

test('脚本模板生成函数正确处理中文路径与特殊字符转义', () => {
  const script = `$target = 'E:\\AGY_workspace\\主题开发\\run.vbs'`;
  const encoded = buildPowerShellEncodedCommand(script);
  assert.equal(Buffer.from(encoded, 'base64').toString('utf16le'), script);

  const vbs = buildWindowsVbsScript({
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    watchScriptPath: 'E:\\AGY_workspace\\主题开发\\bin\\watch.js',
    rootDir: 'E:\\AGY_workspace\\主题开发',
    daemonArgs: ['--daemon', '--if-not-running', '--i18n-override', 'E:\\A "B"\\override.json'],
  });
  assert.ok(vbs.includes('CreateObject("WScript.Shell")'));
  assert.ok(vbs.includes('shell.CurrentDirectory = "E:\\AGY_workspace\\主题开发"'));
  assert.ok(vbs.includes('""C:\\Program Files\\nodejs\\node.exe""'));
  assert.ok(vbs.includes('""E:\\AGY_workspace\\主题开发\\bin\\watch.js""'));
  assert.ok(vbs.includes('""--daemon""'));
  assert.ok(vbs.includes('shell.Run("'));
  assert.ok(vbs.includes(', 0, True'));
  assert.ok(vbs.includes('If Not fso.FileExists(pidFile) Then WScript.Quit 0'));
  assert.ok(vbs.includes('Loop'));
  assert.match(vbs, /WScript\.Sleep 1500\s+If Not fso\.FileExists\(pidFile\) Then WScript\.Quit 0/);
  // 启动检查应精确匹配本项目脚本路径
  assert.ok(vbs.includes('pidFile = "E:\\AGY_workspace\\主题开发\\.watch.pid"'));
  assert.ok(!vbs.includes("CommandLine LIKE '%watch.js%'"));
  assert.ok(vbs.includes('InStr('));
  assert.ok(vbs.includes('WScript.Quit 0'));
  assert.ok(vbs.indexOf('WScript.Quit 0') < vbs.indexOf('shell.Run("'));

  const plist = buildMacLaunchAgentPlist({
    label: MACOS_LAUNCHD_LABEL,
    nodePath: '/usr/local/bin/node',
    watchScriptPath: '/Users/test/theme & co/bin/watch.js',
    rootDir: '/Users/test/theme & co',
    daemonArgs: ['--daemon'],
    logFile: '/Users/test/theme & co/watch.log',
  });
  assert.ok(plist.includes('<key>RunAtLoad</key>\n  <true/>'));
  assert.ok(plist.includes('/Users/test/theme &amp; co/bin/watch.js'));
  assert.ok(plist.includes(`<string>${MACOS_LAUNCHD_LABEL}</string>`));

  const desktop = buildLinuxDesktopEntry({
    nodePath: '/usr/bin/node',
    watchScriptPath: '/home/u/antigravity theme/bin/watch.js',
    rootDir: '/home/u/antigravity theme',
    daemonArgs: ['--daemon', '--port', '9222'],
  });
  assert.ok(desktop.includes('[Desktop Entry]'));
  assert.ok(desktop.includes('X-GNOME-Autostart-enabled=true'));
  assert.ok(desktop.includes('Path=/home/u/antigravity theme'));
  assert.ok(
    desktop.includes(
      '/usr/bin/node "/home/u/antigravity theme/bin/watch.js" --daemon --port 9222'
    )
  );
});

test('rotateLogIfNeeded 正确轮转超限日志，--if-not-running 不重复启动已有守护进程', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'dxl-log-rotate-'));
  let dummyChild = null;
  try {
    const logFile = join(tempDir, 'watch.log');
    const rotatedFile = `${logFile}.1`;

    writeFileSync(logFile, 'A'.repeat(200), 'utf8');
    rotateLogIfNeeded(logFile, 100);
    assert.equal(existsSync(logFile), false);
    assert.equal(readFileSync(rotatedFile, 'utf8'), 'A'.repeat(200));

    writeFileSync(logFile, 'B'.repeat(150), 'utf8');
    rotateLogIfNeeded(logFile, 100);
    assert.equal(existsSync(logFile), false);
    assert.equal(readFileSync(rotatedFile, 'utf8'), 'B'.repeat(150));

    // createDaemonLogger 常驻运行期间超过 maxBytes 也应自动轮转
    const daemonLogger = createDaemonLogger(logFile, { maxBytes: 80 });
    daemonLogger.log('line-1-' + 'X'.repeat(60));
    daemonLogger.log('line-2-' + 'Y'.repeat(60));
    assert.equal(existsSync(rotatedFile), true);
    assert.ok(readFileSync(rotatedFile, 'utf8').includes('line-1-'));
    assert.ok(readFileSync(logFile, 'utf8').includes('line-2-'));

    // 使用同一安装目录中的守护入口模拟存活进程。
    const entry = join(tempDir, 'bin', 'watch.js');
    mkdirSync(join(tempDir, 'bin'));
    writeFileSync(entry, 'setInterval(() => {}, 1000)');
    dummyChild = spawn(process.execPath, [entry, '--daemon'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const pidFile = join(tempDir, '.watch.pid');
    writeFileSync(pidFile, `${dummyChild.pid}\n`, 'utf8');
    const logs = [];
    await watchLoop({
      rootDir: tempDir,
      pidFile,
      logFile,
      daemon: true,
      ifNotRunning: true,
      logger: {
        log: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
    });
    assert.ok(
      logs.some((line) => line.includes(`PID ${dummyChild.pid}`) && line.includes('跳过重复启动'))
    );
    assert.equal(readLiveWatcherPid(pidFile), dummyChild.pid);

    // 验证不存在的 PID 不会被误判存活且能清理过期 PID 文件
    const fakePid = 99999999;
    writeFileSync(pidFile, `${fakePid}\n`, 'utf8');
    assert.equal(isNodeProcessPid(fakePid), false);
    cleanupExitedPidFile(pidFile, fakePid);
    assert.equal(existsSync(pidFile), false);

    assert.deepEqual(parseCliArgs(['--daemon', '--if-not-running', '--port=9229']), {
      port: 9229,
      avatar: true,
      shift: true,
      i18n: false,
      i18nOnly: false,
      snow: true,
      i18nOverride: undefined,
      daemon: true,
      ifNotRunning: true,
      help: false,
    });
  } finally {
    if (dummyChild?.pid) {
      try {
        process.kill(dummyChild.pid, 'SIGKILL');
      } catch {}
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Windows 主路径（任务计划程序）：installTheme -> getInstallStatus -> uninstallTheme 完整闭环（含中文路径与真实后台进程）', async () => {
  const tempBase = mkdtempSync(join(tmpdir(), 'dxl-win-中文路径-'));
  const tempRoot = join(tempBase, '主题工作区');
  cpSync(join(REPO_ROOT, 'package.json'), join(tempRoot, 'package.json'));
  cpSync(join(REPO_ROOT, 'bin'), join(tempRoot, 'bin'), { recursive: true });
  cpSync(join(REPO_ROOT, 'src'), join(tempRoot, 'src'), { recursive: true });
  cpSync(join(REPO_ROOT, 'assets'), join(tempRoot, 'assets'), { recursive: true });

  const cdp = await startMockCdpServer();
  const portFile = join(tempBase, 'cdp.port');
  writeFileSync(portFile, String(cdp.port), 'utf8');
  const testEnv = {
    ...process.env,
    USERDOMAIN: 'TESTPC',
    USERNAME: 'Tester',
    APPDATA: tempBase,
    LOCALAPPDATA: tempBase,
  };
  const mockExec = createWindowsExecMock({ failTaskRegister: false });
  const logs = [];
  const logger = {
    log: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
  };

  let installedPid = null;
  try {
    const installRes = await installTheme({
      rootDir: tempRoot,
      port: cdp.port,
      portFile,
      platform: 'win32',
      env: testEnv,
      home: tempBase,
      execFileImpl: mockExec.execFileImpl,
      logger,
      startupTimeoutMs: 6000,
    });

    installedPid = installRes.pid;
    assert.equal(installRes.installed, true);
    assert.ok(Number.isInteger(installedPid) && installedPid > 0);
    assert.equal(mockExec.state.taskRegistered, true);
    // 任务计划采用零轮询事件驱动：登录触发 + 系统关机/唤醒事件触发器 + 异常退出原生重启，不使用定时 RepetitionInterval
    assert.ok(mockExec.state.taskScript.includes('-AtLogOn'));
    assert.ok(mockExec.state.taskScript.includes('MSFT_TaskEventTrigger'));
    assert.ok(mockExec.state.taskScript.includes('EventID=1074'));
    assert.ok(mockExec.state.taskScript.includes('-RestartCount 999'));
    assert.ok(!mockExec.state.taskScript.includes('-RepetitionInterval'));
    assert.ok(mockExec.state.taskScript.includes('-MultipleInstances IgnoreNew'));
    assert.equal(installRes.autostart.method, 'windows-task-scheduler');
    assert.equal(existsSync(join(tempRoot, '.runtime', 'install-state.json')), true);

    // 验证 UTF-16LE BOM 编码的 launch-watch.vbs 能正确保留中文路径、--if-not-running 与端口参数
    const vbsPath = join(tempRoot, '.runtime', 'launch-watch.vbs');
    assert.equal(existsSync(vbsPath), true);
    const vbsBytes = readFileSync(vbsPath);
    assert.equal(vbsBytes[0], 0xff);
    assert.equal(vbsBytes[1], 0xfe);
    const vbsText = vbsBytes.subarray(2).toString('utf16le');
    assert.ok(vbsText.includes('主题工作区'));
    assert.ok(vbsText.includes('--daemon'));
    assert.ok(vbsText.includes('--if-not-running'));
    assert.ok(vbsText.includes(`""${cdp.port}""`) || vbsText.includes(String(cdp.port)));

    // 等待真实 daemon 进程对 Mock CDP 完成注册与首轮注入
    await waitForCondition(
      () =>
        cdp.calls.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument') &&
        cdp.calls.some((c) => c.method === 'Runtime.evaluate'),
      3000
    );
    assert.ok(
      cdp.calls.some((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'),
      'daemon 应通过 Mock CDP 注册新文档注入脚本'
    );
    assert.ok(
      cdp.calls.some((c) => c.method === 'Runtime.evaluate'),
      'daemon 应通过 Mock CDP 执行页面注入脚本'
    );

    const status = await getInstallStatus({
      rootDir: tempRoot,
      port: cdp.port,
      portFile,
      platform: 'win32',
      env: testEnv,
      home: tempBase,
      execFileImpl: mockExec.execFileImpl,
      logger,
      silent: true,
    });
    assert.equal(status.autostartInstalled, true);
    assert.equal(status.autostartMethod, 'windows-task-scheduler');
    assert.equal(status.autostartDetail, `${WINDOWS_TASK_NAME} (Ready)`);
    assert.equal(status.watcherRunning, true);
    assert.equal(status.watcherPid, installedPid);
    assert.equal(status.cdp.cdpReachable, true);
    assert.equal(status.cdp.port, cdp.port);
    assert.equal(status.cdp.pageCount, 1);

    const callsBeforeUninstall = cdp.calls.length;
    const uninstallRes = await uninstallTheme({
      rootDir: tempRoot,
      port: cdp.port,
      portFile,
      platform: 'win32',
      env: testEnv,
      home: tempBase,
      execFileImpl: mockExec.execFileImpl,
      logger,
    });
    assert.equal(uninstallRes.uninstalled, true);
    assert.equal(uninstallRes.removedAutostart, true);
    assert.equal(mockExec.state.taskRegistered, false);
    assert.equal(existsSync(vbsPath), false);
    assert.equal(existsSync(join(tempRoot, '.runtime', 'install-state.json')), false);
    assert.ok(
      cdp.calls.slice(callsBeforeUninstall).some((c) => c.method === 'Runtime.evaluate'),
      'uninstallTheme 应通过 Mock CDP 触发页面样式清理'
    );

    // 等待子进程退出并释放文件锁
    await waitForCondition(() => readLiveWatcherPid(join(tempRoot, '.watch.pid')) === null, 2000);
    assert.equal(readLiveWatcherPid(join(tempRoot, '.watch.pid')), null);

    const statusAfter = await getInstallStatus({
      rootDir: tempRoot,
      port: cdp.port,
      portFile,
      platform: 'win32',
      env: testEnv,
      home: tempBase,
      execFileImpl: mockExec.execFileImpl,
      logger,
      silent: true,
    });
    assert.equal(statusAfter.autostartInstalled, false);
    assert.equal(statusAfter.watcherRunning, false);
  } finally {
    if (installedPid) {
      try {
        process.kill(installedPid, 'SIGKILL');
      } catch {}
    }
    await cdp.close();
    rmSync(tempBase, { recursive: true, force: true });
  }
});

test('Windows 回退路径（注册表 HKCU Run）：任务计划失败时自动回退并可完整卸载', async () => {
  const tempRoot = createIsolatedRepoCopy('dxl-win-fallback-');
  const mockExec = createWindowsExecMock({ failTaskRegister: true });
  const logs = [];
  const logger = {
    log: (m) => logs.push(String(m)),
    warn: (m) => logs.push(String(m)),
    error: (m) => logs.push(String(m)),
  };

  let spawnedArgs = null;
  let alive = true;
  const fakePid = 424242;

  try {
    const installRes = await installTheme({
      rootDir: tempRoot,
      platform: 'win32',
      env: { ...process.env, USERDOMAIN: 'TESTPC', USERNAME: 'Tester' },
      home: tempRoot,
      execFileImpl: mockExec.execFileImpl,
      spawnImpl: (_cmd, args) => {
        spawnedArgs = args;
        return { pid: fakePid, unref() {} };
      },
      isAliveImpl: (pid) => pid === fakePid && alive,
      fetchImpl: async () => {
        throw new Error('no cdp in fallback test');
      },
      logger,
      settleDelayMs: 10,
      startupTimeoutMs: 500,
    });

    assert.equal(installRes.installed, true);
    assert.equal(installRes.autostart.method, 'windows-registry-run');
    assert.ok(mockExec.state.regValue?.includes('launch-watch.vbs'));
    assert.ok(Array.isArray(spawnedArgs) && spawnedArgs.includes('--daemon'));

    const status = await getInstallStatus({
      rootDir: tempRoot,
      platform: 'win32',
      execFileImpl: mockExec.execFileImpl,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      silent: true,
      logger,
    });
    assert.equal(status.autostartInstalled, true);
    assert.equal(status.autostartMethod, 'windows-registry-run');
    assert.equal(status.autostartDetail, WINDOWS_REG_VALUE);

    alive = false;
    const uninstallRes = await uninstallTheme({
      rootDir: tempRoot,
      platform: 'win32',
      execFileImpl: mockExec.execFileImpl,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger,
    });

    assert.equal(uninstallRes.uninstalled, true);
    assert.equal(uninstallRes.removedAutostart, true);
    assert.equal(mockExec.state.regValue, null);
    assert.equal(existsSync(join(tempRoot, '.runtime', 'launch-watch.vbs')), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('macOS (LaunchAgent plist) 与 Linux (XDG .desktop) 开机自启安装、状态检查与卸载', async () => {
  const macHome = mkdtempSync(join(tmpdir(), 'dxl-mac-home-'));
  const macRoot = createIsolatedRepoCopy('dxl-mac-root-');
  const linuxHome = mkdtempSync(join(tmpdir(), 'dxl-linux-home-'));
  const linuxRoot = createIsolatedRepoCopy('dxl-linux-root-');
  const quietLogger = { log() {}, warn() {}, error() {} };
  const launchdCalls = [];

  try {
    // 1. macOS
    const macExec = async (file, args = []) => {
      launchdCalls.push({ file, args: [...args] });
      if (file === 'launchctl' && (args[0] === 'unload' || args[0] === 'load')) {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected command ${file} ${args.join(' ')}`);
    };

    const macInstall = await installTheme({
      rootDir: macRoot,
      platform: 'darwin',
      home: macHome,
      execFileImpl: macExec,
      spawnImpl: () => ({ pid: 10001, unref() {} }),
      isAliveImpl: (p) => p === 10001,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
      settleDelayMs: 10,
      startupTimeoutMs: 200,
    });
    const plistPath = join(macHome, 'Library', 'LaunchAgents', `${MACOS_LAUNCHD_LABEL}.plist`);
    assert.equal(macInstall.autostart.method, 'macos-launchagent');
    assert.equal(existsSync(plistPath), true);
    assert.ok(launchdCalls.some((c) => c.file === 'launchctl' && c.args[0] === 'load'));

    const macStatus = await getInstallStatus({
      rootDir: macRoot,
      platform: 'darwin',
      home: macHome,
      execFileImpl: macExec,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
      silent: true,
    });
    assert.equal(macStatus.autostartInstalled, true);
    assert.equal(macStatus.autostartMethod, 'macos-launchagent');
    assert.equal(macStatus.autostartDetail, plistPath);

    await uninstallTheme({
      rootDir: macRoot,
      platform: 'darwin',
      home: macHome,
      execFileImpl: macExec,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
    });
    assert.equal(existsSync(plistPath), false);
    assert.ok(launchdCalls.some((c) => c.file === 'launchctl' && c.args[0] === 'unload'));

    // 2. Linux
    const xdgConfig = join(linuxHome, 'xdg-config');
    const linuxInstall = await installTheme({
      rootDir: linuxRoot,
      platform: 'linux',
      home: linuxHome,
      env: { XDG_CONFIG_HOME: xdgConfig },
      spawnImpl: () => ({ pid: 10002, unref() {} }),
      isAliveImpl: (p) => p === 10002,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
      settleDelayMs: 10,
      startupTimeoutMs: 200,
    });
    const desktopPath = join(xdgConfig, 'autostart', LINUX_DESKTOP_FILENAME);
    assert.equal(linuxInstall.autostart.method, 'linux-xdg-autostart');
    assert.equal(existsSync(desktopPath), true);

    const linuxStatus = await getInstallStatus({
      rootDir: linuxRoot,
      platform: 'linux',
      home: linuxHome,
      env: { XDG_CONFIG_HOME: xdgConfig },
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
      silent: true,
    });
    assert.equal(linuxStatus.autostartInstalled, true);
    assert.equal(linuxStatus.autostartMethod, 'linux-xdg-autostart');
    assert.equal(linuxStatus.autostartDetail, desktopPath);

    await uninstallTheme({
      rootDir: linuxRoot,
      platform: 'linux',
      home: linuxHome,
      env: { XDG_CONFIG_HOME: xdgConfig },
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
    });
    assert.equal(existsSync(desktopPath), false);
  } finally {
    rmSync(macHome, { recursive: true, force: true });
    rmSync(macRoot, { recursive: true, force: true });
    rmSync(linuxHome, { recursive: true, force: true });
    rmSync(linuxRoot, { recursive: true, force: true });
  }
});

test('Windows 任务计划程序可用时优先通过 Start-ScheduledTask 独立拉起守护进程脱离终端进程树', async () => {
  const tempRoot = createIsolatedRepoCopy('dxl-win-taskrun-');
  const expectedPid = 787878;
  const mockExec = createWindowsExecMock({
    onStartTask: () => {
      writeFileSync(join(tempRoot, '.watch.pid'), `${expectedPid}\n`, 'utf8');
    },
  });
  const quietLogger = { log: () => {}, warn: () => {}, error: () => {} };

  try {
    const installRes = await installTheme({
      rootDir: tempRoot,
      platform: 'win32',
      env: { ...process.env, USERDOMAIN: 'TESTPC', USERNAME: 'Tester' },
      home: tempRoot,
      execFileImpl: mockExec.execFileImpl,
      isAliveImpl: (pid) => pid === expectedPid,
      fetchImpl: async () => {
        throw new Error('no cdp');
      },
      logger: quietLogger,
      settleDelayMs: 10,
      startupTimeoutMs: 500,
    });

    assert.equal(installRes.installed, true);
    assert.equal(mockExec.state.taskStarted, true);
    assert.equal(installRes.pid, expectedPid);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('回归测试：Linux .desktop Exec= 严格转义特殊字符，watchLoop --if-not-running 并发拉起仅一个胜出', async () => {
  // 1. Linux .desktop Exec= 转义 \、"、$、` 与 XDG % -> %%
  const desktop = buildLinuxDesktopEntry({
    nodePath: '/usr/bin/node',
    watchScriptPath: '/home/u/dir$1/dir%20a/dir\\b/`tick`/bin/watch.js',
    rootDir: '/home/u/dir',
    daemonArgs: ['--daemon', '--i18n-override', '/home/u/a "b"/100%.json'],
  });
  const execLine = desktop.split('\n').find((l) => l.startsWith('Exec='));
  assert.ok(execLine);
  assert.ok(
    execLine.includes('"/home/u/dir\\\\$1/dir%%20a/dir\\\\\\\\b/\\\\`tick\\\\`/bin/watch.js"'),
    `Exec= 转义结果不符合预期：${execLine}`,
  );
  assert.ok(
    execLine.includes('"/home/u/a \\\\"b\\\\"/100%%.json"'),
    `Exec= 参数引号与百分号转义不符合预期：${execLine}`,
  );

  // 2. 并发两个真实 Node 子进程执行 watchLoop({ ifNotRunning: true })，验证原子锁仅允许一个守护胜出
  const dir = mkdtempSync(join(tmpdir(), 'dxl-watch-lock-'));
  const pidFile = join(dir, '.watch.pid');
  const logFile = join(dir, 'watch.log');
  const portFile = join(dir, 'missing-port');
  const runnerUrl = new URL('../src/runner.js', import.meta.url).href;
  const childScript = `
    import { watchLoop } from ${JSON.stringify(runnerUrl)};
    const silent = { log() {}, warn() {}, error() {} };
    await watchLoop({
      rootDir: ${JSON.stringify(REPO_ROOT)},
      payloadCacheFile: ${JSON.stringify(join(dir, 'payload-cache.json'))},
      pidFile: ${JSON.stringify(pidFile)},
      logFile: ${JSON.stringify(logFile)},
      portFile: ${JSON.stringify(portFile)},
      daemon: true,
      ifNotRunning: true,
      logger: silent,
    });
  `;
  const children = [];
  try {
    const entry = join(dir, 'bin', 'watch.js');
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(entry, childScript);
    for (let i = 0; i < 2; i++) {
      children.push(
        spawn(process.execPath, [entry, '--daemon'], {
          stdio: 'ignore',
          windowsHide: true,
        }),
      );
    }

    const waitOneExit = Promise.race(
      children.map(
        (child, idx) =>
          new Promise((resolve) => child.once('exit', (code) => resolve({ idx, code }))),
      ),
    );
    const firstExit = await waitOneExit;
    assert.equal(firstExit.code, 0, '败出进程应跳过启动并正常退出');

    const winnerIdx = firstExit.idx === 0 ? 1 : 0;
    const winner = children[winnerIdx];
    await waitForCondition(() => readLiveWatcherPid(pidFile) === winner.pid, 2000);
    assert.equal(winner.exitCode, null, '胜出守护进程应继续驻留运行');
    assert.equal(readLiveWatcherPid(pidFile), winner.pid, 'PID 文件应记录唯一胜出进程');
    assert.equal(existsSync(`${pidFile}.lock`), false, '锁文件在完成启动后应被清理');

    const winnerExitP = new Promise((resolve) => winner.once('exit', resolve));
    const removeRes = await removeOnce({
      rootDir: REPO_ROOT,
      portFile,
      pidFile,
      skipAutostartHint: true,
      logger: { log() {}, warn() {}, error() {} },
    });
    assert.equal(removeRes.stoppedWatcher, true);
    await winnerExitP;
    assert.equal(existsSync(pidFile), false, '胜出进程停止后应清理 .watch.pid');
  } finally {
    for (const child of children) {
      if (child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计回归：uninstallTheme 未传 --port 时自动读取 install-state.json 中保存的自定义端口并清理页面', async () => {
  const tempRoot = createIsolatedRepoCopy('dxl-uninstall-port-fallback-');
  const mockExec = createWindowsExecMock();
  const cdp = await startMockCdpServer();
  const logger = { log() {}, warn() {}, error() {} };
  const testEnv = { ...process.env, USERDOMAIN: 'TESTPC', USERNAME: 'Tester' };
  const fakePid = 434343;

  try {
    await installTheme({
      rootDir: tempRoot,
      port: cdp.port,
      portFile: join(tempRoot, 'missing-DevToolsActivePort'),
      platform: 'win32',
      env: testEnv,
      home: tempRoot,
      execFileImpl: mockExec.execFileImpl,
      spawnImpl: () => ({ pid: fakePid, unref() {} }),
      isAliveImpl: (pid) => pid === fakePid,
      logger,
      settleDelayMs: 10,
      startupTimeoutMs: 500,
    });

    const callsBefore = cdp.calls.length;
    const uninstallRes = await uninstallTheme({
      rootDir: tempRoot,
      // 故意不传 port，且 portFile 指向不存在的文件，验证自动回退到 install-state.json 的端口
      portFile: join(tempRoot, 'missing-DevToolsActivePort'),
      platform: 'win32',
      env: testEnv,
      home: tempRoot,
      execFileImpl: mockExec.execFileImpl,
      logger,
    });
    assert.equal(uninstallRes.uninstalled, true);
    assert.equal(uninstallRes.running, true, '无参 uninstallTheme 应回退读取已保存端口连接 CDP');
    assert.equal(uninstallRes.port, cdp.port);
    assert.ok(
      cdp.calls.slice(callsBefore).some((c) => c.method === 'Runtime.evaluate'),
      '应通过回退端口执行页面清理脚本',
    );
  } finally {
    await cdp.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
