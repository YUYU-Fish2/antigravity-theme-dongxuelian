import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { startMockCdpServer } from './helpers/mock-cdp.mjs';
import { buildThemeCss, loadThemeAssets } from '../src/assets.js';
import { buildInjectScript } from '../src/cdp.js';
import {
  DEBUG_ADDRESS_FLAG,
  DEBUG_PORT_FLAG,
  ensureAgySwitchLaunchConfig,
  ensureDesktopLaunchConfig,
  getAgySwitchConfigPath,
  hasDebugFlags,
  inspectAgySwitchLaunch,
  inspectDesktopLaunch,
  isAntigravityDesktopShortcut,
  mergeDebugArgsArray,
  mergeDebugArguments,
  mergeDesktopEntry,
  parseLnkBuffer,
  removeAgySwitchLaunchConfig,
  removeDesktopLaunchConfig,
  serializeAsciiJson,
  stripDebugArgsArray,
  stripDebugArguments,
} from '../src/launch.js';
import {
  PLUGIN_ID,
  buildPluginPanelHtml,
  buildSidecarEntrySource,
  buildSidecarManifest,
  getPluginPaths,
  getPluginStatus,
  installPlugin,
  uninstallPlugin,
} from '../src/plugin.js';
import { getPayloadCacheScriptPath, isProcessAlive } from '../src/runner.js';
import { createMockAntigravityPage } from './helpers/mock-dom.mjs';

const ROOT = new URL('../', import.meta.url);

test('Sidecar 在加载项目模块前启用数据目录的 V8 编译缓存', () => {
  const source = buildSidecarEntrySource();
  assert.doesNotMatch(source, /from ['"]\.\./);
  const enable = source.indexOf('nodeModule.enableCompileCache?.(COMPILE_CACHE_DIR)');
  assert.ok(enable >= 0);
  assert.ok(source.includes(`'${PLUGIN_ID}-compile-cache'`));
  for (const module of ['watch', 'cdp-client']) {
    assert.ok(source.indexOf(`import('../../src/${module}.js')`) > enable, module);
  }
});

function isolatedHomeEnv(home) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    ABV_DATA_DIR: '',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
  };
}

async function waitForExit(child) {
  if (child.exitCode === null && child.signalCode === null) {
    await once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  }
}

async function assertSingleRead(file, operation) {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = function (path, ...args) {
    if (path === file) reads++;
    return original.call(this, path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const result = await operation();
    assert.equal(reads, 1, file);
    return result;
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
}

test('uninstallPlugin 清理插件专属骨架缓存与 V8 编译缓存且不误删无关目录', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-plugin-cache-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = getPluginPaths({ home, env: {} });
  const fastCache = join(paths.dataDir, 'payload-cache.fast.js');
  const foreignCache = join(paths.dataDir, 'compile-cache');
  mkdirSync(paths.compileCacheDir, { recursive: true });
  mkdirSync(foreignCache, { recursive: true });
  writeFileSync(join(paths.compileCacheDir, 'bytecode'), 'cached');
  writeFileSync(join(foreignCache, 'other-app'), 'keep');
  writeFileSync(fastCache, '');
  await uninstallPlugin({
    home, env: {}, platform: 'darwin', portFile: join(home, 'missing-port'),
    logger: { log() {}, warn() {} },
  });
  assert.equal(existsSync(fastCache), false);
  assert.equal(existsSync(paths.compileCacheDir), false);
  assert.equal(existsSync(join(foreignCache, 'other-app')), true, '不得删除同名非本插件归属的 compile-cache 目录');
});

for (const operation of [installPlugin, uninstallPlugin]) {
  test(operation.name + ' 遇到无效宿主配置时保留原文件和插件目录', async (t) => {
    const home = mkdtempSync(join(tmpdir(), 'dxl-config-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const paths = getPluginPaths({ home, env: {} });
    mkdirSync(paths.pluginsRoot, { recursive: true });
    if (operation === uninstallPlugin) mkdirSync(paths.pluginDir);
    for (const original of ['{"unfinished":', '[]', '{"plugins":["existing"]}']) {
      writeFileSync(paths.configFile, original);
      await assert.rejects(operation({
        home, env: {}, rootDir: ROOT, platform: 'darwin',
        portFile: join(home, 'missing-port'), logger: { log() {}, warn() {} },
      }), /config\.json/);
      assert.equal(readFileSync(paths.configFile, 'utf8'), original);
      assert.equal(existsSync(paths.pluginDir), operation === uninstallPlugin);
      assert.equal(existsSync(paths.dataDir), false);
    }
  });
}

test('安装先校验宿主配置和目标链接，编译失败时保留部署目录原状', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-install-preflight-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = getPluginPaths({ home, env: {} });
  const install = () => installPlugin({ home, env: {}, rootDir: join(home, 'missing-runtime') });
  mkdirSync(paths.pluginsRoot, { recursive: true });
  writeFileSync(paths.configFile, '[]');
  await assert.rejects(install, /config\.json/);
  writeFileSync(paths.configFile, '{}');
  const target = join(home, 'other-plugin');
  mkdirSync(target);
  fs.symlinkSync(target, paths.pluginDir, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(install, /符号链接/);
  assert.deepEqual(fs.readdirSync(target), []);
  fs.unlinkSync(paths.pluginDir);
  await assert.rejects(install, /missing-runtime/);
  assert.equal(existsSync(paths.pluginDir), false);
  assert.equal(existsSync(paths.dataDir), false);
  assert.equal(readFileSync(paths.configFile, 'utf8'), '{}');
});

test('正式 Sidecar 使用部署副本，显式热读才随开发目录变化，仓库移走后可回退', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-deploy-'));
  const rootDir = join(home, 'repo');
  const env = isolatedHomeEnv(home);
  const paths = getPluginPaths({ home, env });
  const server = await startMockCdpServer();
  t.after(async () => {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  });
  for (const name of ['package.json', 'src', 'assets']) {
    fs.cpSync(new URL(name, ROOT), join(rootDir, name), { recursive: true });
  }
  const css = join(rootDir, 'src', 'theme.css');
  fs.appendFileSync(css, '\n.dxl-deployed { color: red; }');
  const i18nOverride = join(rootDir, 'extra.json');
  writeFileSync(i18nOverride, JSON.stringify({ 'New Conversation': '独立词典副本' }));
  await installPlugin({ rootDir, home, env, i18n: true, i18nOverride, patchLaunch: false, port: server.port, logger: { log() {} } });
  const settings = JSON.parse(readFileSync(paths.settingsFile, 'utf8'));
  assert.equal(readFileSync(settings.i18nOverride, 'utf8'), readFileSync(i18nOverride, 'utf8'));
  const cache = JSON.parse(readFileSync(paths.payloadCacheFile, 'utf8'));
  assert.equal(JSON.parse(cache.fingerprint).resolvedRoot, paths.pluginDir);
  writeFileSync(i18nOverride, '{}');
  const page = server.addPage({ id: 'deploy' });
  const run = async (live = '') => {
    page.evaluations.length = 0;
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      // Windows 下 Worker 的 homedir() 沿用主进程目录。仅在该线程中指向临时配置。
      require('node:os').homedir = () => process.env.HOME;
      require('node:module').syncBuiltinESMExports();
      import(workerData).then(() => parentPort.once('message', () => process.emit('SIGTERM')));
    `, {
      eval: true, workerData: pathToFileURL(paths.sidecarEntryFile).href,
      env: { ...env, DXL_DEV_LIVE_REPO: live, ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '' },
    });
    try {
      const deadline = Date.now() + 5000;
      while (!page.evaluations.some((s) => s.includes('dxl-deployed')) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(page.evaluations.some((s) => s.includes('dxl-deployed')));
      assert.ok(page.evaluations.some((s) => s.includes('独立词典副本')));
      return page.evaluations.some((s) => s.includes('dxl-development'));
    } finally {
      const exit = once(worker, 'exit', { signal: AbortSignal.timeout(5000) });
      worker.postMessage('stop');
      await exit.finally(() => worker.terminate());
    }
  };
  fs.appendFileSync(css, '\n.dxl-development { color: blue; }');
  assert.equal(await run(), false);
  assert.equal(await run('1'), true);
  fs.renameSync(rootDir, join(home, 'moved'));
  assert.equal(await run(), false);
  assert.equal(await run('1'), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(paths.dataDir).mode & 0o777, 0o700);
    for (const file of [paths.configFile, paths.settingsFile, paths.statusFile, paths.payloadCacheFile]) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
    }
  }
});

test('部署前拒绝非普通源文件、目标子目录链接和目标文件链接', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-link-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const paths = getPluginPaths({ home, env: {} });
  const rootDir = join(home, 'repo');
  const install = (rootDir) => installPlugin({ rootDir, home, env: {}, patchLaunch: false, logger: { log() {} } });
  mkdirSync(join(rootDir, 'src', 'assets.js'), { recursive: true });
  await assert.rejects(install(rootDir), /普通文件/);
  const outside = join(home, 'outside');
  const assets = join(paths.pluginDir, 'assets');
  mkdirSync(outside);
  mkdirSync(assets, { recursive: true });
  const link = join(assets, 'characters');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(install(ROOT), /符号链接/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(existsSync(paths.dataDir), false);
  fs.unlinkSync(link);
  const kind = process.platform === 'win32' ? 'junction' : 'dir';
  fs.rmdirSync(join(rootDir, 'src', 'assets.js'));
  fs.symlinkSync(outside, join(rootDir, 'src', 'assets.js'), kind);
  await assert.rejects(install(rootDir), /符号链接/);
  fs.symlinkSync(outside, paths.manifestFile, kind);
  await assert.rejects(install(ROOT), /符号链接/);
  fs.unlinkSync(paths.manifestFile);
  if (process.platform !== 'win32') {
    const file = join(outside, 'keep');
    writeFileSync(file, 'keep');
    fs.symlinkSync(file, paths.manifestFile);
    await assert.rejects(install(ROOT), /符号链接/);
    assert.equal(readFileSync(file, 'utf8'), 'keep');
  }
});

/** 构造最小可用的 MS-SHLLINK (.lnk) 二进制测试样本（含 Unicode LinkInfo 与 args） */
function createSyntheticLnk({ target, args = '', icon = '' }) {
  const header = Buffer.alloc(76);
  header.writeUInt32LE(0x4c, 0);
  // HasLinkInfo(0x02) + HasArguments(0x20) + IsUnicode(0x80) + optional HasIconLocation(0x40)
  const flags = 0x02 | 0x20 | 0x80 | (icon ? 0x40 : 0);
  header.writeUInt32LE(flags, 0x14);

  const targetAnsi = Buffer.from(`${target}\0`, 'latin1');
  const targetUni = Buffer.from(`${target}\0`, 'utf16le');
  const infoHdrLen = 0x24;
  const infoBuf = Buffer.alloc(infoHdrLen + targetAnsi.length + targetUni.length);
  infoBuf.writeUInt32LE(infoBuf.length, 0);
  infoBuf.writeUInt32LE(infoHdrLen, 4);
  infoBuf.writeUInt32LE(0x01, 8);
  infoBuf.writeUInt32LE(infoHdrLen, 16);
  infoBuf.writeUInt32LE(infoHdrLen + targetAnsi.length, 28);
  targetAnsi.copy(infoBuf, infoHdrLen);
  targetUni.copy(infoBuf, infoHdrLen + targetAnsi.length);

  const encodeStr = (val) => {
    const strBuf = Buffer.from(val, 'utf16le');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16LE(val.length, 0);
    return Buffer.concat([lenBuf, strBuf]);
  };

  const parts = [header, infoBuf, encodeStr(args)];
  if (icon) parts.push(encodeStr(icon));
  return Buffer.concat(parts);
}

test('launch 快捷方式解析、参数合并/剥离与 Windows/Linux 自愈可逆闭环', async () => {
  assert.deepEqual(hasDebugFlags('--foo "--remote-debugging-port=0"'), {
    hasPort: true,
    hasAddress: false,
    configured: false,
    fixedPort: false,
    conflict: false,
  });
  const merged = mergeDebugArguments('--profile-directory=Default -- workspace');
  assert.equal(merged.args, '--profile-directory=Default --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 -- workspace');
  assert.equal(
    stripDebugArguments(merged.args, [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG]),
    '--profile-directory=Default -- workspace',
  );

  // 合成 .lnk 解析与 IDE 快捷方式过滤
  const desktopLnkBytes = createSyntheticLnk({
    target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
    args: '--existing',
  });
  const ideLnkBytes = createSyntheticLnk({
    target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
    args: '--ide --foo',
  });
  const parsed = parseLnkBuffer(desktopLnkBytes);
  assert.equal(isAntigravityDesktopShortcut('C:\\Desktop\\Antigravity.lnk', parsed), true);
  assert.equal(isAntigravityDesktopShortcut('C:\\Desktop\\Antigravity IDE.lnk', parseLnkBuffer(ideLnkBytes)), false);

  const dir = mkdtempSync(join(tmpdir(), 'dxl-launch-'));
  try {
    const desktopDir = join(dir, 'Desktop');
    mkdirSync(desktopDir, { recursive: true });
    const lnkPath = join(desktopDir, 'Antigravity.lnk');
    writeFileSync(lnkPath, desktopLnkBytes);
    const stateFile = join(dir, 'launch-state.json');

    const updates = [];
    const execPowerShell = async (items) => {
      for (const item of items) {
        updates.push(item);
        writeFileSync(
          item.path,
          createSyntheticLnk({
            target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
            args: item.args,
          }),
        );
      }
    };

    const res = await assertSingleRead(lnkPath, () => ensureDesktopLaunchConfig({
      platform: 'win32',
      home: dir,
      env: isolatedHomeEnv(dir),
      stateFile,
      execPowerShell,
    }));
    assert.equal(res.configured, true);
    assert.equal(res.repaired, true);
    assert.equal(updates.length, 1);
    assert.ok(updates[0].args.includes(DEBUG_PORT_FLAG));
    assert.ok(updates[0].args.includes(DEBUG_ADDRESS_FLAG));
    assert.equal(inspectDesktopLaunch({ platform: 'win32', home: dir }).configured, true);

    const rev = await removeDesktopLaunchConfig({
      platform: 'win32',
      home: dir,
      stateFile,
      execPowerShell,
    });
    assert.equal(rev.revertedCount, 1);
    assert.equal(parseLnkBuffer(readFileSync(lnkPath)).args, '--existing');

    // Linux .desktop 插入与撤回
    const linuxHome = join(dir, 'linux-home');
    const sysDir = join(dir, 'sys-apps');
    mkdirSync(sysDir, { recursive: true });
    writeFileSync(
      join(sysDir, 'antigravity.desktop'),
      '[Desktop Entry]\nName=Antigravity\nExec=/opt/Antigravity/antigravity %U\n',
      'utf8',
    );
    const linuxState = join(dir, 'linux-state.json');
    const linuxEnsure = await ensureDesktopLaunchConfig({
      platform: 'linux',
      home: linuxHome,
      env: {},
      stateFile: linuxState,
      systemDirs: [sysDir],
    });
    assert.equal(linuxEnsure.configured, true);
    assert.equal(linuxEnsure.repaired, true);
    const desktopOut = readFileSync(join(linuxHome, '.local', 'share', 'applications', 'antigravity.desktop'), 'utf8');
    assert.ok(desktopOut.includes('--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 %U'));
    assert.ok(mergeDesktopEntry('[Desktop Entry]\nExec=antigravity\n').includes('X-Dongxuelian-Theme-Managed=true'));
    const linuxRev = await removeDesktopLaunchConfig({
      platform: 'linux',
      home: linuxHome,
      env: {},
      stateFile: linuxState,
    });
    assert.equal(linuxRev.revertedCount, 1);
    assert.equal(existsSync(join(linuxHome, '.local', 'share', 'applications', 'antigravity.desktop')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('冲突调试参数不改写 Windows、Linux 或 agy-switch，也不误报就绪', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-conflict-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const options = { home, env: {}, stateFile: join(home, 'state.json'), platform: 'win32' };
  const shortcut = join(home, 'Desktop', 'Antigravity.lnk');
  const config = getAgySwitchConfigPath(options);
  mkdirSync(join(home, 'Desktop'));
  mkdirSync(join(home, '.antigravity_tools'));
  for (const args of [
    [DEBUG_PORT_FLAG, '--remote-debugging-address=0.0.0.0'],
    [DEBUG_PORT_FLAG, '--remote-debugging-port=9222'],
    [DEBUG_ADDRESS_FLAG, '--remote-debugging-address='],
    ['--remote-debugging-address', '0.0.0.0'],
    ['--remote-debugging-port=65536'],
    ['--remote-debugging-port='],
  ]) {
    const text = args.join(' ');
    const desktop = '[Desktop Entry]\nExec=antigravity ' + text + ' %U\n';
    assert.equal(mergeDesktopEntry(desktop), desktop);
    assert.equal(mergeDebugArguments(text).conflict, true);
    const original = JSON.stringify({ antigravity_args: args });
    writeFileSync(config, original);
    writeFileSync(shortcut, createSyntheticLnk({ target: 'Antigravity.exe', args: text }));
    let writes = 0;
    const result = await ensureDesktopLaunchConfig({ ...options, execPowerShell: async () => { writes++; } });
    assert.equal(writes, 0);
    assert.equal(result.repaired, false);
    for (const status of [result, inspectDesktopLaunch(options)]) {
      assert.equal(status.conflict, true);
      assert.equal(status.configured, false);
      assert.equal(status.agySwitch.conflict, true);
      assert.equal(status.agySwitch.configured, false);
    }
    assert.equal(readFileSync(config, 'utf8'), original);
    assert.equal(existsSync(options.stateFile), false);
  }
});

test('撤销记录原子替换失败时保留原文件，禁止先写快捷方式或 agy-switch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-undo-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stateFile = join(home, 'launch-state.json');
  const config = getAgySwitchConfigPath({ home, env: {} });
  mkdirSync(join(home, '.antigravity_tools'));
  mkdirSync(join(home, 'Desktop'));
  writeFileSync(config, '{}');
  writeFileSync(stateFile, '{"keep":true}');
  writeFileSync(join(home, 'Desktop', 'Antigravity.lnk'), createSyntheticLnk({ target: 'Antigravity.exe' }));
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === stateFile) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return rename(from, to);
  };
  syncBuiltinESMExports();
  let writes = 0;
  try {
    const options = { home, env: {}, stateFile, platform: 'win32', execPowerShell: async () => { writes++; } };
    await assert.rejects(ensureDesktopLaunchConfig({ ...options, patchAgySwitch: false }), /busy/);
    await assert.rejects(ensureAgySwitchLaunchConfig(options), /busy/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.equal(writes, 0);
  assert.equal(readFileSync(stateFile, 'utf8'), '{"keep":true}');
  assert.equal(readFileSync(config, 'utf8'), '{}');
  assert.equal(fs.readdirSync(home).some((name) => name.endsWith('.tmp')), false);
});

test('installPlugin -> getPluginStatus -> uninstallPlugin 完整隔离闭环并验证 Sidecar Web UI 与退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-plugin-test-'));
  const home = join(dir, 'home');
  const configFile = join(home, '.gemini', 'config', 'config.json');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, 'Desktop'), { recursive: true });
  writeFileSync(
    configFile,
    JSON.stringify({
      plugins: {
        'antigravity-pulse': { enabled: true },
      },
      userSettings: { themeMode: 'THEME_MODE_INHERIT' },
    }),
    'utf8',
  );
  writeFileSync(
    join(home, 'Desktop', 'Antigravity.lnk'),
    createSyntheticLnk({
      target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1',
    }),
  );

  const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
  const isolatedEnv = isolatedHomeEnv(home);
  let sidecarChild = null;

  try {
    const avatarPath = fileURLToPath(new URL('assets/characters/web/avatar.webp', ROOT));
    const installRes = await assertSingleRead(avatarPath, () => installPlugin({
      rootDir: ROOT,
      home,
      platform: 'win32',
      env: isolatedEnv,
      logger: silentLogger,
    }));
    assert.equal(installRes.installed, true);

    const paths = getPluginPaths({ home, env: isolatedEnv });
    assert.equal(existsSync(paths.manifestFile), true);
    assert.equal(existsSync(paths.sidecarManifestFile), true);
    assert.equal(existsSync(paths.sidecarEntryFile), true);
    assert.equal(existsSync(paths.panelHtmlFile), true);
    assert.equal(existsSync(paths.payloadCacheFile), true, '安装应预热生成 payload-cache.json');
    assert.equal(existsSync(getPayloadCacheScriptPath(paths.payloadCacheFile)), true, '安装应预热生成 payload-cache.js');
    const manifestArgs = buildSidecarManifest().args;
    assert.ok(manifestArgs.includes('--max-semi-space-size=1'));
    assert.ok(manifestArgs.includes('--max-old-space-size=24'));
    assert.ok(manifestArgs.includes('--dxl-sidecar'));
    assert.equal(manifestArgs.includes('--optimize-for-size'), false);

    const cfg = JSON.parse(readFileSync(configFile, 'utf8'));
    assert.equal(cfg.plugins[PLUGIN_ID].enabled, true);
    assert.equal(cfg.plugins['antigravity-pulse'].enabled, true, '安装不应破坏其他已有插件开关');
    assert.equal(cfg.userSettings.themeMode, 'THEME_MODE_INHERIT');

    const status = getPluginStatus({ home, platform: 'win32', env: isolatedEnv });
    assert.equal(status.installed, true);
    assert.equal(status.enabled, true);
    assert.equal(status.launch.configured, true);

    // 验证 sidecars/theme/main.mjs 在真实 Node 子进程与回退 HTTP UI 服务模式下正常启动（port=0 动态分配）和响应
    sidecarChild = spawn(process.execPath, [paths.sidecarEntryFile], {
      cwd: paths.sidecarDir,
      env: {
        ...isolatedEnv,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: 'test-token-123',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    });

    const deadline = Date.now() + 4000;
    let webPort = null;
    let stateJson = null;
    while (Date.now() < deadline) {
      if (sidecarChild.exitCode !== null) {
        assert.fail(`Sidecar 子进程提前退出（exitCode=${sidecarChild.exitCode}）`);
      }
      if (!webPort && existsSync(paths.statusFile)) {
        try {
          const st = JSON.parse(readFileSync(paths.statusFile, 'utf8'));
          if (Number.isInteger(st.webPort) && st.webPort > 0) {
            webPort = st.webPort;
          }
        } catch {}
      }
      if (webPort) {
        try {
          const res = await fetch(`http://127.0.0.1:${webPort}/api/state`, {
            headers: { Authorization: 'Bearer test-token-123' },
          });
          if (res.ok) {
            stateJson = await res.json();
            break;
          }
        } catch {
          // 继续轮询
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(webPort, 'Sidecar 应在 integration-state.json 中写入动态分配的 webPort');
    assert.ok(stateJson, 'Sidecar 回退控制面板服务应成功响应 /api/state');
    assert.deepEqual(stateJson.settings, { avatar: true, shift: true, i18n: false, snow: true });
    assert.doesNotMatch(JSON.stringify(stateJson), /repoRoot|i18nOverride|DevToolsActivePort|stack|webPort/);
    const base = `http://127.0.0.1:${webPort}`;
    const headers = { 'Content-Type': 'application/json', 'X-DXL-Token': 'test-token-123' };
    for (const path of ['/api/state', '/api/state?token=test-token-123']) {
      const denied = await fetch(base + path);
      assert.equal(denied.status, 401);
      assert.equal(denied.headers.get('cache-control'), 'no-store');
      assert.equal(denied.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(denied.headers.get('x-content-type-options'), 'nosniff');
    }
    assert.equal((await fetch(base + '/api/state', { headers })).status, 200);
    assert.equal((await fetch(base + '/api/state', { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(base + '/api/reinject?token=test-token-123', { method: 'POST' })).status, 401);
    assert.match((await fetch(base)).headers.get('content-security-policy'), /default-src 'none'/);
    // fetch 可能自行重写 Host，使用原生 HTTP 发送指定值。
    const hostStatus = (host) => new Promise((resolve, reject) => {
      request(base + '/api/state', { setHost: false, headers: host ? { ...headers, Host: host } : headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject).end();
    });
    assert.equal(await hostStatus('evil.example'), 403);
    assert.equal(await hostStatus(), 403);
    assert.equal(await hostStatus('localhost:0'), 403);
    assert.equal(await hostStatus(`localhost:${webPort}`), 200);
    for (const origin of ['https://evil.example', `http://localhost:${webPort}`, 'null']) {
      const res = await fetch(base + '/api/settings', {
        method: 'POST', headers: { ...headers, Origin: origin }, body: '{"avatar":false}',
      });
      assert.equal(res.status, 403);
    }
    assert.equal(existsSync(paths.sidecarPidFile), true, 'Sidecar 应写入独立的 .sidecar.pid');

    const unauthPost = await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ avatar: false }),
    });
    assert.equal(unauthPost.status, 401, '未带 sidecar token 的 POST 应拒绝');

    const authPost = await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: 'POST',
      headers: { ...headers, Origin: base },
      body: JSON.stringify({ avatar: false }),
    });
    assert.equal(authPost.status, 200);
    const updatedState = await authPost.json();
    assert.equal(updatedState.settings.avatar, false);

    // 验证畸形 JSON 返回 400、超限 body 返回 413
    const badJsonPost = await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: 'POST',
      headers,
      body: '{invalid-json',
    });
    assert.equal(badJsonPost.status, 400);

    const bigPost = await fetch(`http://127.0.0.1:${webPort}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pad: 'a'.repeat(17000) }),
    });
    assert.equal(bigPost.status, 413);

    sidecarChild.kill('SIGTERM');
    await new Promise((resolveExit) => sidecarChild.once('exit', resolveExit));
    sidecarChild = null;

    const uninstallRes = await uninstallPlugin({
      home,
      platform: 'win32',
      env: isolatedEnv,
      portFile: join(dir, 'missing-port'),
      logger: silentLogger,
    });
    assert.equal(uninstallRes.uninstalled, true);
    assert.equal(uninstallRes.removedPluginDir, true);
    assert.equal(existsSync(paths.pluginDir), false);
    assert.equal(existsSync(paths.sidecarPidFile), false);
    assert.equal(existsSync(paths.payloadCacheFile), false);
    assert.equal(existsSync(getPayloadCacheScriptPath(paths.payloadCacheFile)), false);
    const cfgAfter = JSON.parse(readFileSync(configFile, 'utf8'));
    assert.equal(cfgAfter.plugins[PLUGIN_ID], undefined);
    assert.equal(cfgAfter.plugins['antigravity-pulse'].enabled, true);
  } finally {
    if (sidecarChild && sidecarChild.exitCode === null) {
      sidecarChild.kill('SIGKILL');
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('i18n 排除列表兼容 Antigrative Dashboard v0.9.5 的 #ag-pulse-status-bar 与 [data-ag-pulse-bar]', () => {
  const assets = loadThemeAssets(ROOT);
  const css = buildThemeCss({ rootDir: ROOT });
  const page = createMockAntigravityPage({ light: true });
  const bar = page.document.createElement('div');
  bar.id = 'ag-pulse-status-bar';
  bar.setAttribute('data-ag-pulse-bar', 'true');
  const label = page.document.createElement('span');
  const textNode = page.document.createTextNode('Settings');
  label.appendChild(textNode);
  bar.appendChild(label);
  page.document.body.appendChild(bar);

  const script = buildInjectScript(css, {
    avatarDataUri: assets.avatar.dataUri,
    avatar: false,
    shift: true,
    i18n: true,
    i18nDict: { Settings: '设置' },
    version: '0.1.0',
  });
  const res = page.evaluate(script);
  assert.equal(res.injected, true);
  assert.equal(textNode.nodeValue, 'Settings', '不应修改插件状态条内文案');
});

test('回归测试：uninstallPlugin 先停进程再删目录、过期状态修正、带引号参数往返、撤回失败保留状态与 panel 内边距隔离', async () => {
  // 1. mergeDebugArguments / stripDebugArguments 保持带引号空格参数完整
  const rawArgs = '--user-data-dir="C:\\My Data\\dir" -- --flag';
  const merged = mergeDebugArguments(rawArgs);
  assert.equal(merged.added.length, 2);
  assert.equal(stripDebugArguments(merged.args, merged.added), rawArgs);

  // 2. buildPluginPanelHtml 使用 .panel 承载 padding 而非 body，防止被 preload.js 覆盖，并包含手账胶囊开关与状态圆点
  const panelHtml = buildPluginPanelHtml();
  assert.ok(panelHtml.includes('.panel { padding: 14px; }'));
  assert.ok(panelHtml.includes('<main class="panel">'));
  assert.ok(/body\s*\{[^}]*padding:\s*0;/s.test(panelHtml));
  assert.ok(
    panelHtml.includes('appearance: none;') &&
      panelHtml.includes('border-top: 1px dashed rgba(44, 66, 104, 0.12);') &&
      panelHtml.includes('badgeEl.dataset.state') &&
      panelHtml.includes('var(--primary-foreground, #FFFDF8)'),
    'panel.html 应包含胶囊开关、手账虚线分隔、状态圆点与深浅宿主按钮安全变量',
  );

  // 3. removeDesktopLaunchConfig 在 execPowerShell 失败时返回 0 并保留 state.windowsShortcuts
  const dir = mkdtempSync(join(tmpdir(), 'dxl-plugin-reg-'));
  const home = join(dir, 'home');
  let dummySidecar = null;
  try {
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    const lnkPath = join(home, 'Desktop', 'Antigravity.lnk');
    writeFileSync(
      lnkPath,
      createSyntheticLnk({
        target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
        args: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1',
      }),
    );
    const stateFile = join(dir, 'launch-state.json');
    writeFileSync(
      stateFile,
      JSON.stringify({ windowsShortcuts: { [lnkPath]: [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG] } }),
      'utf8',
    );
    const failRev = await removeDesktopLaunchConfig({
      platform: 'win32',
      home,
      stateFile,
      execPowerShell: async () => {
        throw new Error('powershell failed');
      },
    });
    assert.equal(failRev.revertedCount, 0);
    const preservedState = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(preservedState.windowsShortcuts[lnkPath], '失败时应保留追踪记录以便后续重试撤回');

    // 4. 修正残留 active 状态，卸载时不得误杀 PID 被复用的无关 Node 进程
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
    await installPlugin({
      rootDir: ROOT,
      home,
      platform: 'win32',
      env: isolatedHomeEnv(home),
      logger: silentLogger,
    });
    const paths = getPluginPaths({ home, env: isolatedHomeEnv(home) });
    writeFileSync(paths.statusFile, JSON.stringify({ state: 'active', attachedCount: 2 }), 'utf8');
    writeFileSync(paths.pidFile, '99999999\n', 'utf8');
    const staleStatus = getPluginStatus({ home, platform: 'win32', env: { USERPROFILE: home } });
    assert.equal(staleStatus.running, false);
    assert.equal(staleStatus.integration.state, 'stopped');
    assert.equal(staleStatus.integration.attachedCount, 0);

    dummySidecar = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    writeFileSync(paths.pidFile, `${dummySidecar.pid}\n`, 'utf8');
    writeFileSync(paths.statusFile, JSON.stringify({ state: 'active', attachedCount: 1 }), 'utf8');
    const liveStatus = getPluginStatus({ home, platform: 'win32', env: { USERPROFILE: home } });
    assert.equal(liveStatus.running, false);
    assert.equal(liveStatus.integration.state, 'stopped');

    const unRes = await uninstallPlugin({
      home,
      platform: 'win32',
      env: isolatedHomeEnv(home),
      portFile: join(dir, 'missing-port'),
      logger: silentLogger,
    });
    assert.equal(isProcessAlive(dummySidecar.pid), true);
    assert.equal(unRes.removedPluginDir, true);
    assert.equal(existsSync(paths.pluginDir), false);
    assert.equal(readFileSync(paths.pidFile, 'utf8').trim(), String(dummySidecar.pid));
  } finally {
    if (dummySidecar && dummySidecar.exitCode === null) {
      try {
        dummySidecar.kill();
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('回归测试：launch 解析边界、Sidecar 空 token 保护/端口冲突容错、getPluginStatus 与 uninstallPlugin 竞态清理', async () => {
  // 1. serializeAsciiJson 将非 ASCII 路径转为纯 ASCII \uXXXX
  const asciiJson = serializeAsciiJson([{ path: 'C:\\Users\\冬雪莲\\Antigravity.lnk', args: '--lang=中文' }]);
  assert.equal(/^[\x20-\x7e]+$/.test(asciiJson), true);
  assert.deepEqual(JSON.parse(asciiJson), [{ path: 'C:\\Users\\冬雪莲\\Antigravity.lnk', args: '--lang=中文' }]);

  // 2. tokenizeArgs / hasDebugFlags / mergeDebugArguments 支持转义引号与单引号带空格参数
  const quotedArgs = `--label="a \\"b\\" c" --dir='C:\\My Data\\dir' --remote-debugging-port=0`;
  assert.equal(hasDebugFlags(quotedArgs).hasPort, true);
  const completedArgs = mergeDebugArguments(quotedArgs);
  assert.deepEqual(completedArgs.added, [DEBUG_ADDRESS_FLAG]);
  assert.equal(
    stripDebugArguments(completedArgs.args, [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG]),
    `--label="a \\"b\\" c" --dir='C:\\My Data\\dir'`,
  );

  // 3. Linux .desktop：引号感知 % 占位符、--remote-debugging-address 检查与无尾部空行累积
  const quotedFieldDesktop = [
    '[Desktop Entry]',
    'Name=Antigravity',
    'Exec="/opt/My %f/antigravity" %U',
    '',
  ].join('\n');
  const mergedDesktop = mergeDesktopEntry(quotedFieldDesktop);
  assert.ok(
    mergedDesktop.includes('Exec="/opt/My %f/antigravity" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 %U'),
  );
  assert.equal(mergeDesktopEntry(mergedDesktop), mergedDesktop, '重复调用 mergeDesktopEntry 不应累积尾部空行');

  const partialDesktop = '[Desktop Entry]\nExec=/opt/antigravity --remote-debugging-port=0\n';
  const completedDesktop = mergeDesktopEntry(partialDesktop);
  assert.ok(completedDesktop.includes('--remote-debugging-port=0 --remote-debugging-address=127.0.0.1'));
  assert.equal((completedDesktop.match(/--remote-debugging-port/g) || []).length, 1);

  const dir = mkdtempSync(join(tmpdir(), 'dxl-plugin-hardening-'));
  const home = join(dir, 'home');
  const isolatedEnv = isolatedHomeEnv(home);
  let occupant = null;
  let sidecarEmptyToken = null;
  let sidecarPortBusy = null;
  let sidecarReal = null;

  try {
    // 验证 inspectDesktopLaunch 在 Linux 缺少 --remote-debugging-address 时判定未就绪
    const linuxDesktopDir = join(home, '.local', 'share', 'applications');
    mkdirSync(linuxDesktopDir, { recursive: true });
    writeFileSync(join(linuxDesktopDir, 'antigravity.desktop'), partialDesktop, 'utf8');
    assert.equal(inspectDesktopLaunch({ platform: 'linux', home, env: isolatedEnv }).configured, false);

    // 4. parseLnkBuffer 拼接非空 CommonPathSuffixUnicode
    const header = Buffer.alloc(76);
    header.writeUInt32LE(0x4c, 0);
    header.writeUInt32LE(0x02 | 0x80, 0x14);
    const baseUni = Buffer.from('C:\\Program Files\\Antigravity\0', 'utf16le');
    const suffixUni = Buffer.from('Antigravity.exe\0', 'utf16le');
    const infoHdrLen = 0x24;
    const infoBuf = Buffer.alloc(infoHdrLen + baseUni.length + suffixUni.length);
    infoBuf.writeUInt32LE(infoBuf.length, 0);
    infoBuf.writeUInt32LE(infoHdrLen, 4);
    infoBuf.writeUInt32LE(0x01, 8);
    infoBuf.writeUInt32LE(infoHdrLen, 28);
    infoBuf.writeUInt32LE(infoHdrLen + baseUni.length, 32);
    baseUni.copy(infoBuf, infoHdrLen);
    suffixUni.copy(infoBuf, infoHdrLen + baseUni.length);
    const lnkWithSuffix = parseLnkBuffer(Buffer.concat([header, infoBuf]));
    assert.equal(lnkWithSuffix?.target, 'C:\\Program Files\\Antigravity\\Antigravity.exe');

    // 5. getPluginStatus enabled 与 readPluginEnabled 对缺省本插件但有其他插件的一致性
    const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
    await installPlugin({ rootDir: ROOT, home, platform: 'win32', env: isolatedEnv, logger: silentLogger });
    const paths = getPluginPaths({ home, env: isolatedEnv });
    writeFileSync(
      paths.configFile,
      JSON.stringify({ plugins: { 'antigravity-pulse': { enabled: true } } }),
      'utf8',
    );
    const missingSelfStatus = getPluginStatus({ home, platform: 'win32', env: isolatedEnv });
    assert.equal(missingSelfStatus.installed, true);
    assert.equal(missingSelfStatus.enabled, false, 'config.plugins 含其他插件但缺省本插件时应为 false');

    // 6. Sidecar 未设置 UI_TOKEN 时生成随机临时 token 保护写接口，且监听端口占用时不静默崩溃
    writeFileSync(
      paths.configFile,
      JSON.stringify({ plugins: { [PLUGIN_ID]: { enabled: true } } }),
      'utf8',
    );
    sidecarEmptyToken = spawn(process.execPath, [paths.sidecarEntryFile], {
      cwd: paths.sidecarDir,
      env: {
        ...isolatedEnv,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
      },
      stdio: 'ignore',
    });
    const waitPortDeadline = Date.now() + 4000;
    let dynPort = null;
    while (Date.now() < waitPortDeadline) {
      if (existsSync(paths.statusFile)) {
        try {
          const st = JSON.parse(readFileSync(paths.statusFile, 'utf8'));
          if (Number.isInteger(st.webPort) && st.webPort > 0) {
            dynPort = st.webPort;
            break;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(dynPort);
    const getStateRes = await fetch(`http://127.0.0.1:${dynPort}/api/state`);
    assert.equal(getStateRes.status, 401);
    const noTokenPost = await fetch(`http://127.0.0.1:${dynPort}/api/reinject`, { method: 'POST', body: '{}' });
    assert.equal(noTokenPost.status, 401, '空 UI_TOKEN 时也应生成临时 token 保护写接口');
    sidecarEmptyToken.kill('SIGTERM');
    await new Promise((r) => sidecarEmptyToken.once('exit', r));
    sidecarEmptyToken = null;

    // 端口占用时 Sidecar 不崩溃并记录错误日志
    occupant = createNetServer();
    await new Promise((r) => occupant.listen(0, '127.0.0.1', r));
    const busyPort = occupant.address().port;
    sidecarPortBusy = spawn(process.execPath, [paths.sidecarEntryFile], {
      cwd: paths.sidecarDir,
      env: {
        ...isolatedEnv,
        ANTIGRAVITY_SIDECAR_WEB_PORT: String(busyPort),
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
      },
      stdio: 'ignore',
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(sidecarPortBusy.exitCode, null, 'Web UI 端口占用时 Sidecar 主守护不应崩溃退出');
    sidecarPortBusy.kill('SIGTERM');
    await new Promise((r) => sidecarPortBusy.once('exit', r));
    sidecarPortBusy = null;
    await new Promise((r) => occupant.close(r));
    occupant = null;

    // 7. 真实 Sidecar 运行时执行 uninstallPlugin()：能通过 .sidecar.pid 彻底停机，并清理空 launch-state.json
    writeFileSync(paths.launchStateFile, '{}\n', 'utf8');
    sidecarReal = spawn(process.execPath, [paths.sidecarEntryFile], {
      cwd: paths.sidecarDir,
      env: {
        ...isolatedEnv,
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
      },
      stdio: 'ignore',
    });
    const pidWait = Date.now() + 3000;
    while (Date.now() < pidWait) {
      if (existsSync(paths.sidecarPidFile) && readFileSync(paths.sidecarPidFile, 'utf8').trim() === String(sidecarReal.pid)) {
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    const unRes = await uninstallPlugin({
      home,
      platform: 'win32',
      env: isolatedEnv,
      portFile: join(dir, 'missing-port'),
      logger: silentLogger,
    });
    await waitForExit(sidecarReal);
    sidecarReal = null;
    assert.equal(unRes.removedPluginDir, true);
    assert.equal(existsSync(paths.sidecarPidFile), false);
    assert.equal(existsSync(paths.launchStateFile), false, '空的 launch-state.json 应在卸载后一并清理');
  } finally {
    for (const proc of [sidecarEmptyToken, sidecarPortBusy, sidecarReal]) {
      if (proc && proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
          await waitForExit(proc);
        } catch {}
      }
    }
    if (occupant) {
      try {
        await new Promise((r) => occupant.close(r));
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy-switch gui_config.json 参数探测、合并、损坏防护、ABV_DATA_DIR 与 macOS 兼容及可逆撤回', async () => {
  // 1. 纯数组工具函数行为
  const arrMerged = mergeDebugArgsArray(['--proxy-server=http://127.0.0.1:7890', '--', 'ws']);
  assert.deepEqual(arrMerged.added, [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG]);
  assert.deepEqual(arrMerged.args, [
    '--proxy-server=http://127.0.0.1:7890',
    DEBUG_PORT_FLAG,
    DEBUG_ADDRESS_FLAG,
    '--',
    'ws',
  ]);
  assert.deepEqual(stripDebugArgsArray(arrMerged.args, arrMerged.added), [
    '--proxy-server=http://127.0.0.1:7890',
    '--',
    'ws',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'dxl-agyswitch-unit-'));
  const home = join(dir, 'home');
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  delete env.ABV_DATA_DIR;

  try {
    // 2. 无 gui_config.json 时不误报也不创建文件
    const missingInspect = inspectAgySwitchLaunch({ home, env });
    assert.equal(missingInspect.detected, false);
    assert.equal(missingInspect.configured, true);
    const missingEnsure = await ensureAgySwitchLaunchConfig({ home, env });
    assert.equal(missingEnsure.detected, false);
    assert.equal(missingEnsure.repaired, false);
    assert.equal(existsSync(missingInspect.configPath), false);

    // 3. antigravity_args: null -> 写入数组 -> 保留其它字段 -> 撤回后精准还原为 null
    const agyDir = join(home, '.antigravity_tools');
    mkdirSync(agyDir, { recursive: true });
    const cfgPath = getAgySwitchConfigPath({ home, env });
    const stateFile = join(dir, 'launch-state.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({ language: 'zh', theme: 'system', antigravity_args: null, nested: { ok: true } }, null, 2),
      'utf8',
    );
    assert.equal(inspectAgySwitchLaunch({ home, env }).configured, false);

    const skipped = await ensureDesktopLaunchConfig({ home, env, stateFile, platform: 'darwin', patchAgySwitch: false });
    assert.equal(skipped.repaired, false);
    assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, null);
    assert.equal(existsSync(stateFile), false);

    const fixNull = await ensureAgySwitchLaunchConfig({ home, env, stateFile });
    assert.equal(fixNull.detected, true);
    assert.equal(fixNull.configured, true);
    assert.equal(fixNull.repaired, true);
    const afterFixNull = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(afterFixNull.language, 'zh');
    assert.deepEqual(afterFixNull.nested, { ok: true });
    assert.deepEqual(afterFixNull.antigravity_args, [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG]);

    const revNull = await removeAgySwitchLaunchConfig({ stateFile });
    assert.equal(revNull.revertedCount, 1);
    const afterRevNull = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(afterRevNull.antigravity_args, null);
    assert.equal(afterRevNull.language, 'zh');

    // 4. 已有数组与 -- 分隔符，以及仅部分缺少 DEBUG_ADDRESS_FLAG 的增量补齐与撤回
    writeFileSync(
      cfgPath,
      JSON.stringify({ antigravity_args: ['--proxy-server=http://127.0.0.1:7890', '--', 'ws'] }),
      'utf8',
    );
    await ensureAgySwitchLaunchConfig({ home, env, stateFile });
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, [
      '--proxy-server=http://127.0.0.1:7890',
      DEBUG_PORT_FLAG,
      DEBUG_ADDRESS_FLAG,
      '--',
      'ws',
    ]);
    await removeAgySwitchLaunchConfig({ stateFile });
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, [
      '--proxy-server=http://127.0.0.1:7890',
      '--',
      'ws',
    ]);

    writeFileSync(cfgPath, JSON.stringify({ antigravity_args: ['--remote-debugging-port=9222'] }), 'utf8');
    const partialRes = await ensureAgySwitchLaunchConfig({ home, env, stateFile });
    assert.deepEqual(partialRes.added, [DEBUG_ADDRESS_FLAG]);
    assert.equal(partialRes.fixedPort, true);
    assert.equal(partialRes.configured, false);
    assert.equal(inspectAgySwitchLaunch({ home, env }).fixedPort, true);
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, [
      '--remote-debugging-port=9222',
      DEBUG_ADDRESS_FLAG,
    ]);
    await removeAgySwitchLaunchConfig({ stateFile });
    assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, ['--remote-debugging-port=9222']);

    // 5. 损坏 JSON 或非数组 antigravity_args 不得覆盖原文件
    const badJsonRaw = '{"antigravity_args": null, broken';
    writeFileSync(cfgPath, badJsonRaw, 'utf8');
    const badEnsure = await ensureAgySwitchLaunchConfig({ home, env, stateFile });
    assert.equal(badEnsure.configured, false);
    assert.equal(badEnsure.repaired, false);
    assert.equal(readFileSync(cfgPath, 'utf8'), badJsonRaw);

    const strArgsRaw = JSON.stringify({ antigravity_args: '--foo' });
    writeFileSync(cfgPath, strArgsRaw, 'utf8');
    const strEnsure = await ensureAgySwitchLaunchConfig({ home, env, stateFile });
    assert.equal(strEnsure.configured, false);
    assert.equal(strEnsure.repaired, false);
    assert.equal(readFileSync(cfgPath, 'utf8'), strArgsRaw);

    // 6. ABV_DATA_DIR 覆盖路径 + macOS 下 ensureDesktopLaunchConfig/removeDesktopLaunchConfig 仍修复并撤回 agy-switch
    const customDataDir = join(dir, 'custom-abv');
    mkdirSync(customDataDir, { recursive: true });
    const customCfg = join(customDataDir, 'gui_config.json');
    writeFileSync(customCfg, JSON.stringify({ theme: 'light' }), 'utf8');
    const customEnv = { ...env, ABV_DATA_DIR: customDataDir };
    const macState = join(dir, 'mac-launch-state.json');

    const macEnsure = await ensureDesktopLaunchConfig({
      platform: 'darwin',
      home,
      env: customEnv,
      stateFile: macState,
    });
    assert.equal(macEnsure.supported, false);
    assert.equal(macEnsure.configured, false);
    assert.equal(macEnsure.repaired, true);
    assert.equal(macEnsure.agySwitch.detected, true);
    assert.equal(macEnsure.agySwitch.configured, true);
    assert.deepEqual(JSON.parse(readFileSync(customCfg, 'utf8')).antigravity_args, [
      DEBUG_PORT_FLAG,
      DEBUG_ADDRESS_FLAG,
    ]);

    const macRev = await removeDesktopLaunchConfig({
      platform: 'darwin',
      home,
      env: customEnv,
      stateFile: macState,
    });
    assert.equal(macRev.revertedCount, 1);
    assert.equal(macRev.revertedAgySwitch, 1);
    assert.equal('antigravity_args' in JSON.parse(readFileSync(customCfg, 'utf8')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('关闭入口改造后，Sidecar 从损坏配置冷启动、恢复注入和强制自检均不改写入口', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dxl-no-patch-'));
  const env = isolatedHomeEnv(home);
  const paths = getPluginPaths({ home, env });
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await waitForExit(child);
    }
    rmSync(home, { recursive: true, force: true });
  });
  const config = getAgySwitchConfigPath({ home, env });
  const shortcut = join(home, 'Desktop', 'Antigravity.lnk');
  mkdirSync(join(home, '.antigravity_tools'));
  mkdirSync(join(home, 'Desktop'));
  const original = createSyntheticLnk({ target: 'Antigravity.exe' });
  writeFileSync(shortcut, original);
  writeFileSync(config, '{}');
  await installPlugin({
    home, env, platform: 'win32', rootDir: ROOT, patchLaunch: false, logger: { log() {} },
    execPowerShell: async () => assert.fail('不应改写快捷方式'),
  });
  assert.equal(readFileSync(config, 'utf8'), '{}');
  const enabled = readFileSync(paths.configFile, 'utf8');
  writeFileSync(paths.configFile, '{');
  child = spawn(process.execPath, [paths.sidecarEntryFile], {
    cwd: paths.sidecarDir,
    env: { ...env, ANTIGRAVITY_SIDECAR_WEB_PORT: '0', ANTIGRAVITY_SIDECAR_UI_TOKEN: 'opt-out' },
    stdio: 'ignore',
  });
  const waitUntil = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      assert.equal(child.exitCode, null);
      assert.ok(Date.now() < deadline, '等待 Sidecar 状态超时');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const status = () => JSON.parse(readFileSync(paths.statusFile, 'utf8'));
  await waitUntil(() => existsSync(paths.statusFile) && status().webPort);
  assert.equal(status().state, 'unknown');
  assert.equal(existsSync(paths.pidFile), false);
  const base = 'http://127.0.0.1:' + status().webPort;
  const repair = () => fetch(base + '/api/repair-launch', {
    method: 'POST', headers: { Authorization: 'Bearer opt-out' },
  });
  assert.equal((await repair()).status, 403);
  writeFileSync(paths.configFile, enabled);
  await waitUntil(() => existsSync(paths.pidFile) && status().state !== 'unknown');
  assert.equal((await repair()).status, 200);
  writeFileSync(config, '{"language":"zh"}');
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(readFileSync(config, 'utf8'), '{"language":"zh"}');
  assert.deepEqual(readFileSync(shortcut), original);
  assert.equal(existsSync(paths.launchStateFile), false);
});

test('Sidecar 冷却期复用扫描，定向修复延迟创建及覆盖的 agy-switch 配置，卸载时精准还原', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-agyswitch-e2e-'));
  const home = join(dir, 'home');
  const agyDir = join(home, '.antigravity_tools');
  const cfgPath = join(agyDir, 'gui_config.json');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  mkdirSync(join(home, 'Desktop'), { recursive: true });

  writeFileSync(
    join(home, '.gemini', 'config', 'config.json'),
    JSON.stringify({ plugins: {} }),
    'utf8',
  );
  writeFileSync(
    join(home, 'Desktop', 'Antigravity.lnk'),
    createSyntheticLnk({
      target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      args: '--remote-debugging-port=0 --remote-debugging-address=127.0.0.1',
    }),
  );

  const isolatedEnv = isolatedHomeEnv(home);

  const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
  let sidecarChild = null;

  try {
    const installRes = await installPlugin({
      rootDir: ROOT,
      home,
      platform: 'win32',
      env: isolatedEnv,
      logger: silentLogger,
    });
    assert.equal(installRes.launch.agySwitch.detected, false);

    const paths = getPluginPaths({ home, env: isolatedEnv });
    // 仅记录临时安装副本的全量启动检查，实际修复仍由原模块执行。
    const scanLog = join(dir, 'scans.log');
    const launchModule = join(paths.pluginDir, 'src', 'launch.js');
    fs.renameSync(launchModule, join(paths.pluginDir, 'src', 'launch-original.js'));
    writeFileSync(launchModule, `
      import { appendFileSync } from 'node:fs';
      import * as launch from './launch-original.js';
      export * from './launch-original.js';
      export async function ensureDesktopLaunchConfig(options) {
        const result = await launch.ensureDesktopLaunchConfig(options);
        appendFileSync(${JSON.stringify(scanLog)}, 'ensure\\n');
        return result;
      }
      export function inspectDesktopLaunch(options) {
        appendFileSync(${JSON.stringify(scanLog)}, 'inspect\\n');
        return launch.inspectDesktopLaunch(options);
      }
    `);
    sidecarChild = spawn(process.execPath, [paths.sidecarEntryFile], {
      cwd: paths.sidecarDir,
      env: {
        ...isolatedEnv,
        ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
        ANTIGRAVITY_SIDECAR_UI_TOKEN: 'e2e-token',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: paths.dataDir,
      },
      stdio: 'ignore',
    });

    const waitDeadline = Date.now() + 5000;
    let webPort = null;
    while (Date.now() < waitDeadline) {
      if (existsSync(paths.statusFile)) {
        try {
          const st = JSON.parse(readFileSync(paths.statusFile, 'utf8'));
          if (Number.isInteger(st.webPort) && st.webPort > 0 && existsSync(scanLog)) {
            webPort = st.webPort;
            break;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(webPort, 'Sidecar 应完成首轮扫描并发布面板端口');

    const base = `http://127.0.0.1:${webPort}`;
    const post = async (path, body = {}) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'X-DXL-Token': 'e2e-token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    await post('/api/settings', { avatar: false });
    await post('/api/repair-launch');
    assert.equal(readFileSync(scanLog, 'utf8'), 'ensure\nensure\n', '仅强制修复应绕过冷却期');
    const statusBefore = readFileSync(paths.statusFile, 'utf8');
    await post('/api/repair-launch');
    assert.equal(readFileSync(paths.statusFile, 'utf8'), statusBefore, '相同状态应保留 checkedAt');

    const fixedTime = new Date(2020, 0, 1);
    fs.utimesSync(paths.panelHtmlFile, fixedTime, fixedTime);
    const firstPage = await (await fetch(base)).text();
    writeFileSync(paths.panelHtmlFile, '<p>Updated</p>');
    fs.utimesSync(paths.panelHtmlFile, fixedTime, fixedTime);
    assert.equal(await (await fetch(base)).text(), firstPage);
    fs.utimesSync(paths.panelHtmlFile, new Date(), new Date());
    assert.equal(await (await fetch(base)).text(), '<p>Updated</p>');

    mkdirSync(agyDir);
    for (const language of ['zh', 'en']) {
      writeFileSync(cfgPath, JSON.stringify({ language, antigravity_args: null }));
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !inspectAgySwitchLaunch({ home, env: isolatedEnv }).configured) {
        await new Promise((r) => setTimeout(r, 60));
      }
      assert.deepEqual(JSON.parse(readFileSync(cfgPath, 'utf8')), {
        language, antigravity_args: [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG],
      });
    }
    const { status } = await (await fetch(base + '/api/state', { headers: { 'X-DXL-Token': 'e2e-token' } })).json();
    assert.equal(status.agySwitchDetected, true);
    assert.equal(status.agySwitchConfigured, true);
    assert.equal(readFileSync(scanLog, 'utf8'), 'ensure\nensure\nensure\n');

    const settingsBefore = readFileSync(paths.settingsFile, 'utf8');
    writeFileSync(paths.configFile, '{"plugins":');
    const stoppedByConfig = Date.now() + 4000;
    while (Date.now() < stoppedByConfig && JSON.parse(readFileSync(paths.statusFile, 'utf8')).state !== 'unknown') {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(JSON.parse(readFileSync(paths.statusFile, 'utf8')).state, 'unknown');
    assert.equal(getPluginStatus({ home, env: isolatedEnv }).enabled, false);
    assert.equal(existsSync(paths.pidFile), false, '配置损坏应停止注入 watcher');
    for (const path of ['settings', 'repair-launch', 'reinject']) {
      const res = await fetch(base + '/api/' + path, {
        method: 'POST', headers: { 'X-DXL-Token': 'e2e-token' }, body: '{"avatar":true}',
      });
      assert.equal(res.status, 403);
    }
    assert.equal(readFileSync(paths.settingsFile, 'utf8'), settingsBefore);
    writeFileSync(cfgPath, '{"antigravity_args":null}');
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(readFileSync(cfgPath, 'utf8'), '{"antigravity_args":null}');
    assert.equal(readFileSync(scanLog, 'utf8'), 'ensure\nensure\nensure\n');
    writeFileSync(paths.configFile, JSON.stringify({ plugins: { [PLUGIN_ID]: { enabled: true } } }));
    const recoveryDeadline = Date.now() + 4000;
    while (Date.now() < recoveryDeadline && !inspectAgySwitchLaunch({ home, env: isolatedEnv }).configured) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(inspectAgySwitchLaunch({ home, env: isolatedEnv }).configured, true);
    assert.equal(existsSync(paths.pidFile), true);

    sidecarChild.kill('SIGTERM');
    await new Promise((r) => sidecarChild.once('exit', r));
    sidecarChild = null;

    const unRes = await uninstallPlugin({
      home,
      platform: 'win32',
      env: isolatedEnv,
      portFile: join(dir, 'missing-port'),
      logger: silentLogger,
    });
    assert.equal(unRes.revertedAgySwitch, 1);
    assert.equal(JSON.parse(readFileSync(cfgPath, 'utf8')).antigravity_args, null);
  } finally {
    if (sidecarChild && sidecarChild.exitCode === null) {
      try {
        sidecarChild.kill('SIGKILL');
      } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('审计回归：uninstallPlugin 先停 Sidecar 再撤回快捷方式，且无参卸载自动回退 settings.json 自定义端口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dxl-plugin-port-order-'));
  const home = join(dir, 'home');
  const isolatedEnv = isolatedHomeEnv(home);
  const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
  let sidecarChild = null;
  let removedPages = 0;
  const mockSockets = new Set();
  const mockCdp = createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = mockCdp.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            id: 'custom-port-page',
            type: 'page',
            title: 'Antigravity Custom Port',
            url: `https://127.0.0.1:${port}/c/1`,
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/custom-port-page`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockCdp.on('upgrade', (req, socket) => {
    mockSockets.add(socket);
    socket.on('close', () => mockSockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on('data', (chunk) => {
      // 解析第一条 Runtime.evaluate 请求并回传成功结果
      if (chunk.length < 6) return;
      const b1 = chunk[1];
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        len = chunk.readUInt16BE(2);
        off = 4;
      }
      const mask = chunk.subarray(off, off + 4);
      const body = Buffer.from(chunk.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
      try {
        const msg = JSON.parse(body.toString('utf8'));
        if (msg.method === 'Runtime.evaluate') {
          removedPages += 1;
          const resp = Buffer.from(JSON.stringify({ id: msg.id, result: { result: { value: { removed: true } } } }));
          const hdr = resp.length < 126
            ? Buffer.from([0x81, resp.length])
            : Buffer.from([0x81, 126, (resp.length >> 8) & 0xff, resp.length & 0xff]);
          socket.write(Buffer.concat([hdr, resp]));
        }
      } catch {}
    });
  });

  await new Promise((r) => mockCdp.listen(0, '127.0.0.1', r));
  const customPort = mockCdp.address().port;

  try {
    await installPlugin({
      rootDir: ROOT,
      home,
      platform: 'win32',
      env: isolatedEnv,
      port: customPort,
      logger: silentLogger,
    });
    const paths = getPluginPaths({ home, env: isolatedEnv });

    // 启动一个长驻子进程冒充 Sidecar，并检查在调用 removeDesktopLaunchConfig（execPowerShell）之前它已经被停止
    writeFileSync(paths.sidecarEntryFile, 'setInterval(() => {}, 1000);');
    sidecarChild = spawn(process.execPath, [paths.sidecarEntryFile], { stdio: 'ignore' });
    writeFileSync(paths.sidecarPidFile, `${sidecarChild.pid}\n`, 'utf8');
    const fakeLnkPath = join(dir, 'Antigravity.lnk');
    writeFileSync(
      fakeLnkPath,
      createSyntheticLnk({
        target: 'C:\\Users\\Alice\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
        args: `${DEBUG_PORT_FLAG} ${DEBUG_ADDRESS_FLAG}`,
      }),
    );
    writeFileSync(
      paths.launchStateFile,
      JSON.stringify({ windowsShortcuts: { [fakeLnkPath]: [DEBUG_PORT_FLAG, DEBUG_ADDRESS_FLAG] } }),
      'utf8',
    );
    let sidecarAliveAtRevert = null;
    await uninstallPlugin({
      home,
      platform: 'win32',
      env: isolatedEnv,
      portFile: join(dir, 'missing-port'),
      logger: silentLogger,
      execPowerShell: async () => {
        sidecarAliveAtRevert = isProcessAlive(sidecarChild.pid);
      },
    });
    assert.equal(sidecarAliveAtRevert, false, '撤回快捷方式前必须先停止 Sidecar，防止自愈回写竞态');
    assert.equal(removedPages, 1, '未传 --port 时 uninstallPlugin 应自动回退读取 settings.json 中的自定义端口清理页面');
  } finally {
    if (sidecarChild && sidecarChild.exitCode === null) {
      try {
        sidecarChild.kill('SIGKILL');
      } catch {}
    }
    for (const sock of mockSockets) sock.destroy();
    await new Promise((r) => mockCdp.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
