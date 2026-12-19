'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, session, BrowserWindow, ipcMain, Menu } = require('electron');
const { CasPrefill, registerCasIPC } = require('../src/main/cas-prefill');
const { createProtectedWindow } = require('../src/main/protected-window');
const { navigationFor } = require('../src/main/navigation');
const { protectRequests } = require('../src/main/session-policy');
const { helpMenu } = require('../src/main/about');
const { createSnowController, registerSnowFormIPC, registerSnowProtectedIPC } = require('../src/main/snow');

app.enableSandbox();
app.disableHardwareAcceleration();
app.setPath('userData', path.resolve(__dirname, '../.local/snow-electron-data'));
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND');
app.on('window-all-closed', () => {});

const timer = setTimeout(() => { console.error('SNOW_ELECTRON_TEST timeout'); app.exit(1); }, 35000);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label = 'État attendu absent') {
  for (let i = 0; i < 150; ++i) {
    if (await check()) return;
    await pause(20);
  }
  throw new Error(label);
}

function minimalPdf() {
  const stream = 'BT /F1 18 Tf 50 750 Td (PDF test) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`
  ];
  let content = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(content.length);
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = content.length;
  content += 'xref\n0 6\n0000000000 65535 f \n' + offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.from(content + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

async function runScenario({ label, now, expectAvailable, captureDir }) {
  const formPath = path.resolve(__dirname, '../src/renderer/index.html');
  const formURL = pathToFileURL(formPath).href;
  const prefFile = path.join(app.getPath('userData'), `snow-pref-${label}.json`);
  try { fs.rmSync(prefFile, { force: true }); } catch {}

  const snow = createSnowController({ preferenceFile: prefFile, now });
  const localSession = session.fromPartition(`snow-form-${label}-${Date.now()}`, { cache: false });
  localSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !details.url.startsWith('file:') }));

  const browserSession = session.fromPartition(`snow-browser-${label}-${Date.now()}`, { cache: false });
  protectRequests(browserSession);
  const pdf = minimalPdf();
  browserSession.protocol.handle('https', request => {
    const url = new URL(request.url);
    if (url.pathname === '/inline.pdf') {
      return new Response(pdf, { headers: { 'content-type': 'application/pdf', 'content-disposition': 'inline' } });
    }
    // CSP volontairement stricte pour vérifier que l'overlay fonctionne malgré tout.
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>APPIGS NEIGE</title><body style="background:#fff;color:#202a51;font-family:sans-serif;padding:32px"><h1>NEIGE · Suivi étudiant</h1><p>Page fictive de test.</p></body>',
      { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } }
    );
  });

  ipcMain.removeHandler('myneige:vault-status');
  ipcMain.removeHandler('myneige:profile-status');
  ipcMain.removeHandler('myneige:snow-status');
  ipcMain.removeHandler('myneige:snow-toggle');
  ipcMain.removeAllListeners('myneige:snow-form-ready');
  ipcMain.removeAllListeners('myneige:snow-page-ready');

  ipcMain.handle('myneige:vault-status', () => ({ available: true, saved: false, hello: false }));
  ipcMain.handle('myneige:profile-status', () => ({ available: true, present: true, ready: true, locked: false, busy: false }));

  let form;
  const trusted = event => form && event.sender === form.webContents &&
    event.senderFrame === form.webContents.mainFrame && event.senderFrame.url === formURL;
  registerSnowFormIPC(ipcMain, { trusted, snow });
  registerSnowProtectedIPC(ipcMain, snow);

  const owners = new WeakMap();
  const prefiller = new CasPrefill({ ready: () => true });
  let protectedWin;

  try {
    form = new BrowserWindow({
      show: false, width: 520, height: 720,
      webPreferences: {
        session: localSession,
        preload: path.resolve(__dirname, '../src/preload/form.js'),
        sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true
      }
    });
    const formMenuTemplate = [];
    const viewMenu = snow.viewMenu();
    if (viewMenu) formMenuTemplate.push(viewMenu);
    formMenuTemplate.push(helpMenu(form));
    const formMenu = Menu.buildFromTemplate(formMenuTemplate);
    snow.bindMenu(form, formMenu);
    snow.attachForm(form);
    form.setMenu(formMenu);
    await form.loadFile(formPath);
    form.webContents.send('myneige:state', 'AUTH_REQUIRED');

    const evalForm = code => form.webContents.executeJavaScript(code);

    protectedWin = createProtectedWindow({
      BrowserWindow, session: browserSession, prefiller, owners, show: false, ready: () => true, snow
    });
    const nav = navigationFor(protectedWin);
    const evalPage = code => protectedWin.webContents.executeJavaScript(code);

    const appigsUrl = 'https://www.appigs.univ-avignon.fr/extranet/etu_suivi.html';
    await protectedWin.loadURL(appigsUrl);

    if (expectAvailable) {
      await until(() => evalForm('!document.getElementById("snow-toggle").hidden && window.myneigeSnow?.isActive() === true'),
        'Neige non activée par défaut sur la page de connexion');
      assert.equal(await evalForm('document.getElementById("snow-toggle").getAttribute("aria-pressed")'), 'true');
      assert.equal(await evalForm('document.getElementById("snow-canvas").hidden'), false);
      assert.equal(await evalForm('document.documentElement.scrollWidth <= innerWidth'), true);
      assert.equal(formMenu.getMenuItemById('snow-toggle')?.checked, true);
      assert.equal(nav.menu.getMenuItemById('snow-toggle')?.checked, true);

      await until(() => evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'),
        'Neige absente sur la page APPIGS');
      assert.equal(await evalPage('typeof window.myneige === "undefined" && typeof require === "undefined"'), true);
      const overlayStyle = await evalPage('(() => { const s = getComputedStyle(document.getElementById("myneige-snow-overlay")); return { pos: s.position, pe: s.pointerEvents }; })()');
      assert.deepEqual(overlayStyle, { pos: 'fixed', pe: 'none' });

      if (captureDir) {
        fs.mkdirSync(captureDir, { recursive: true });
        await pause(120);
        try {
          fs.writeFileSync(path.join(captureDir, 'login-december.png'), (await form.webContents.capturePage()).toPNG());
          fs.writeFileSync(path.join(captureDir, 'appigs-december.png'), (await protectedWin.webContents.capturePage()).toPNG());
        } catch { /* Capture optionnelle sur compositeur masqué. */ }
      }

      // Hors APPIGS (ex. ENT) : pas de neige.
      await protectedWin.loadURL('https://ent.univ-avignon.fr/');
      await pause(120);
      assert.equal(await evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'), false);

      // PDF sur APPIGS : pas de neige.
      await protectedWin.loadURL('https://www.appigs.univ-avignon.fr/inline.pdf');
      await pause(120);
      assert.equal(await evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'), false);

      // Retour sur APPIGS HTML : la neige revient.
      await protectedWin.loadURL(appigsUrl);
      await until(() => evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'),
        'Neige non réaffichée au retour sur APPIGS');

      // Désactivation depuis le bouton de la page de connexion : coupe aussi APPIGS et les menus.
      await evalForm('document.getElementById("snow-toggle").click()');
      await until(() => evalForm('window.myneigeSnow?.isActive() === false'), 'Neige non arrêtée sur la connexion');
      await until(() => evalPage('!document.getElementById("myneige-snow-overlay")'), 'Neige non retirée sur APPIGS');
      assert.equal(await evalForm('document.getElementById("snow-toggle").getAttribute("aria-pressed")'), 'false');
      assert.equal(formMenu.getMenuItemById('snow-toggle').checked, false);
      assert.equal(nav.menu.getMenuItemById('snow-toggle').checked, false);
      await snow.flush();
      assert.deepEqual(JSON.parse(fs.readFileSync(prefFile, 'utf8')), { enabled: false });

      // Réactivation depuis le menu Affichage du mini-navigateur : rallume les deux fenêtres.
      nav.menu.getMenuItemById('snow-toggle').click();
      await until(() => evalForm('window.myneigeSnow?.isActive() === true'), 'Neige non réactivée sur la connexion');
      await until(() => evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'), 'Neige non réactivée sur APPIGS');
      assert.equal(formMenu.getMenuItemById('snow-toggle').checked, true);

      // Fin de session : la neige s'arrête sur l'écran expiré.
      form.webContents.send('myneige:state', 'SESSION_EXPIRED');
      await until(() => evalForm('window.myneigeSnow?.isActive() === false'), 'Neige toujours active après expiration');
    } else {
      await pause(150);
      assert.equal(await evalForm('document.getElementById("snow-toggle").hidden'), true);
      assert.equal(await evalForm('document.getElementById("snow-canvas").hidden'), true);
      assert.equal(await evalForm('window.myneigeSnow?.isActive() === false'), true);
      assert.equal(formMenu.getMenuItemById('snow-toggle'), null);
      assert.equal(nav.menu.getMenuItemById('snow-toggle'), null);
      assert.equal(await evalPage('Boolean(document.getElementById("myneige-snow-overlay"))'), false);
    }
  } finally {
    if (protectedWin && !protectedWin.isDestroyed()) protectedWin.destroy();
    if (form && !form.isDestroyed()) form.destroy();
    browserSession.protocol.unhandle('https');
    await browserSession.clearStorageData();
  }
}

app.whenReady().then(async () => {
  registerCasIPC(ipcMain, new WeakMap());
  await runScenario({
    label: 'december',
    now: () => new Date(2026, 11, 18, 21, 54, 0),
    expectAvailable: true,
    captureDir: path.resolve(__dirname, '../.local/snow-ui')
  });
  await runScenario({
    label: 'january',
    now: () => new Date(2026, 0, 15, 10, 0, 0),
    expectAvailable: false
  });
  console.log('SNOW_ELECTRON_TEST passed december=true off_season=true appigs_only=true toggle_sync=true');
}).then(() => { clearTimeout(timer); app.exit(0); }).catch(error => {
  clearTimeout(timer);
  console.error('SNOW_ELECTRON_TEST failed: ' + error.stack);
  app.exit(1);
});
