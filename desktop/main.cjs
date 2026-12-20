const { app, BrowserWindow, Menu, dialog, shell, session, Tray, nativeImage } = require('electron');
const { spawn } = require('node:child_process');
const { appendFileSync, createWriteStream, mkdirSync } = require('node:fs');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { homedir } = require('node:os');

// ELECTRON_RUN_AS_NODE=1 时 Electron 退化成 Node CLI，本文件里的 app 是 undefined，
// 进程会在下面第一次调用时静默死掉，用户只看到「双击没反应」。留下痕迹再退出。
if (!process.versions.electron) {
  try {
    const dir = join(process.env.APPDATA || homedir(), 'VeryMath');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'launch.log'),
      `${new Date().toISOString()} 启动失败：进程以 Node 模式运行（ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE || ''}），`
      + '请在启动前清除该环境变量。\n');
  } catch { /* 日志不可写时不影响退出 */ }
  process.exit(1);
}

app.setName('VeryMath');
let window;
let tray;
let trayHintShown = false;
let service;
let serviceUrl;
let accessToken = '';
let dataDirectory;
let quitting = false;
let stopped = false;
let log;
let configPath;
// 旁支小窗由 window.open 创建；保留引用避免 Window 对象被回收，点主窗口时它仍然存在。
const btwWindows = new Set();

function createTray() {
  try {
    const icon = nativeImage.createFromPath(join(app.getAppPath(), 'desktop', 'icon.png'));
    tray = new Tray(icon.resize({ width: 16, height: 16 }));
    tray.setToolTip('VeryMath 智慧教材');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示教材窗口', click: showWindow },
      { type: 'separator' },
      { label: '退出 VeryMath', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showWindow);
    tray.on('double-click', showWindow);
  } catch (error) {
    console.error('托盘图标创建失败：', error.message);
    tray = undefined;
  }
}

function destroyTray() {
  try { tray?.destroy(); } catch { /* 退出阶段忽略托盘释放错误 */ }
  tray = undefined;
}

// 「双击没反应」只能靠日志定位：每次启动、单实例冲突、唤起窗口都留一条痕。
// 日志写在用户数据目录（Windows 为 %APPDATA%\VeryMath\launch.log），与课程服务日志分开。
function logLaunch(message) {
  try {
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'launch.log'), `${new Date().toISOString()} ${message}\n`);
  } catch { /* 日志不可写时不影响启动 */ }
}

function localUrl(value) {
  try { return new URL(value).origin === serviceUrl; } catch { return false; }
}

function isBtwWindowUrl(value) {
  try {
    const url = new URL(value);
    return localUrl(value) && url.searchParams.get('view') === 'btw';
  } catch {
    return false;
  }
}

function openExternal(value) {
  try {
    if (['https:', 'http:', 'mailto:'].includes(new URL(value).protocol)) {
      void shell.openExternal(value).catch(error => dialog.showErrorBox('链接打开失败', error.message));
    }
  } catch { /* 无效链接保持在当前窗口。 */ }
}

function protectContents(contents) {
  contents.on('will-attach-webview', event => event.preventDefault());
  // Ctrl+滚轮在阅读器里由页面自己缩放 PDF；其余位置也不让 Chromium 缩放整个界面。
  contents.on('zoom-changed', event => event.preventDefault());
  contents.on('will-navigate', (event, url) => {
    if (!localUrl(url)) { event.preventDefault(); openExternal(url); }
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (!localUrl(url)) { openExternal(url); return { action: 'deny' }; }
    if (isBtwWindowUrl(url)) return {
      action: 'allow', overrideBrowserWindowOptions: {
        width: 450, height: 660, minWidth: 360, minHeight: 480, show: true, alwaysOnTop: true,
        title: 'VeryMath · 旁支对话', backgroundColor: '#faf8f7', autoHideMenuBar: true,
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
      }
    };
    return {
      action: 'allow', overrideBrowserWindowOptions: {
        width: 1000, height: 780, show: true, title: 'VeryMath · 阅读资料', backgroundColor: '#faf8f7',
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
      }
    };
  });
  contents.on('did-create-window', (reader, details) => {
    if (isBtwWindowUrl(details.url)) {
      btwWindows.add(reader);
      reader.setAlwaysOnTop(true);
      reader.on('closed', () => btwWindows.delete(reader));
    }
    reader.show(); reader.focus();
  });
  contents.on('will-prevent-unload', () => {
    quitting = false;
    dialog.showErrorBox('课程正在保存', '请等待页面显示“已保存到本机”后再退出。保存失败时，可在页面点击重试保存。');
  });
}

async function startService() {
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const extraPaths = isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/Library/TeX/texbin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const environment = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1', COURSE_COPILOT_HOME: dataDirectory, HOST: '127.0.0.1', PORT: '0',
    PATH: [...new Set([process.env.PATH, ...extraPaths, join(homedir(), '.local/bin')].filter(Boolean))].join(sep),
  };
  service = spawn(process.execPath, [join(app.getAppPath(), 'server/index.mjs')], {
    cwd: app.getAppPath(), env: environment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  service.stdout.pipe(log, { end: false });
  service.stderr.pipe(log, { end: false });
  service.on('exit', () => {
    if (!quitting && !stopped && serviceUrl) {
      dialog.showErrorBox('课程服务已停止', '请重新打开 VeryMath。课程文件保存在个人数据目录中。可在帮助菜单查看运行日志。');
      app.quit();
    }
  });
  return new Promise((resolve, reject) => {
    // 首次启动时系统可能对未签名的 exe 做完整扫描，子进程就绪可能被拖慢到 30 秒以上；
    // 放宽到 120 秒，避免"有时能打开有时打不开"的超时竞态。
    const timeout = setTimeout(() => finish(new Error('课程服务启动超时（120 秒），请查看运行日志。')), 120000);
    const failed = error => finish(error);
    const exited = code => finish(new Error(`课程服务启动失败（退出代码 ${code}），请查看运行日志。`));
    const ready = message => {
      if (message?.type === 'ready' && Number.isInteger(message.port) && message.port > 0) {
        // 访问令牌随 ready 消息带回来，没有它接口全部 401。
        if (typeof message.token === 'string') accessToken = message.token;
        finish(null, `http://127.0.0.1:${message.port}`);
      }
    };
    function finish(error, url) {
      clearTimeout(timeout);
      service.off('error', failed); service.off('exit', exited); service.off('message', ready);
      if (error) reject(error); else resolve(url);
    }
    service.once('error', failed); service.once('exit', exited); service.on('message', ready);
  });
}

async function stopService() {
  if (!service || service.exitCode !== null || service.signalCode !== null) return;
  await new Promise(resolve => {
    const timeout = setTimeout(() => service.kill('SIGKILL'), 5000);
    service.once('exit', () => { clearTimeout(timeout); resolve(); });
    if (service.connected) service.send({ type: 'shutdown' }, error => { if (error) service.kill('SIGTERM'); });
    else service.kill('SIGTERM');
  });
}

async function chooseDirectory() {
  const result = await dialog.showOpenDialog(window, { title: '选择课程数据目录', defaultPath: dataDirectory, properties: ['openDirectory', 'createDirectory'] });
  if (result.canceled || result.filePaths[0] === dataDirectory) return;
  await writeFile(configPath, JSON.stringify({ dataDirectory: result.filePaths[0] }, null, 2), { mode: 0o600 });
  delete process.env.COURSE_COPILOT_HOME;
  app.relaunch(); app.quit();
}

async function createWindow() {
  window = new BrowserWindow({
    width: 1440, height: 940, minWidth: 960, minHeight: 640,
    title: 'VeryMath 智慧教材', backgroundColor: '#faf8f7', show: false,
    // 菜单栏默认收起（按 Alt 唤出），把整行高度让给内容区。
    autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  window.once('ready-to-show', () => window.show());
  // 关窗不退出：Windows 隐藏到托盘，macOS 收进 Dock（点托盘图标或 Dock 图标再唤回）。
  // 真正退出走托盘菜单或「文件 → 退出」。窗口保留在同一个进程里，单实例锁不会被僵尸实例占住，
  // 重复双击由 second-instance 事件唤起已有窗口，而不是新开一个。
  window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
    if (!trayHintShown && tray && process.platform === 'win32') {
      trayHintShown = true;
      try {
        tray.displayBalloon({
          title: 'VeryMath 仍在运行',
          content: '窗口已隐藏到系统托盘。点击托盘图标可重新打开，右键托盘菜单可退出应用。',
          iconType: 'info',
        });
      } catch { /* 系统不支持气泡提示时忽略 */ }
    }
  });
  window.on('closed', () => { window = undefined; });
  // 首次打开带上访问令牌，服务端会把它换成 HttpOnly Cookie 并跳回干净地址。
  await window.loadURL(accessToken
    ? `${serviceUrl}/?k=${encodeURIComponent(accessToken)}`
    : serviceUrl);
}

function showWindow() {
  // 重复双击时强制复位退出标志，并把已有窗口拉到最前，避免「点了没反应」。
  quitting = false;
  logLaunch('唤起已有窗口');
  if (window) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.setAlwaysOnTop(true);
    window.focus();
    window.setAlwaysOnTop(false);
  } else if (serviceUrl) void createWindow();
}

if (!app.requestSingleInstanceLock()) {
  logLaunch('已有实例持有单实例锁，本次启动退出并请求显示窗口');
  app.quit();
} else {
  logLaunch(`主进程启动 pid=${process.pid} exe=${process.execPath}`);
  app.on('second-instance', showWindow);
  app.on('activate', showWindow);
  app.on('web-contents-created', (_event, contents) => protectContents(contents));
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', event => {
    if (stopped) return;
    event.preventDefault();
    stopped = true;
    destroyTray();
    void stopService().finally(() => { log?.end(); app.quit(); });
  });
  process.on('exit', () => { if (service?.exitCode === null) service.kill('SIGTERM'); });
  void app.whenReady().then(async () => {
    app.setAboutPanelOptions({ applicationName: 'VeryMath 智慧教材', applicationVersion: app.getVersion(), copyright: 'VeryMath · Apache-2.0' });
    await mkdir(app.getPath('userData'), { recursive: true });
    app.setAppLogsPath();
    await mkdir(app.getPath('logs'), { recursive: true });
    configPath = join(app.getPath('userData'), 'desktop-settings.json');
    let config = {};
    try { config = JSON.parse(await readFile(configPath, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    dataDirectory = process.env.COURSE_COPILOT_HOME || config.dataDirectory || join(homedir(), '.course-copilot');
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    if (!config.dataDirectory && process.env.COURSE_COPILOT_HOME) {
      await writeFile(configPath, JSON.stringify({ dataDirectory }, null, 2), { mode: 0o600 });
    }
    log = createWriteStream(join(app.getPath('logs'), 'course-service.log'), { flags: 'a', mode: 0o600 });
    log.on('error', error => console.error('日志写入失败：', error.message));
    serviceUrl = await startService();
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    const isMac = process.platform === 'darwin';
    const template = [];
    if (isMac) {
      template.push({ label: 'VeryMath', submenu: [{ role: 'about', label: '关于 VeryMath' }, { type: 'separator' }, { role: 'services', label: '服务' }, { type: 'separator' }, { role: 'hide', label: '隐藏 VeryMath' }, { role: 'hideOthers', label: '隐藏其他' }, { role: 'unhide', label: '显示全部' }, { type: 'separator' }, { role: 'quit', label: '退出 VeryMath' }] });
    }
    template.push({
      label: '文件', submenu: [
        { label: '打开课程数据目录', click: () => void shell.openPath(dataDirectory) },
        { label: '选择课程数据目录…', click: () => void chooseDirectory().catch(error => dialog.showErrorBox('切换目录失败', error.message)) },
        { type: 'separator' },
        isMac ? { role: 'close', label: '关闭窗口' } : { role: 'quit', label: '退出' },
      ]
    });
    template.push({ label: '编辑', submenu: [{ role: 'undo', label: '撤销' }, { role: 'redo', label: '重做' }, { type: 'separator' }, { role: 'cut', label: '剪切' }, { role: 'copy', label: '复制' }, { role: 'paste', label: '粘贴' }, { role: 'selectAll', label: '全选' }] });
    template.push({ label: '视图', submenu: [{ role: 'reload', label: '重新载入' }, { role: 'resetZoom', label: '实际大小' }, { role: 'zoomIn', label: '放大' }, { role: 'zoomOut', label: '缩小' }, { role: 'togglefullscreen', label: '全屏' }] });
    template.push({ label: '窗口', submenu: [{ role: 'minimize', label: '最小化' }, ...(isMac ? [{ role: 'zoom', label: '缩放' }] : []), { label: '显示教材窗口', click: showWindow }, ...(isMac ? [{ role: 'front', label: '全部置于顶层' }] : [])] });
    if (!isMac) template.push({ label: '帮助', submenu: [{ label: '关于 VeryMath', click: () => app.showAboutPanel() }, { type: 'separator' }, { label: '查看运行日志', click: () => void shell.openPath(app.getPath('logs')) }, { label: '项目主页', click: () => openExternal('https://github.com/VeryMath/VeryMath-textbook-copilot') }] });
    if (isMac) template.push({ label: '帮助', submenu: [{ label: '查看运行日志', click: () => void shell.openPath(app.getPath('logs')) }, { label: '项目主页', click: () => openExternal('https://github.com/VeryMath/VeryMath-textbook-copilot') }] });
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    createTray();
    await createWindow();
  }).catch(async error => {
    dialog.showErrorBox('VeryMath 启动失败', error.message);
    quitting = true;
    await stopService();
    app.quit();
  });
}
