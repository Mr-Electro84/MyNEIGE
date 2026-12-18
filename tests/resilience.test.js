'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createDownloads } = require('../src/main/downloads');
const { createSshWindow } = require('../src/main/ssh-window');
const { createProtectedWindow } = require('../src/main/protected-window');

test('downloads.suspend annule les transferts en cours sans verrouiller définitivement la session', () => {
  const session = new EventEmitter();
  const reports = [];
  let ready = true;
  const downloads = createDownloads({
    session,
    ready: () => ready,
    directory: 'C:\\Downloads',
    report: value => reports.push(value)
  });
  const contents = new EventEmitter();
  contents.getURL = () => 'https://e-uapv2026.univ-avignon.fr/course/view.php?id=1';
  contents.isDestroyed = () => false;
  const window = new EventEmitter();
  window.webContents = contents;
  window.isDestroyed = () => false;
  window.setProgressBar = () => {};
  downloads.track(window);

  const makeItem = name => {
    const item = new EventEmitter();
    item.cancelled = false;
    item.getURLChain = () => ['https://e-uapv2026.univ-avignon.fr/pluginfile.php/1/' + name];
    item.getFilename = () => name;
    item.getTotalBytes = () => 1000;
    item.getReceivedBytes = () => 250;
    item.getStartTime = () => 1000;
    item.getEndTime = () => 1002;
    item.setSaveDialogOptions = () => {};
    item.cancel = () => { item.cancelled = true; item.emit('done', {}, 'cancelled'); };
    return item;
  };

  const first = makeItem('cours1.pdf');
  session.emit('will-download', { preventDefault() { assert.fail('Téléchargement légitime refusé'); } }, first, contents);
  assert.equal(downloads.records().length, 1);
  assert.equal(downloads.isStopped(), false);

  // Coupure VPN : suspend annule le transfert actif sans bloquer définitivement les futurs téléchargements.
  ready = false;
  downloads.suspend();
  assert.equal(first.cancelled, true);
  assert.equal(downloads.isStopped(), false);

  // Reconnexion VPN : un nouveau téléchargement fonctionne et l'historique est conservé.
  ready = true;
  const second = makeItem('cours2.pdf');
  session.emit('will-download', { preventDefault() { assert.fail('Téléchargement après reconnexion refusé'); } }, second, contents);
  assert.equal(downloads.records().length, 2);
  downloads.dispose();
});

test('sshWindow.suspend conserve la fenêtre ouverte et resume réactive la reconnexion', async () => {
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  ipcMain.removeHandler = () => {};
  const states = [];
  const windows = [];
  let vpnReady = true;
  let stoppedConnections = 0;

  class MockWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      windows.push(this);
      this.webContents = new EventEmitter();
      this.webContents.mainFrame = {};
      this.webContents.send = (channel, ...args) => { if (channel === 'myneige:ssh-state') states.push(args[0]); };
      this.webContents.setWindowOpenHandler = () => {};
    }
    setMenu() {}
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    restore() {}
    show() {}
    focus() {}
    getNativeWindowHandle() { return Buffer.alloc(8, 1); }
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; }
  }

  const vault = {
    status: async () => ({ saved: true, hello: true }),
    unlock: async () => ({ username: 'etudiant', password: 'secret' }),
    cancelActive() {},
    stop() {}
  };
  const manager = createSshWindow({
    BrowserWindow: MockWindow,
    ipcMain,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    localSession: {},
    vault,
    fingerprint: () => 'A'.repeat(64),
    ready: () => vpnReady,
    proxy: () => ({ port: 12345, secret: 'a'.repeat(64) }),
    knownHostFile: path.join('C:\\Temp', 'known-host-test.json'),
    show: false,
    Menu: { buildFromTemplate: () => ({ popup() {} }) },
    clipboard: { readText: async () => '', writeText: async () => {} },
    connectionFactory: ({ onState }) => ({
      async start() { onState('connecting'); onState('connected'); },
      input() { return true; },
      resize() {},
      acknowledge() {},
      stop() { ++stoppedConnections; }
    })
  });

  await manager.open();
  await new Promise(resolve => setImmediate(resolve));
  const terminalWindow = windows[0];
  assert(terminalWindow && !terminalWindow.isDestroyed());
  assert(states.includes('connected'));

  // Suspension VPN : la socket est coupée mais la fenêtre et son contenu restent ouverts.
  vpnReady = false;
  manager.suspend();
  assert.equal(terminalWindow.isDestroyed(), false);
  assert.equal(stoppedConnections, 1);
  assert.equal(states.at(-1), 'vpn-suspended');

  // Reprise VPN : la fenêtre passe en état déconnecté prêt à reconnecter.
  vpnReady = true;
  manager.resume();
  assert.equal(terminalWindow.isDestroyed(), false);
  assert.equal(states.at(-1), 'closed');

  manager.dispose();
  assert.equal(terminalWindow.isDestroyed(), true);
});

test('protectedWindow signale un crash renderer sans ignorer les vraies pannes ni alerter sur clean-exit', () => {
  const goneReasons = [];
  class MockWindow extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.webContents.session = {};
      this.webContents.setWebRTCIPHandlingPolicy = () => {};
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.getURL = () => 'https://www.appigs.univ-avignon.fr/';
      this.webContents.isDestroyed = () => this.destroyed;
      this.webContents.canGoBack = () => false;
      this.webContents.canGoForward = () => false;
      this.webContents.navigationHistory = { canGoBack: () => false, canGoForward: () => false, canGoToOffset: () => false };
    }
    setMenu() {}
    setMenuBarVisibility() {}
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; }
  }
  const win = createProtectedWindow({
    BrowserWindow: MockWindow,
    session: {},
    prefiller: { bind() {} },
    owners: new WeakMap(),
    show: false,
    Menu: { buildFromTemplate: () => ({ getMenuItemById: () => ({}) }) },
    onRenderGone: reason => goneReasons.push(reason)
  });

  win.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' });
  assert.deepEqual(goneReasons, []);

  win.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(goneReasons, ['crashed']);
});
