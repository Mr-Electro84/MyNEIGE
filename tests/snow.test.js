'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {
  isDecember,
  isAppigsURL,
  createSnowController,
  registerSnowFormIPC,
  registerSnowProtectedIPC
} = require('../src/main/snow');

test('isDecember autorise uniquement le mois de décembre', () => {
  assert.equal(isDecember(new Date(2026, 11, 1, 0, 0, 0)), true);
  assert.equal(isDecember(new Date(2026, 11, 18, 21, 54, 0)), true);
  assert.equal(isDecember(new Date(2026, 11, 31, 23, 59, 59)), true);
  assert.equal(isDecember(new Date(2026, 0, 1, 0, 0, 0)), false);
  assert.equal(isDecember(new Date(2026, 10, 30, 23, 59, 59)), false);
  assert.equal(isDecember(new Date(2026, 5, 15, 12, 0, 0)), false);
  assert.equal(isDecember(new Date('invalid')), false);
});

test('isAppigsURL cible uniquement les pages HTTPS APPIGS', () => {
  assert.equal(isAppigsURL('https://www.appigs.univ-avignon.fr/extranet/etu_suivi.html'), true);
  assert.equal(isAppigsURL('https://www.appigs.univ-avignon.fr:443/'), true);
  assert.equal(isAppigsURL('https://appigs.univ-avignon.fr/extranet/'), true);
  assert.equal(isAppigsURL('http://www.appigs.univ-avignon.fr/extranet/etu_suivi.html'), false);
  assert.equal(isAppigsURL('https://www.appigs.univ-avignon.fr:8443/'), false);
  assert.equal(isAppigsURL('https://user@www.appigs.univ-avignon.fr/'), false);
  assert.equal(isAppigsURL('https://ent.univ-avignon.fr/'), false);
  assert.equal(isAppigsURL('https://cas.univ-avignon.fr/cas/login'), false);
  assert.equal(isAppigsURL('https://appigs.univ-avignon.fr.evil.test/'), false);
  assert.equal(isAppigsURL('not-a-url'), false);
});

test('contrôleur de neige en décembre : activé par défaut, désactivable, persistant et synchronisé', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myneige-snow-'));
  const preferenceFile = path.join(dir, 'snow-preferences.json');
  try {
    const december = () => new Date(2026, 11, 18, 12, 0, 0);
    const snow = createSnowController({ preferenceFile, now: december });
    assert.deepEqual(snow.state(), { available: true, enabled: true });
    assert.equal(snow.viewMenu().label, 'Affichage');
    assert.equal(snow.menuItem().checked, true);

    const events = [];
    snow.subscribe(snapshot => events.push(snapshot));

    const win = new EventEmitter();
    win.isDestroyed = () => false;
    const menuItem = { checked: true };
    snow.bindMenu(win, { getMenuItemById: id => (id === 'snow-toggle' ? menuItem : null) });

    assert.deepEqual(snow.toggle(), { available: true, enabled: false });
    assert.equal(menuItem.checked, false);
    assert.deepEqual(events, [{ available: true, enabled: false }]);
    await snow.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(preferenceFile, 'utf8')), { enabled: false });

    // Un nouveau contrôleur relit le choix désactivé.
    const reloaded = createSnowController({ preferenceFile, now: december });
    assert.deepEqual(reloaded.state(), { available: true, enabled: false });
    assert.deepEqual(reloaded.setEnabled(true), { available: true, enabled: true });
    await reloaded.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(preferenceFile, 'utf8')), { enabled: true });

    // Un fichier corrompu revient à la valeur par défaut (activé en décembre).
    fs.writeFileSync(preferenceFile, '{corrompu');
    const fallback = createSnowController({ preferenceFile, now: december });
    assert.deepEqual(fallback.state(), { available: true, enabled: true });

    win.emit('closed');
    snow.setEnabled(true);
    assert.equal(menuItem.checked, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('contrôleur de neige hors décembre : indisponible, sans menu et non activable', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myneige-snow-off-'));
  const preferenceFile = path.join(dir, 'snow-preferences.json');
  try {
    fs.writeFileSync(preferenceFile, JSON.stringify({ enabled: true }));
    const january = () => new Date(2026, 0, 15, 10, 0, 0);
    const snow = createSnowController({ preferenceFile, now: january });
    assert.deepEqual(snow.state(), { available: false, enabled: false });
    assert.equal(snow.menuItem(), null);
    assert.equal(snow.viewMenu(), null);
    assert.deepEqual(snow.toggle(), { available: false, enabled: false });
    assert.deepEqual(snow.setEnabled(true), { available: false, enabled: false });
    await snow.flush();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IPC de neige : restreint au formulaire de confiance et aux pages APPIGS suivies', () => {
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn)
  };
  const snow = createSnowController({ now: () => new Date(2026, 11, 20, 12, 0, 0) });

  const formReplies = [];
  const trustedEvent = {
    sender: { isDestroyed: () => false, send: (channel, payload) => formReplies.push([channel, payload]) },
    senderFrame: {}
  };
  registerSnowFormIPC(ipcMain, { trusted: event => event === trustedEvent, snow });
  registerSnowProtectedIPC(ipcMain, snow);

  listeners.get('myneige:snow-form-ready')(trustedEvent);
  assert.deepEqual(formReplies, [['myneige:snow-state', { available: true, enabled: true }]]);
  listeners.get('myneige:snow-form-ready')({ sender: { isDestroyed: () => false, send: () => { throw new Error('non autorisé'); } } });

  assert.deepEqual(handlers.get('myneige:snow-status')(trustedEvent), { available: true, enabled: true });
  assert.throws(() => handlers.get('myneige:snow-status')({ sender: {} }));
  assert.throws(() => handlers.get('myneige:snow-toggle')(trustedEvent, 'oui'));
  assert.deepEqual(handlers.get('myneige:snow-toggle')(trustedEvent, false), { available: true, enabled: false });
  assert.deepEqual(handlers.get('myneige:snow-toggle')(trustedEvent, true), { available: true, enabled: true });

  const pageReplies = [];
  const mainFrame = { url: 'https://www.appigs.univ-avignon.fr/extranet/etu_suivi.html' };
  const contents = new EventEmitter();
  contents.mainFrame = mainFrame;
  contents.isDestroyed = () => false;
  contents.getURL = () => mainFrame.url;
  contents.send = (channel, payload) => pageReplies.push([channel, payload]);
  const win = new EventEmitter();
  win.webContents = contents;

  // Avant suivi : inactif ({ active: false }).
  listeners.get('myneige:snow-page-ready')({ sender: contents, senderFrame: mainFrame });
  assert.deepEqual(pageReplies.at(-1), ['myneige:snow-state', { active: false }]);
  snow.attachProtectedWindow(win);
  listeners.get('myneige:snow-page-ready')({ sender: contents, senderFrame: mainFrame });
  assert.deepEqual(pageReplies.at(-1), ['myneige:snow-state', { active: true }]);
  // Sous-frame ou autre service universitaire : inactif.
  listeners.get('myneige:snow-page-ready')({ sender: contents, senderFrame: { url: mainFrame.url } });
  assert.deepEqual(pageReplies.at(-1), ['myneige:snow-state', { active: false }]);
  mainFrame.url = 'https://ent.univ-avignon.fr/';
  listeners.get('myneige:snow-page-ready')({ sender: contents, senderFrame: mainFrame });
  assert.deepEqual(pageReplies.at(-1), ['myneige:snow-state', { active: false }]);
});
