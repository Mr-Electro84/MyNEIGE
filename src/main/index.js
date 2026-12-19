'use strict';
const { app } = require('electron');
const net = require('node:net');
const dgram = require('node:dgram');

// Network restrictions already exist in WFP before this process starts.
app.enableSandbox();
app.setName('MyNEIGE');
if (process.platform === 'win32') app.setAppUserModelId('fr.myneige.desktop');
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-http-cache');
// Exclude the numeric proxy endpoint itself; Chromium applies mapping before
// handling IP literals too. WFP still permits only this session's proxy port.
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
app.commandLine.appendSwitch('disable-features', 'DnsOverHttps,MediaRouter');
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-crash-reporter');

const isNetworkChild = process.argv.includes('--myneige-network-child');
let channel;
const send = value => (channel || process.stdout).write(`${value}\n`);

function tcp(host, port, denied) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('probe-timeout')); }, 3000);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); denied ? reject(new Error('unexpected-network-access')) : resolve(); });
    socket.once('error', error => {
      clearTimeout(timer); socket.destroy();
      const code = /^[A-Z_]{1,30}$/.test(error.code || '') ? error.code : 'OTHER';
      if (!isNetworkChild) send(`BROWSER_PROBE TCP_RESULT ${code}`);
      denied && error.code === 'EACCES' ? resolve() : reject(new Error('unexpected-probe-error'));
    });
  });
}
function udp(port, ipv6 = false) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(ipv6 ? 'udp6' : 'udp4');
    const timer = setTimeout(() => { socket.close(); reject(new Error('udp-probe-timeout')); }, 3000);
    socket.send(Buffer.from('MyNEIGE probe'), port, ipv6 ? '::1' : '127.0.0.1', error => {
      clearTimeout(timer); socket.close();
      if (!isNetworkChild) send(`BROWSER_PROBE UDP_RESULT ${error && /^[A-Z_]{1,30}$/.test(error.code || '') ? error.code : 'NO_ERROR'}`);
      // Unconnected UDP may report successful submission even when WFP drops it.
      // The native supervisor separately proves that its positively tested receivers got no datagram.
      !error || error.code === 'EACCES' ? resolve() : reject(new Error('udp-probe-error'));
    });
  });
}
async function quarantineTests(v4, v6) {
  if (!isNetworkChild) send('BROWSER_STAGE TEST_TCP4');
  if (!isNetworkChild) send('BROWSER_STAGE TEST_TCP6');
  if (!isNetworkChild) send('BROWSER_STAGE TEST_UDP');
  await Promise.all([tcp('127.0.0.1', v4, true), tcp('::1', v6, true), udp(v4), udp(v6, true)]);
}

if (isNetworkChild) {
  // Traiter la sonde enfant immediatement, sans charger les modules applicatifs.
  const offset = process.argv.indexOf('--myneige-network-child');
  quarantineTests(Number(process.argv[offset + 1]), Number(process.argv[offset + 2]))
    .then(() => { send('CHILD_BLOCKED'); app.exit(0); })
    .catch(() => app.exit(1));
  return;
}

const { BrowserWindow, ipcMain, session, Menu, dialog, net: electronNet, shell, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { START_URL, allowedURL, validateCredentials } = require('./policy');
const { CasPrefill, registerCasIPC } = require('./cas-prefill');
const { NativeVault } = require('./native-vault');
const { createVpnProfile, registerProfileIPC } = require('./vpn-profile');
const { APP_ICON } = require('./app-icon');
const { helpMenu } = require('./about');
const { navigationFor } = require('./navigation');
const { createSnowController, registerSnowFormIPC, registerSnowProtectedIPC } = require('./snow');
const { networkErrors, networkError, requestMetadata } = require('./network-diagnostics');
const { createSessionLifecycle } = require('./session-lifecycle');
const metadata = require('../../package.json');

Menu.setApplicationMenu(null);
let form, webSession, remote, proxyPort, proxySecret, authPending = false, stopping = false, testMode = false, installMode = 'dev';
const formPath = path.join(__dirname, '../renderer/index.html');
const formURL = pathToFileURL(formPath).href;
let vpnReady = false, downloads, downloadsWindow, sessionLifecycle, updates, updateToast, formSession;
let sshTerminal, snow;
function refreshProtectedMenus() {
  for (const win of BrowserWindow.getAllWindows()) navigationFor(win)?.refresh();
}
let vault, profile, vaultBusy = false, vaultEpoch = 0, rememberPending, rememberTimer;
let vaultStatusInFlight, lastVaultStatus, lastVaultStatusAt = 0;
function invalidateVaultStatus() { lastVaultStatus = undefined; lastVaultStatusAt = 0; }
function clearRemember() {
  clearTimeout(rememberTimer); rememberTimer = undefined;
  rememberPending?.user.fill(0); rememberPending?.password.fill(0); rememberPending = undefined;
}
function vaultState(value) { if (form && !form.isDestroyed()) form.webContents.send('myneige:vault-state', value); }
async function vaultStatus(message, { fresh = false } = {}) {
  if (!vault) return { saved: false, hello: false, available: false };
  if (!fresh && !message && vaultStatusInFlight) return vaultStatusInFlight;
  if (!fresh && !message && lastVaultStatus && (Date.now() - lastVaultStatusAt < 5000)) {
    vaultState(lastVaultStatus);
    return lastVaultStatus;
  }
  const promise = (async () => {
    try {
      const base = { ...await vault.status(), available: true };
      lastVaultStatus = base; lastVaultStatusAt = Date.now();
      const status = message ? { ...base, message } : base;
      vaultState(status);
      return status;
    } catch {
      invalidateVaultStatus();
      const status = { saved: false, hello: false, available: false, message: 'UNAVAILABLE' };
      vaultState(status);
      return status;
    }
  })();
  if (!message) {
    vaultStatusInFlight = promise;
    promise.finally(() => { if (vaultStatusInFlight === promise) vaultStatusInFlight = undefined; });
  }
  return promise;
}
const prefillOwners = new WeakMap();
const casPrefill = new CasPrefill({ ready: () => vpnReady && !stopping, report: status => {
  send(`UI_CAS_PREFILL ${status}`);
  if (status === 'PREFILLED') state('CAS_PREFILLED');
  else state('CAS_MANUAL');
} });
function diagnostic(error) {
  const kind = ['Error', 'TypeError', 'ReferenceError', 'RangeError'].includes(error?.name) ? error.name : 'OTHER';
  const location = String(error?.stack || '').match(/index\.js:(\d+):(\d+)/);
  const code = networkErrors.has(error?.code) || ['ENOENT', 'EACCES', 'EPERM', 'EBUSY'].includes(error?.code) ? error.code : 'OTHER';
  send(`BROWSER_DIAGNOSTIC kind=${kind} line=${location?.[1] || 0} code=${code}`);
  // This branch is reachable only in the credential-free local integration test.
  if (testMode) send(`BROWSER_DIAGNOSTIC reason=${String(error?.message || '').replace(/[\r\n]/g, ' ').slice(0, 110)}`);
}
send('BROWSER_STAGE ENTRY');
function state(value) { if (form && !form.isDestroyed()) form.webContents.send('myneige:state', value); }
function trusted(event) {
  return form && event.sender === form.webContents && event.senderFrame === form.webContents.mainFrame && event.senderFrame.url === formURL;
}
async function testChild(v4, v6) {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--myneige-network-child', String(v4), String(v6)], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    let output = '';
    child.stdout.on('data', part => { output += part.toString(); if (output.length > 4096) child.kill(); });
    child.once('exit', code => code === 0 && output.includes('CHILD_BLOCKED') ? resolve() : reject(new Error('child-quarantine-failed')));
    child.once('error', () => reject(new Error('child-launch-failed')));
    setTimeout(() => { if (child.exitCode === null) { child.kill(); reject(new Error('child-timeout')); } }, 15000).unref();
  });
}
const pipeArgument = process.argv.find(value => value.startsWith('--myneige-pipe='));
if (!pipeArgument || !/^\\\\\.\\pipe\\MyNEIGE-[a-f0-9]{32}$/.test(pipeArgument.slice('--myneige-pipe='.length))) app.exit(1);
channel = net.createConnection({ path: pipeArgument.slice('--myneige-pipe='.length) });
channel.on('error', () => shutdown());
const lines = readline.createInterface({ input: channel, crlfDelay: Infinity });
let sequence = Promise.resolve();
lines.on('line', line => { sequence = sequence.then(() => control(line)).catch(error => { diagnostic(error); send('UI_ERROR INITIALIZATION'); shutdown(true); }); });
lines.on('close', () => { send('BROWSER_STAGE CONTROL_EOF'); state('BLOCKED'); shutdown(); });
async function control(line) {
  const parts = line.split(' ');
  if (parts[0] === 'BOOT' && (parts.length === 4 || parts.length === 5) && !form) {
    send('BROWSER_STAGE BOOT');
    const v4 = Number(parts[1]), v6 = Number(parts[2]);
    if (![v4, v6].every(port => Number.isInteger(port) && port > 0 && port <= 65535)) throw new Error('ports');
    testMode = parts[3] === 'test';
    installMode = ['installed', 'portable', 'dev'].includes(parts[4]) ? parts[4] : 'dev';
    vault = new NativeVault(path.resolve(__dirname, '../../../myneige-vault.exe'));
    profile = createVpnProfile({ helper: vault, send, unavailable: () => stopping,
      invalidate: () => { ++vaultEpoch; clearRemember(); casPrefill.clear(); vault.cancelActive(); sshTerminal?.invalidate(); },
      notify: value => {
        if (!form || form.isDestroyed()) return;
        form.webContents.send('myneige:profile-state', value);
        authPending = value.ready;
        if (!value.locked) state(value.ready ? 'AUTH_REQUIRED' : 'PROFILE_REQUIRED');
      } });
    registerProfileIPC(ipcMain, { trusted, profile, selectFile: async () => {
      const result = await dialog.showOpenDialog(form, { title: 'Importer votre profil VPN personnel',
        properties: ['openFile', 'dontAddToRecent'], filters: [{ name: 'Profil OpenVPN', extensions: ['ovpn'] }] });
      return result.canceled ? undefined : result.filePaths[0];
    } });
    // Executer les sondes de quarantaine, la sonde enfant et le statut du coffre en parallele d'app.whenReady().
    const readyPromise = app.whenReady();
    const quarantinePromise = quarantineTests(v4, v6);
    const childPromise = testChild(v4, v6);
    quarantinePromise.catch(() => {});
    childPromise.catch(() => {});
    const initialVaultPromise = vaultStatus();
    await readyPromise;
    send('BROWSER_STAGE APP_READY');
    if (!testMode) {
      const { clearPendingInstall } = require('./updates');
      void clearPendingInstall(path.resolve(app.getPath('userData'), '../../updates'));
    }
    snow = createSnowController({
      preferenceFile: testMode ? undefined : path.resolve(app.getPath('userData'), '../../snow-preferences.json')
    });
    registerSnowFormIPC(ipcMain, { trusted, snow });
    registerSnowProtectedIPC(ipcMain, snow);
    const localSession = session.fromPartition(`form-${Date.now()}`, { cache: false });
    formSession = localSession;
    localSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));
    form = new BrowserWindow({ title: 'MyNEIGE · Version Alpha', icon: APP_ICON, width: 520, height: 720, minWidth: 420, minHeight: 540, show: false,
      webPreferences: { session: localSession, preload: path.join(__dirname, '../preload/form.js'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true } });
    send('BROWSER_STAGE FORM_CREATED');
    const formMenuTemplate = [];
    const formViewMenu = snow.viewMenu();
    if (formViewMenu) formMenuTemplate.push(formViewMenu);
    formMenuTemplate.push(helpMenu(form, undefined, { checkUpdates: manualUpdateCheck }));
    const formMenu = Menu.buildFromTemplate(formMenuTemplate);
    snow.bindMenu(form, formMenu);
    snow.attachForm(form);
    form.setMenu(formMenu);
    form.setMenuBarVisibility(true);
    form.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    form.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    form.webContents.on('will-navigate', event => event.preventDefault());
    form.on('closed', () => { form = null; if (!stopping) { send('UI_STOP'); shutdown(); } });
    const formLoadedPromise = form.loadFile(formPath);
    sessionLifecycle = createSessionLifecycle({ BrowserWindow, ipcMain, localSession, ready: () => vpnReady && !stopping,
      send, stop: () => { send('UI_STOP'); shutdown(); }, expired: expireSession,
      extended: () => state('SESSION_EXTENDED'), show: !testMode });
    await Promise.all([quarantinePromise, childPromise, formLoadedPromise]);
    send('BROWSER_STAGE NETWORK_BLOCKED');
    send('BROWSER_STAGE CHILD_BLOCKED');
    send('BROWSER_STAGE FORM_FILE_LOADED');
    if (testMode) {
      await initialVaultPromise;
      // A hidden compositor may refuse screenshots; sandbox and network probes
      // below remain mandatory regardless of this optional visual artifact.
      try {
        fs.mkdirSync(app.getPath('userData'), { recursive: true });
        fs.writeFileSync(path.join(app.getPath('userData'), 'form-preview.png'), (await form.webContents.capturePage()).toPNG());
      } catch { send('BROWSER_STAGE SCREENSHOT_UNAVAILABLE'); }
    } else if (form && !form.isDestroyed()) {
      form.show();
    }
    send('BROWSER_STAGE FORM_LOADED');
    send('UI_NETWORK_BLOCKED');
  } else if (parts[0] === 'TEST_PROXY' && parts.length === 2 && form) {
    await tcp('127.0.0.1', Number(parts[1]), false);
    if (await form.webContents.executeJavaScript('typeof require !== "undefined" || typeof process !== "undefined" || typeof window.myneige?.connect !== "function"')) throw new Error('sandbox');
    send('UI_READY');
  } else if (parts[0] === 'TEST_NAV_PROXY' && parts.length === 3 && form && testMode) {
    proxyPort = Number(parts[1]); proxySecret = parts[2];
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535 || !/^[a-f0-9]{64}$/.test(proxySecret)) throw new Error('proxy');
    try {
      await openProtectedSession();
      throw new Error('unexpected-local-proxy-success');
    } catch (error) {
      if (!['ERR_CONNECTION_CLOSED', 'ERR_CONNECTION_RESET', 'ERR_EMPTY_RESPONSE', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED'].includes(error.code)) throw error;
    }
    send('UI_NAV_PROXY_DONE');
  } else if (line === 'TEST_CAS_PREFILL' && form && testMode) {
    await require('./cas-prefill-test').run({ session, protectedWindow, CasPrefill });
    send('UI_CAS_TEST_DONE');
  } else if (line === 'TEST_VAULT' && form && testMode) {
    const result = await form.webContents.executeJavaScript('window.myneige.vaultStatus()');
    if (!result.available || typeof result.saved !== 'boolean' || typeof result.hello !== 'boolean' || 'password' in result || 'username' in result) throw new Error('Native vault status integration failed');
    send('UI_VAULT_TEST_DONE');
  } else if (line === 'TEST_BROWSER_FEATURES' && form && testMode) {
    // La fixture possède sa propre fenêtre et son IPC ; libérer ceux du test proxy précédent.
    downloadsWindow?.dispose(); downloads?.dispose(); downloadsWindow = undefined; downloads = undefined;
    const { createProtectedWindow } = require('./protected-window');
    await require('./browser-features-test').run({ session, CasPrefill, directory: path.join(app.getPath('userData'), 'download-fixtures'),
      protectedWindow: (browserSession, prefiller, fixtureDownloads, ready, openExternal) => createProtectedWindow({ BrowserWindow,
        session: browserSession, prefiller, owners: prefillOwners, downloads: fixtureDownloads, ready, openExternal, show: false }) });
    send('UI_BROWSER_FEATURES_DONE');
  } else if (line === 'TEST_SSH_RUNTIME' && form && testMode) {
    // Vérifie les dépendances copiées et leur chargement sous WFP, sans serveur ni identifiants.
    const client = new (require('ssh2').Client)();
    const crypto = require('ssh2/lib/protocol/crypto');
    await crypto.init;
    if (crypto.bindingAvailable) throw new Error('Unexpected native SSH addon');
    client.destroy();
    const terminal = new BrowserWindow({ show: false, webPreferences: { session: formSession,
      preload: path.join(__dirname, '../preload/ssh-terminal.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
    try {
      await terminal.loadFile(path.join(__dirname, '../renderer/ssh-terminal.html'));
      if (!await terminal.webContents.executeJavaScript('typeof Terminal === "function" && typeof FitAddon === "object" && typeof require === "undefined" && Boolean(document.querySelector(".xterm"))'))
        throw new Error('SSH terminal runtime unavailable');
    } finally { terminal.destroy(); }
    send('UI_SSH_RUNTIME_DONE');
  } else if (line === 'TEST_SESSION_WARNING' && form && testMode) {
    for (const window of BrowserWindow.getAllWindows()) if (window !== form) window.destroy();
    webSession = session.fromPartition(`session-test-${Date.now()}`, { cache: false });
    webSession.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
    vpnReady = true;
    remote = protectedWindow(); protectedWindow();
    await sessionLifecycle.warning(300);
    const notice = BrowserWindow.getAllWindows().find(window => window.getTitle() === 'MyNEIGE · Fin de session');
    if (!notice) throw new Error('Session warning missing');
    await notice.webContents.executeJavaScript('document.getElementById("extend").click()');
  } else if (line === 'TEST_SESSION_EXTENDED' && form && testMode) {
    if (!vpnReady || remote.isDestroyed() || BrowserWindow.getAllWindows().length !== 3)
      throw new Error('Session renewal interrupted protected windows');
    send('UI_SESSION_RENEWAL_DONE');
  } else if (line === 'TEST_SESSION_EXPIRED' && form && testMode) {
    if (vpnReady || BrowserWindow.getAllWindows().length !== 1 ||
        !await form.webContents.executeJavaScript('document.querySelector("main").hidden && !document.getElementById("session-ended").hidden'))
      throw new Error('Session expiry did not retain only the local screen');
    send('UI_SESSION_EXPIRY_DONE');
  } else if (parts[0] === 'SESSION_WARNING' && parts.length === 2 && /^[0-9]{1,3}$/.test(parts[1]) && sessionLifecycle) {
    // Le chargement de l'avertissement ne retarde jamais une trame d'arrêt.
    void sessionLifecycle.warning(Number(parts[1])).catch(error => { diagnostic(error); shutdown(true); });
  } else if (line === 'SESSION_EXTENDED' && sessionLifecycle) {
    sessionLifecycle.extended();
  } else if (line === 'SESSION_EXPIRED' && sessionLifecycle) {
    await sessionLifecycle.expire();
  } else if (line === 'PROFILE_REQUIRED' && form) {
    void profile.load().catch(() => { state('PROFILE_REQUIRED'); });
  } else if (['PROFILE_ACCEPTED', 'PROFILE_REJECTED', 'PROFILE_CLEARED'].includes(parts[0])) {
    profile.reply(parts);
  } else if (parts[0] === 'PROFILE_LOCKED' && parts.length === 2) {
    if (!profile.status().locked) throw new Error('profile-lock');
  } else if (line === 'AUTH_REQUIRED' && form) {
    if (profile?.status().locked) state('CONNECTING');
    else { authPending = true; state('AUTH_REQUIRED'); }
    void vaultStatus();
  } else if (parts[0] === 'STATE' && parts.length === 2 && ['BLOCKED', 'ERROR', 'CONNECTING', 'NETWORK_PAUSED', 'READY'].includes(parts[1])) {
    if (parts[1] === 'BLOCKED' || parts[1] === 'ERROR') {
      vpnReady = false; stopSsh(); stopUpdates(); casPrefill.clear(); clearRemember(); downloads?.stop();
      refreshProtectedMenus();
    }
    state(parts[1]);
    if (parts[1] === 'BLOCKED' && remote && !remote.isDestroyed()) remote.destroy();
  } else if (parts[0] === 'CONNECT_FAILED' && parts.length === 2 &&
             ['AUTH_FAILED', 'NETWORK_UNREACHABLE', 'TLS_ERROR', 'TIMEOUT', 'TUNNEL_FAILED'].includes(parts[1]) && form) {
    vpnReady = false; proxySecret = undefined; authPending = true;
    casPrefill.clear(); clearRemember();
    refreshProtectedMenus();
    void vaultStatus();
    state(`CONNECT_FAILED:${parts[1]}`);
    if (!testMode && !form.isDestroyed()) { if (form.isMinimized()) form.restore(); form.show(); form.focus(); }
  } else if (parts[0] === 'VPN_SUSPENDED' && parts.length === 2 &&
             ['TUNNEL_LOST', 'NETWORK_LOST', 'IDENTITY_CHANGED'].includes(parts[1]) && form) {
    // Perte réelle du tunnel : verrouillage fail-closed côté WFP déjà actif.
    // On conserve les fenêtres universitaires et l'historique SSH en mémoire pour la reconnexion.
    vpnReady = false; proxySecret = undefined; authPending = true;
    casPrefill.clear(); clearRemember();
    stopUpdates();
    downloads?.suspend();
    sshTerminal?.suspend();
    refreshProtectedMenus();
    if (webSession) void webSession.closeAllConnections().catch(() => {});
    void vaultStatus();
    state(`VPN_SUSPENDED:${parts[1]}`);
    if (!testMode && !form.isDestroyed()) { if (form.isMinimized()) form.restore(); form.show(); form.focus(); }
  } else if (parts[0] === 'FATAL_ERROR' && parts.length === 2 &&
             ['TAP_FAILED', 'FIREWALL_FAILED', 'OPENVPN_FAILED', 'INTERNAL_ERROR'].includes(parts[1]) && form) {
    await showFatalLocalScreen(parts[1]);
  } else if ((parts[0] === 'VPN_READY' || parts[0] === 'VPN_RECONNECTED') && parts.length === 3 && form &&
             (parts[0] === 'VPN_RECONNECTED' || !proxySecret)) {
    proxyPort = Number(parts[1]); proxySecret = parts[2];
    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535 || !/^[a-f0-9]{64}$/.test(proxySecret)) throw new Error('proxy');
    vpnReady = true; authPending = false;
    if (!testMode) {
      try { stopUpdates(); startUpdates(parts[0] === 'VPN_READY'); }
      catch { stopUpdates(); } // Le contrôle facultatif ne doit pas arrêter la connexion.
    }
    if (rememberPending) {
      const credentials = { username: rememberPending.user.toString('utf8'), password: rememberPending.password.toString('utf8') };
      const fingerprint = profile.fingerprint();
      clearRemember();
      // Sauvegarder dans le coffre en parallele de l'ouverture de la fenetre protegee.
      void (async () => {
        try { await vault.save(credentials, fingerprint); invalidateVaultStatus(); await vaultStatus('SAVED', { fresh: true }); }
        catch { vaultState({ message: 'SAVE_FAILED' }); }
        finally { credentials.username = ''; credentials.password = ''; }
      })();
    }
    if (parts[0] === 'VPN_RECONNECTED' && webSession) {
      await configureWebSessionProxy();
      sshTerminal?.resume();
      if (!remote || remote.isDestroyed()) {
        remote = protectedWindow();
        attachMainFrameFailureDiagnostic(remote);
        await loadInitialPageSafe(remote);
      }
      refreshProtectedMenus();
      state('RECONNECTED');
    } else {
      await openProtectedSession();
      state(casPrefill.completed ? 'CAS_PREFILLED' : 'READY');
    }
  } else { throw new Error('control-frame'); }
}
function submitCredentials(credentials) {
  authPending = false;
  casPrefill.capture(credentials);
  const user = Buffer.from(credentials.username, 'utf8'), password = Buffer.from(credentials.password, 'utf8');
  send(`UI_CREDENTIALS ${user.toString('hex')} ${password.toString('hex')}`);
  user.fill(0); password.fill(0); credentials.username = ''; credentials.password = '';
  state('CONNECTING');
  return true;
}
ipcMain.handle('myneige:connect', (event, credentials, remember = false) => {
  if (!trusted(event) || !authPending || vaultBusy || typeof remember !== 'boolean' || !validateCredentials(credentials)) throw new Error('Soumission refusée.');
  if (!profile.status().locked) profile.start();
  clearRemember();
  if (remember) {
    rememberPending = { user: Buffer.from(credentials.username), password: Buffer.from(credentials.password) };
    rememberTimer = setTimeout(clearRemember, 180000); rememberTimer.unref();
  }
  return submitCredentials(credentials);
});
ipcMain.handle('myneige:vault-status', event => { if (!trusted(event)) throw new Error('Action refusée.'); return vaultStatus(undefined, { fresh: testMode }); });
ipcMain.handle('myneige:vault-unlock', async event => {
  if (!trusted(event) || !authPending || vaultBusy || stopping) throw new Error('Action refusée.');
  vaultBusy = true; const epoch = vaultEpoch;
  try {
    const bytes = form.getNativeWindowHandle();
    const handle = bytes.length === 8 ? bytes.readBigUInt64LE() : BigInt(bytes.readUInt32LE());
    const credentials = await vault.unlock(handle, profile.fingerprint());
    if (!credentials) return { connected: false, message: 'DENIED' };
    try {
      if (epoch !== vaultEpoch || stopping || !trusted(event) || !authPending) return { connected: false, message: 'DENIED' };
      vaultBusy = false; if (!profile.status().locked) profile.start(); submitCredentials(credentials); return { connected: true };
    } finally { credentials.username = ''; credentials.password = ''; }
  } catch { return { connected: false, message: 'UNAVAILABLE' }; }
  finally { vaultBusy = false; }
});
ipcMain.handle('myneige:vault-forget', async event => {
  if (!trusted(event) || stopping) throw new Error('Action refusée.');
  ++vaultEpoch; clearRemember(); casPrefill.clear(); vault.cancelActive();
  sshTerminal?.invalidate();
  try { await vault.forget(); invalidateVaultStatus(); return await vaultStatus('DELETED', { fresh: true }); }
  catch { vaultState({ message: 'DELETE_FAILED' }); return { message: 'DELETE_FAILED' }; }
});
ipcMain.on('myneige:disconnect', event => { if (trusted(event)) { send('UI_STOP'); shutdown(); } });
registerCasIPC(ipcMain, prefillOwners);
app.on('login', (event, _contents, _details, info, callback) => {
  event.preventDefault();
  if (info.isProxy && info.host === '127.0.0.1' && info.port === proxyPort && proxySecret) {
    send('UI_PROXY_AUTH MATCHED'); callback('myneige', proxySecret);
  }
  else callback();
});
async function configureWebSessionProxy() {
  await webSession.setProxy({ mode: 'fixed_servers', proxyRules: `http=127.0.0.1:${proxyPort};https=127.0.0.1:${proxyPort}`, proxyBypassRules: '<-loopback>' });
  const resolvedProxies = await Promise.all([START_URL, 'https://cas.univ-avignon.fr/', 'https://127.0.0.1/'].map(url => webSession.resolveProxy(url)));
  if (resolvedProxies.some(value => value !== `PROXY 127.0.0.1:${proxyPort}`)) throw new Error('proxy-fallback');
  await webSession.closeAllConnections();
}
function attachMainFrameFailureDiagnostic(window) {
  window.webContents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    if (mainFrame) send(`UI_NET_ERROR ${networkError(description)} code=${Number.isInteger(code) ? code : 0}`);
  });
}
async function loadInitialPageSafe(window) {
  try {
    await window.loadURL(START_URL);
  } catch (error) {
    if (testMode) throw error;
    // Une erreur réseau transitoire lors du premier chargement ne doit pas tuer la session VPN :
    // l'utilisateur peut recharger la page depuis la barre Navigation ou F5.
    send(`UI_NET_ERROR ${networkError(error?.code || error?.message)}`);
  }
}
async function openProtectedSession() {
  const { createDownloads } = require('./downloads');
  const { createDownloadsWindow } = require('./downloads-window');
  const { protectRequests } = require('./session-policy');
  webSession = session.fromPartition(`navigation-${Date.now()}`, { cache: false });
  webSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  webSession.setPermissionCheckHandler(() => false);
  downloads = createDownloads({ session: webSession, ready: () => vpnReady && !stopping,
    directory: app.getPath('downloads'), show: () => downloadsWindow.show(), report: status => send(`UI_DOWNLOAD ${status}`) });
  downloadsWindow = createDownloadsWindow({ BrowserWindow, ipcMain, localSession: formSession, downloads, show: !testMode });
  protectRequests(webSession, host => send(`UI_DOMAIN ${host}`), metadata => send(`UI_REQUEST_BLOCKED ${metadata}`));
  const requestErrors = new Set();
  webSession.webRequest.onCompleted(details => {
    if (details.resourceType === 'mainFrame' && allowedURL(details.url)) send(`UI_PAGE ${new URL(details.url).hostname} ${details.statusCode}`);
  });
  webSession.webRequest.onErrorOccurred(details => {
    const error = networkError(details.error), metadata = requestMetadata(details);
    const key = metadata && `${metadata} ${error}`;
    if (key && requestErrors.size < 64 && !requestErrors.has(key)) {
      requestErrors.add(key); send(`UI_REQUEST_ERROR ${key}`);
    }
    if (details.resourceType === 'mainFrame') send(`UI_NET_ERROR ${error}`);
  });
  await configureWebSessionProxy();
  remote = protectedWindow();
  attachMainFrameFailureDiagnostic(remote);
  await loadInitialPageSafe(remote);
}
function protectedWindow(browserSession = webSession, prefiller = casPrefill) {
  const { createProtectedWindow } = require('./protected-window');
  return createProtectedWindow({ BrowserWindow, session: browserSession, prefiller, owners: prefillOwners, show: !testMode,
    downloads: browserSession === webSession ? downloads : undefined, ready: () => (testMode || vpnReady) && !stopping,
    mailReport: metadata => send(`UI_MAIL_SSO ${metadata}`), checkUpdates: manualUpdateCheck, snow,
    onRenderGone: reason => send(`BROWSER_DIAGNOSTIC kind=RENDER_GONE code=${/^[a-zA-Z0-9_-]{1,32}$/.test(reason) ? reason : 'OTHER'}`),
    openSsh: !testMode && browserSession === webSession ? openPedagoTerminal : undefined });
}
async function openPedagoTerminal(parent) {
  if (!vpnReady || stopping || testMode) return;
  const { createSshWindow } = require('./ssh-window');
  sshTerminal ??= createSshWindow({ BrowserWindow, ipcMain, dialog, localSession: formSession,
    vault: new NativeVault(vault.executable), fingerprint: () => profile.fingerprint(),
    ready: () => vpnReady && !stopping,
    proxy: () => ({ port: proxyPort, secret: proxySecret }),
    knownHostFile: path.resolve(app.getPath('userData'), '../../ssh-known-host.json') });
  await sshTerminal.open(parent);
}
function stopSsh() { sshTerminal?.dispose(); sshTerminal = undefined; }
function ensureUpdateToast() {
  const { createUpdateToast } = require('./update-toast');
  updateToast ??= createUpdateToast({ BrowserWindow, ipcMain, screen, dialog, localSession: formSession,
    action: choice => updates?.action(choice) ?? { ok: false }, show: !testMode });
  return updateToast;
}
async function manualUpdateCheck() {
  if (stopping || !form || form.isDestroyed()) return;
  const { UPDATE_CHECK_ENABLED } = require('./updates');
  const toast = ensureUpdateToast();
  if (!UPDATE_CHECK_ENABLED) { await toast.status('coming'); return; }
  if (!vpnReady) { await toast.status('unavailable'); return; }
  try {
    if (!updates) startUpdates(false);
    const result = await updates.check({ manual: true });
    if (['current', 'error'].includes(result.status)) await toast.status(result.status);
  } catch { await toast.status('error'); }
}
function startUpdates(automatic = true) {
  const { createUpdateService, createUpdateTransport, UPDATE_CHECK_ENABLED } = require('./updates');
  if (!UPDATE_CHECK_ENABLED) return;
  if (updates) return;
  const transport = createUpdateTransport({ net: electronNet,
    session: session.fromPartition(`updates-${Date.now()}`, { cache: false }),
    port: proxyPort, secret: proxySecret, ready: () => vpnReady && !stopping });
  const appDataDir = path.resolve(app.getPath('userData'), '../..');
  const toast = ensureUpdateToast();
  updates = createUpdateService({ installed: metadata, installMode, transport,
    // Le superviseur place userData dans MyNEIGE/browser-data/<session>.
    preferenceFile: path.join(appDataDir, 'update-preferences.json'),
    updatesDir: path.join(appDataDir, 'updates'),
    openExternal: url => shell.openExternal(url),
    revealFile: filePath => shell.showItemInFolder(filePath),
    requestInstallAndExit: () => { send('UI_STOP'); shutdown(); },
    notify: value => toast.update(value),
    onProgress: value => toast.update(value) });
  if (automatic) void updates.check();
}
function stopUpdates() { updates?.stop(); updates = undefined; updateToast?.dispose(); updateToast = undefined; }
async function expireSession() {
  vpnReady = false; authPending = false; proxySecret = undefined;
  stopUpdates();
  stopSsh();
  ++vaultEpoch; clearRemember(); profile?.stop(); vault?.stop(); casPrefill.clear(); downloads?.stop();
  downloadsWindow?.dispose();
  // Le formulaire n'utilise qu'une session locale interdisant le réseau.
  // Détruire aussi les pop-ups et les PDF, pas seulement la fenêtre principale.
  for (const window of BrowserWindow.getAllWindows()) if (window !== form) window.destroy();
  if (form && !form.isDestroyed()) {
    state('SESSION_EXPIRED');
    if (form.isMinimized()) form.restore();
    if (!testMode) { form.show(); form.focus(); }
  }
  if (webSession) {
    await webSession.closeAllConnections();
    await webSession.clearStorageData();
  }
}
async function showFatalLocalScreen(code) {
  vpnReady = false; authPending = false; proxySecret = undefined;
  sessionLifecycle?.dispose();
  stopUpdates();
  stopSsh();
  ++vaultEpoch; clearRemember(); profile?.stop(); vault?.stop(); casPrefill.clear(); downloads?.stop();
  downloadsWindow?.dispose();
  for (const window of BrowserWindow.getAllWindows()) if (window !== form) window.destroy();
  if (form && !form.isDestroyed()) {
    state(`FATAL_ERROR:${code}`);
    if (form.isMinimized()) form.restore();
    if (!testMode) { form.show(); form.focus(); }
  }
  if (webSession) {
    await webSession.closeAllConnections().catch(() => {});
    await webSession.clearStorageData().catch(() => {});
  }
}
function shutdown(failed = false) {
  if (stopping) return;
  stopping = true; authPending = false; proxySecret = undefined;
  sessionLifecycle?.dispose();
  stopUpdates();
  stopSsh();
  ++vaultEpoch; clearRemember(); profile?.stop(); vault?.stop();
  vpnReady = false; casPrefill.clear();
  downloads?.stop();
  downloadsWindow?.dispose();
  for (const window of BrowserWindow.getAllWindows()) window.destroy();
  if (webSession) webSession.closeAllConnections().finally(() => app.exit(failed ? 1 : 0)); else app.exit(failed ? 1 : 0);
}
app.on('window-all-closed', () => { if (!stopping) { send('UI_STOP'); shutdown(); } });
process.on('uncaughtException', error => { diagnostic(error); send('UI_ERROR UNEXPECTED'); shutdown(true); });
process.on('unhandledRejection', error => {
  diagnostic(error);
  if (!form || testMode) { send('UI_ERROR UNEXPECTED'); shutdown(true); }
});
