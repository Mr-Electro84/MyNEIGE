'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const APPIGS_HOSTS = new Set(['www.appigs.univ-avignon.fr', 'appigs.univ-avignon.fr']);

// Style injecté côté Chromium (origine utilisateur, indépendant de la CSP du site).
const SNOW_OVERLAY_CSS = `
#myneige-snow-overlay {
  all: initial !important;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  width: 100% !important;
  height: 100% !important;
  pointer-events: none !important;
  z-index: 2147483647 !important;
  display: block !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  overflow: hidden !important;
}
`;

function isDecember(date = new Date()) {
  return date instanceof Date && !Number.isNaN(date.getTime()) && date.getMonth() === 11;
}

function isAppigsURL(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && APPIGS_HOSTS.has(url.hostname) &&
      !url.username && !url.password && (!url.port || url.port === '443');
  } catch { return false; }
}

function readPreference(preferenceFile) {
  if (!preferenceFile) return true;
  try {
    const parsed = JSON.parse(fs.readFileSync(preferenceFile, 'utf8'));
    if (typeof parsed?.enabled === 'boolean') return parsed.enabled;
  } catch { /* Absence ou fichier illisible : valeur par défaut activée en décembre. */ }
  return true;
}

function createSnowController({ preferenceFile, now = () => new Date() } = {}) {
  let userEnabled = readPreference(preferenceFile);
  let saveQueue = Promise.resolve();
  const listeners = new Set();
  const protectedContents = new Set();

  const available = () => isDecember(now());
  const enabled = () => available() && userEnabled;
  const state = () => ({ available: available(), enabled: enabled() });

  function persist(value) {
    if (!preferenceFile) return;
    saveQueue = saveQueue.then(async () => {
      try {
        await fsp.mkdir(path.dirname(preferenceFile), { recursive: true });
        const temporary = `${preferenceFile}.tmp`;
        await fsp.writeFile(temporary, JSON.stringify({ enabled: value }), { mode: 0o600 });
        await fsp.rename(temporary, preferenceFile);
      } catch { /* Ne jamais perturber l'application en cas d'échec d'écriture de préférence UI. */ }
    });
  }

  function pushProtected(contents) {
    if (!contents || contents.isDestroyed()) return;
    const url = contents.getURL();
    const active = enabled() && isAppigsURL(url);
    contents.send('myneige:snow-state', { active });
  }

  function notify() {
    const snapshot = state();
    for (const listener of [...listeners]) {
      try { listener(snapshot); } catch { /* Isoler chaque abonné. */ }
    }
    for (const contents of [...protectedContents]) {
      if (contents.isDestroyed()) protectedContents.delete(contents);
      else pushProtected(contents);
    }
  }

  function setEnabled(next) {
    if (!available() || typeof next !== 'boolean') return state();
    if (userEnabled === next) return state();
    userEnabled = next;
    persist(userEnabled);
    notify();
    return state();
  }

  function toggle() {
    return setEnabled(!userEnabled);
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function menuItem() {
    if (!available()) return null;
    return {
      id: 'snow-toggle',
      label: 'Animation de neige',
      type: 'checkbox',
      checked: enabled(),
      click: () => { toggle(); }
    };
  }

  function viewMenu() {
    const item = menuItem();
    return item ? { label: 'Affichage', submenu: [item] } : null;
  }

  function bindMenu(window, menu) {
    if (!available() || !window || !menu) return () => {};
    const update = snapshot => {
      if (window.isDestroyed()) return;
      const item = menu.getMenuItemById('snow-toggle');
      if (item) item.checked = snapshot.enabled;
    };
    const unsubscribe = subscribe(update);
    window.once('closed', unsubscribe);
    update(state());
    return unsubscribe;
  }

  function attachForm(window) {
    if (!window) return () => {};
    const push = snapshot => {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send('myneige:snow-state', snapshot);
      }
    };
    const unsubscribe = subscribe(push);
    window.once('closed', unsubscribe);
    return unsubscribe;
  }

  function attachProtectedWindow(window) {
    const contents = window?.webContents;
    if (!contents) return;
    protectedContents.add(contents);
    const sync = eventName => () => {
      if (contents.isDestroyed()) return;
      const url = contents.getURL();
      if (eventName === 'did-finish-load' && available() && isAppigsURL(url) && typeof contents.insertCSS === 'function') {
        void contents.insertCSS(SNOW_OVERLAY_CSS).catch(() => {});
      }
      pushProtected(contents);
    };
    for (const event of ['did-finish-load', 'did-navigate', 'did-navigate-in-page']) {
      contents.on(event, sync(event));
    }
    const cleanup = () => protectedContents.delete(contents);
    contents.once('destroyed', cleanup);
    window.once('closed', cleanup);
  }

  return {
    available,
    enabled,
    state,
    setEnabled,
    toggle,
    subscribe,
    menuItem,
    viewMenu,
    bindMenu,
    attachForm,
    attachProtectedWindow,
    isTrackedProtected: contents => protectedContents.has(contents),
    flush: () => saveQueue
  };
}

function registerSnowFormIPC(ipcMain, { trusted, snow }) {
  ipcMain.on('myneige:snow-form-ready', event => {
    if (!trusted(event) || event.sender.isDestroyed()) return;
    event.sender.send('myneige:snow-state', snow.state());
  });
  ipcMain.handle('myneige:snow-status', event => {
    if (!trusted(event)) throw new Error('Action refusée.');
    return snow.state();
  });
  ipcMain.handle('myneige:snow-toggle', (event, next) => {
    if (!trusted(event) || (next !== undefined && typeof next !== 'boolean')) throw new Error('Action refusée.');
    return typeof next === 'boolean' ? snow.setEnabled(next) : snow.toggle();
  });
}

function registerSnowProtectedIPC(ipcMain, snow) {
  ipcMain.on('myneige:snow-page-ready', event => {
    if (event.sender.isDestroyed()) return;
    const active = snow.isTrackedProtected(event.sender) &&
      event.senderFrame === event.sender.mainFrame &&
      isAppigsURL(event.senderFrame.url) &&
      snow.enabled();
    event.sender.send('myneige:snow-state', { active });
  });
}

module.exports = {
  APPIGS_HOSTS,
  SNOW_OVERLAY_CSS,
  isDecember,
  isAppigsURL,
  createSnowController,
  registerSnowFormIPC,
  registerSnowProtectedIPC
};
