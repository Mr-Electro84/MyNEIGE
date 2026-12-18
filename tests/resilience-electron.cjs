'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { app, session, BrowserWindow, ipcMain } = require('electron');

app.enableSandbox();
app.disableHardwareAcceleration();
app.setPath('userData', path.resolve(__dirname, '../.local/resilience-electron-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
app.on('window-all-closed', () => {});

const timer = setTimeout(() => { console.error('RESILIENCE_ELECTRON_TEST timeout'); app.exit(1); }, 30000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check) {
  for (let i = 0; i < 100; ++i) { if (await check()) return; await pause(20); }
  throw new Error('État attendu absent');
}

app.whenReady().then(async () => {
  const local = session.fromPartition('resilience-electron-local', { cache: false });
  local.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));
  ipcMain.handle('myneige:vault-status', () => ({ available: true, saved: true, hello: true }));
  ipcMain.handle('myneige:profile-status', () => ({ available: true, present: true, ready: false, locked: true, busy: false }));
  let disconnects = 0;
  ipcMain.on('myneige:disconnect', () => { ++disconnects; });

  const form = new BrowserWindow({
    show: false, width: 520, height: 720,
    webPreferences: {
      session: local,
      preload: path.resolve(__dirname, '../src/preload/form.js'),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true
    }
  });
  await form.loadFile(path.resolve(__dirname, '../src/renderer/index.html'));
  const evalJs = code => form.webContents.executeJavaScript(code);
  const pushState = value => form.webContents.send('myneige:state', value);

  // 1. Échec initial récupérable (CONNECT_FAILED:AUTH_FAILED) : formulaire réactivé sans fermeture.
  pushState('CONNECT_FAILED:AUTH_FAILED');
  await until(async () => (await evalJs('document.getElementById("state").textContent')).includes('Identifiants refusés'));
  assert.equal(await evalJs('document.getElementById("auth-section").hidden'), false);
  assert.equal(await evalJs('document.getElementById("saved-connect").disabled'), false);
  assert.equal(await evalJs('document.getElementById("saved-connect").textContent'), 'Se connecter avec Windows Hello');

  // 2. Session active puis micro-coupure prolongée (NETWORK_PAUSED) puis retour (READY).
  pushState('READY');
  await until(async () => (await evalJs('document.getElementById("state").dataset.tone')) === 'ok');
  pushState('NETWORK_PAUSED');
  await until(async () => (await evalJs('document.getElementById("state").dataset.tone')) === 'warn');
  assert.equal(await evalJs('document.getElementById("session-actions").hidden'), false);
  assert.equal(await evalJs('document.getElementById("auth-section").hidden'), true);
  pushState('READY');
  await until(async () => (await evalJs('document.getElementById("state").dataset.tone')) === 'ok');

  // 3. Perte réelle du tunnel (VPN_SUSPENDED:TUNNEL_LOST) : reconnexion proposée + bouton fermer.
  pushState('VPN_SUSPENDED:TUNNEL_LOST');
  await until(async () => (await evalJs('document.getElementById("saved-connect").textContent')) === 'Se reconnecter avec Windows Hello');
  assert.equal(await evalJs('document.getElementById("auth-section").hidden'), false);
  assert.equal(await evalJs('document.getElementById("session-actions").hidden'), false);
  assert.equal(await evalJs('document.getElementById("saved-connect").disabled'), false);

  // 4. Échec de reconnexion puis reconnexion réussie (RECONNECTED).
  pushState('CONNECT_FAILED:NETWORK_UNREACHABLE');
  await until(async () => (await evalJs('document.getElementById("state").textContent')).includes('Serveur VPN injoignable'));
  assert.equal(await evalJs('document.getElementById("saved-connect").textContent'), 'Se reconnecter avec Windows Hello');
  pushState('RECONNECTED');
  await until(async () => (await evalJs('document.getElementById("state").textContent')).includes('rétablie'));
  assert.equal(await evalJs('document.getElementById("auth-section").hidden'), true);

  // 5. Erreur fatale confinée (FATAL_ERROR:TAP_FAILED) : écran local dédié sans réseau.
  pushState('FATAL_ERROR:TAP_FAILED');
  await until(async () => await evalJs('document.querySelector("main").hidden && !document.getElementById("fatal-error").hidden'));
  assert.match(await evalJs('document.getElementById("fatal-detail").textContent'), /pilote TAP OpenVPN/);
  await evalJs('document.getElementById("fatal-close").click()');
  await until(() => disconnects === 1);

  form.destroy();
  console.log('RESILIENCE_ELECTRON_TEST passed retry=true micro_outage=true suspend_reconnect=true fatal_local_screen=true');
}).then(() => { clearTimeout(timer); app.exit(0); }).catch(error => {
  clearTimeout(timer);
  console.error('RESILIENCE_ELECTRON_TEST failed: ' + error.stack);
  app.exit(1);
});
