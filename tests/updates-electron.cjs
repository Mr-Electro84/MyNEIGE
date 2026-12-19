'use strict';
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const tcp = require('node:net');
const { app, session, BrowserWindow, ipcMain, net, screen, Menu } = require('electron');
const {
  RELEASES_URL,
  PENDING_INSTALL_FILE,
  createUpdateTransport,
  createUpdateService
} = require('../src/main/updates');
const { createUpdateToast } = require('../src/main/update-toast');
const { helpMenu } = require('../src/main/about');
const { installNavigation } = require('../src/main/navigation');

app.enableSandbox();
app.setPath('userData', path.resolve(__dirname, '../.local/updates-data'));
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const timer = setTimeout(() => { console.error('UPDATES_TEST timeout'); app.exit(1); }, 30000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 150; i++) { if (await predicate()) return; await pause(20); }
  throw new Error('Événement attendu absent');
}
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

app.whenReady().then(async () => {
  const installerBytes = Buffer.alloc(128 * 1024, 0x4d);
  const installerSha256 = crypto.createHash('sha256').update(installerBytes).digest('hex');
  const manifest = {
    schema: 1,
    version: '1.0.2-alpha.1',
    revision: 2,
    releaseUrl: 'https://github.com/Mr-Electro84/MyNEIGE/releases/tag/v1.0.2-alpha.1',
    installer: {
      url: 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.0.2-alpha.1/MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe',
      sha256: installerSha256
    },
    portable: {
      url: 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.0.2-alpha.1/MyNEIGE-1.0.2-alpha.1-win-x64-portable.zip'
    }
  };
  const allowedProxyHosts = new Set([
    'raw.githubusercontent.com:443',
    'github.com:443',
    'release-assets.githubusercontent.com:443'
  ]);

  let mode = 'normal', downloadMode = 'normal', ready = true, authenticated = 0, requestCount = 0;
  const secret = 'a'.repeat(64), seenHosts = [];

  const server = https.createServer({
    key: fs.readFileSync(path.join(__dirname, 'fixtures/mail-sso-key.pem')),
    cert: fs.readFileSync(path.join(__dirname, 'fixtures/mail-sso-cert.pem'))
  }, (request, response) => {
    assert.equal(request.headers.cookie, undefined);
    const host = String(request.headers.host || '').split(':')[0];
    seenHosts.push(host);

    if (host === 'raw.githubusercontent.com') {
      if (mode === 'timeout') return;
      if (mode === 'redirect') { response.writeHead(302, { Location: 'https://example.invalid/escape' }); response.end(); return; }
      if (mode === 'large') { response.end('x'.repeat(8193)); return; }
      if (mode === 'http-error') { response.writeHead(503); response.end(); return; }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(manifest));
      return;
    }

    if (host === 'github.com') {
      if (downloadMode === 'bad-redirect') {
        response.writeHead(302, { Location: 'https://evil.invalid/setup.exe' });
        response.end();
        return;
      }
      response.writeHead(302, {
        Location: 'https://release-assets.githubusercontent.com/github-production-release-asset/1/MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe'
      });
      response.end();
      return;
    }

    if (host === 'release-assets.githubusercontent.com') {
      const body = downloadMode === 'corrupt' ? Buffer.from('corrupt-installer') : installerBytes;
      response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length) });
      response.end(body);
      return;
    }

    response.writeHead(404);
    response.end();
  });
  await listen(server);

  const proxy = http.createServer();
  proxy.on('connect', (request, socket, head) => {
    requestCount++;
    assert(allowedProxyHosts.has(request.url), `Hôte proxy inattendu : ${request.url}`);
    if (request.headers['proxy-authorization'] !== `Basic ${Buffer.from(`myneige:${secret}`).toString('base64')}`) {
      socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      return;
    }
    authenticated++;
    const upstream = tcp.connect(server.address().port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  await listen(proxy);

  const network = session.fromPartition('updates-network-fixture', { cache: false });
  // Exception TLS limitée à cette session de test et aux seuls hôtes GitHub simulés.
  network.setCertificateVerifyProc((request, callback) => callback(
    ['raw.githubusercontent.com', 'github.com', 'release-assets.githubusercontent.com'].includes(request.hostname) ? 0 : -2));
  const transport = createUpdateTransport({
    net,
    session: network,
    port: proxy.address().port,
    secret,
    ready: () => ready,
    timeout: 5000,
    downloadTimeout: 5000
  });

  // 1. Contrôles transport métadonnées + blocage hôtes non autorisés
  assert.equal(JSON.parse(await transport.getMetadata()).revision, 2);
  assert(authenticated > 0);
  const before = requestCount;
  await assert.rejects(network.fetch('https://example.invalid/escape'));
  assert.equal(requestCount, before);
  for (const value of ['redirect', 'large', 'http-error', 'timeout']) {
    mode = value;
    await assert.rejects(transport.getMetadata());
  }
  mode = 'normal';

  const local = session.fromPartition('updates-local-fixture', { cache: false });
  local.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));
  const directory = path.resolve(__dirname, '../.local/updates');
  const updatesDir = path.join(directory, 'downloads');
  fs.rmSync(updatesDir, { recursive: true, force: true });
  fs.mkdirSync(directory, { recursive: true });
  const preferences = path.join(directory, 'preferences.json');
  fs.rmSync(preferences, { force: true });

  // 2. Mode installé (Option B) : téléchargement via redirection 302 CDN, rejet corruption & mauvaise redirection, puis SHA-256 OK et Fermer et installer
  const opened = [], revealed = [], alerts = [];
  let installExits = 0;
  let toast;
  const service = createUpdateService({
    installed: { version: '1.0.1-alpha.1', revision: 1 },
    installMode: 'installed',
    transport,
    preferenceFile: preferences,
    updatesDir,
    openExternal: async url => opened.push(url),
    revealFile: async filePath => revealed.push(filePath),
    requestInstallAndExit: async () => { installExits++; },
    notify: value => toast.update(value),
    onProgress: value => toast.update(value)
  });
  toast = createUpdateToast({
    BrowserWindow,
    ipcMain,
    screen,
    localSession: local,
    show: false,
    openExternal: async url => opened.push(url),
    dialog: { showMessageBox: async (_window, options) => { alerts.push(options.message); } },
    action: value => service.action(value)
  });

  await service.check();
  const window = BrowserWindow.getAllWindows()[0];
  assert(window);
  await until(() => window.webContents.executeJavaScript('document.getElementById("update-version").textContent.includes("1.0.2")'));
  assert.equal(await window.webContents.executeJavaScript('document.getElementById("update-download").textContent'), 'Télécharger la mise à jour');
  assert.equal(await window.webContents.executeJavaScript('typeof require'), 'undefined');
  assert.equal(await window.webContents.executeJavaScript('typeof window.myneige'), 'undefined');
  assert(await window.webContents.executeJavaScript('document.documentElement.scrollHeight <= innerHeight'), 'Toast tronqué');

  // Un contenu local étranger ne peut pas déclencher les actions du toast.
  const foreign = new BrowserWindow({
    show: false,
    webPreferences: {
      session: local,
      sandbox: true,
      preload: path.resolve(__dirname, '../src/preload/update-toast.js'),
      contextIsolation: true
    }
  });
  await foreign.loadFile(path.resolve(__dirname, '../src/renderer/update-toast.html'));
  assert.deepEqual(await foreign.webContents.executeJavaScript('window.myneigeUpdate.action("never")'), { ok: false });
  assert.deepEqual(await foreign.webContents.executeJavaScript('window.myneigeUpdate.action("install-now")'), { ok: false });
  foreign.destroy();

  window.showInactive();
  await pause(150);
  fs.writeFileSync(path.join(directory, 'toast.png'), (await window.webContents.capturePage()).toPNG());

  // 2a. Redirection vers domaine tiers refusée
  downloadMode = 'bad-redirect';
  await window.webContents.executeJavaScript('document.getElementById("update-download").click()');
  await until(() => window.webContents.executeJavaScript('document.getElementById("update-error").textContent.length > 0'));
  assert(await window.webContents.executeJavaScript('!document.getElementById("update-open-releases").hidden'));

  // 2b. Fichier corrompu refusé par SHA-256 et aucun .part résiduel
  downloadMode = 'corrupt';
  await window.webContents.executeJavaScript('document.getElementById("update-download").click()');
  await until(() => window.webContents.executeJavaScript('document.getElementById("update-error").textContent.includes("SHA-256")'));
  assert.equal(fs.readdirSync(updatesDir).length, 0);

  // 2c. Téléchargement réel avec redirection 302 -> CDN -> SHA-256 OK -> Prêt -> Fermer et installer
  downloadMode = 'normal';
  await window.webContents.executeJavaScript('document.getElementById("update-download").click()');
  await until(() => window.webContents.executeJavaScript('document.getElementById("update-title").textContent === "Mise à jour prête"'));
  assert(await window.webContents.executeJavaScript('!document.getElementById("update-ready-actions").hidden'));
  assert(await window.webContents.executeJavaScript('document.documentElement.scrollHeight <= innerHeight'), 'Toast prêt tronqué');
  fs.writeFileSync(path.join(directory, 'toast-ready.png'), (await window.webContents.capturePage()).toPNG());

  await window.webContents.executeJavaScript('document.getElementById("update-open-folder").click()');
  await until(() => revealed.length === 1);
  await window.webContents.executeJavaScript('document.getElementById("update-install-now").click()');
  await until(() => window.isDestroyed());
  assert.equal(installExits, 1);
  assert.equal(
    fs.readFileSync(path.join(updatesDir, PENDING_INSTALL_FILE), 'utf8'),
    `MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe\n${installerSha256}\n`
  );
  toast.dispose();
  service.stop();

  // 3. Mode portable (Option A) : bouton redirige vers GitHub Releases + refus définitif pointe vers GitHub Releases + menus
  const transport2 = createUpdateTransport({
    net,
    session: session.fromPartition('updates-network-fixture-2', { cache: false }),
    port: proxy.address().port,
    secret,
    ready: () => ready,
    timeout: 5000
  });
  const network2 = session.fromPartition('updates-network-fixture-2', { cache: false });
  network2.setCertificateVerifyProc((request, callback) => callback(request.hostname === 'raw.githubusercontent.com' ? 0 : -2));

  let toast2;
  const portableService = createUpdateService({
    installed: { version: '1.0.1-alpha.1', revision: 1 },
    installMode: 'portable',
    transport: transport2,
    preferenceFile: preferences,
    openExternal: async url => opened.push(url),
    notify: value => toast2.update(value)
  });
  toast2 = createUpdateToast({
    BrowserWindow,
    ipcMain,
    screen,
    localSession: local,
    show: false,
    openExternal: async url => opened.push(url),
    dialog: { showMessageBox: async (_window, options) => { alerts.push(options.message); } },
    action: value => portableService.action(value)
  });

  await portableService.check();
  const portableWin = BrowserWindow.getAllWindows()[0];
  await until(() => portableWin.webContents.executeJavaScript('document.getElementById("update-download").textContent === "Télécharger sur GitHub"'));
  await portableWin.webContents.executeJavaScript('document.getElementById("update-download").click()');
  await until(() => portableWin.isDestroyed());
  assert.deepEqual(opened, [manifest.releaseUrl]);

  // Refus définitif + contrôle manuel depuis les deux menus
  const host = new BrowserWindow({ show: false });
  let manualChecks = 0;
  const checkUpdates = async () => {
    manualChecks++;
    const result = await portableService.check({ manual: true });
    if (['current', 'error'].includes(result.status)) await toast2.status(result.status);
  };
  const formMenu = Menu.buildFromTemplate([helpMenu(host, undefined, { checkUpdates })]);
  assert.equal(formMenu.getMenuItemById('check-updates').label, 'Vérifier les mises à jour');
  formMenu.getMenuItemById('check-updates').click();
  await until(() => BrowserWindow.getAllWindows().some(w => w !== host));
  let manualToast = BrowserWindow.getAllWindows().find(w => w !== host);
  await until(() => manualToast.webContents.executeJavaScript('document.getElementById("update-version").textContent.includes("1.0.2")'));
  await manualToast.webContents.executeJavaScript('document.getElementById("update-never").click()');
  await until(() => manualToast.isDestroyed());
  assert.equal(alerts.length, 1);
  assert(alerts[0].includes(RELEASES_URL));
  assert.equal(JSON.parse(fs.readFileSync(preferences)).disabled, true);

  const navigation = installNavigation({ window: host, Menu, ready: () => true, checkUpdates });
  transport2.getMetadata = async () => JSON.stringify({ ...manifest, version: '1.0.1-alpha.1', revision: 1 });
  navigation.menu.getMenuItemById('check-updates').click();
  await until(() => BrowserWindow.getAllWindows().some(w => w !== host));
  manualToast = BrowserWindow.getAllWindows().find(w => w !== host);
  await until(() => manualToast.webContents.executeJavaScript('document.getElementById("update-title").textContent === "MyNEIGE est à jour"'));
  assert(await manualToast.webContents.executeJavaScript('document.getElementById("update-actions").hidden && !document.getElementById("update-close").hidden'));
  await manualToast.webContents.executeJavaScript('document.getElementById("update-close").click()');
  await until(() => manualToast.isDestroyed());
  assert.equal(manualChecks, 2);

  host.destroy();
  toast2.dispose();
  portableService.stop();
  ready = false;
  await assert.rejects(transport.getMetadata());
  server.close();
  proxy.close();
  assert(seenHosts.includes('raw.githubusercontent.com'));
  assert(seenHosts.includes('github.com'));
  assert(seenHosts.includes('release-assets.githubusercontent.com'));
  console.log('UPDATES_TEST passed proxy_auth=true no_local_dns=true github_cdn_redirect=true sha256=true installed_handoff=true portable_browser=true trusted_ipc=true manual_menu=true no_real_vpn=true');
}).then(() => { clearTimeout(timer); app.exit(0); }).catch(error => {
  clearTimeout(timer); console.error('UPDATES_TEST failed: ' + error.stack); app.exit(1);
});
