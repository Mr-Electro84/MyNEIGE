'use strict';
const { START_URL, allowedURL } = require('./policy');
const { helpMenu } = require('./about');
const { mailSsoFor } = require('./mail-sso');
const UNIVERSITY_LINKS = Object.freeze([
  { id: 'university-ent', label: 'ENT', url: 'https://ent.univ-avignon.fr/' },
  { id: 'university-directory', label: 'Annuaire (VPN)', url: 'https://annuaire.univ-avignon.fr/' },
  { id: 'university-projects', label: 'Gestionnaire de projets (VPN)', url: 'https://projets.univ-avignon.fr/' },
  { id: 'university-moodle', label: 'E-UAPV/Moodle', url: 'https://e-uapv.univ-avignon.fr/' },
  { id: 'university-timetable', label: 'EDT', url: 'https://edt.univ-avignon.fr/' },
  { id: 'university-mail', label: 'Mail', url: 'https://partage.univ-avignon.fr/' },
  { id: 'university-nextcloud', label: 'Nextcloud', url: 'https://cloud.univ-avignon.fr/' }
].map(link => Object.freeze(link)));
const bindings = new WeakMap();
function historyTarget(contents, offset) {
  const history = contents.navigationHistory;
  if (!history.canGoToOffset(offset)) return false;
  const entry = history.getEntryAtIndex(history.getActiveIndex() + offset);
  return Boolean(entry && allowedURL(entry.url));
}
function canReload(contents) {
  if (allowedURL(contents.getURL())) return true;
  const history = contents.navigationHistory;
  const index = history?.getActiveIndex?.();
  if (!Number.isInteger(index) || index < 0) return false;
  const entry = history.getEntryAtIndex(index);
  return Boolean(entry && allowedURL(entry.url));
}
function installNavigation({ window, Menu, ready, downloads, universityWindow = window, checkUpdates, openSsh, snow }) {
  const contents = window.webContents;
  const canVisitUniversity = () => ready() && !universityWindow.isDestroyed() && !universityWindow.webContents.isDestroyed();
  const visitUniversity = url => {
    if (window.isDestroyed() || !canVisitUniversity() || !allowedURL(url)) return;
    mailSsoFor(universityWindow.webContents)?.open(url);
    if (universityWindow.isMinimized()) universityWindow.restore();
    if (universityWindow.isVisible()) universityWindow.focus();
    void universityWindow.webContents.loadURL(url).catch(() => {});
  };
  const run = action => {
    if (window.isDestroyed() || contents.isDestroyed() || !ready()) return;
    mailSsoFor(contents)?.cancel();
    if (action === 'back' && historyTarget(contents, -1)) contents.navigationHistory.goBack();
    else if (action === 'forward' && historyTarget(contents, 1)) contents.navigationHistory.goForward();
    else if (action === 'reload' && canReload(contents)) contents.reload();
    else if (action === 'home') void contents.loadURL(START_URL).catch(() => {});
  };
  const template = [
    { label: 'Navigation', submenu: [
      { id: 'back', label: 'Précédent', accelerator: 'Alt+Left', enabled: false, click: () => run('back') },
      { id: 'forward', label: 'Suivant', accelerator: 'Alt+Right', enabled: false, click: () => run('forward') },
      { id: 'reload', label: 'Rafraîchir', accelerator: 'F5', enabled: false, click: () => run('reload') },
      { type: 'separator' },
      { id: 'home', label: 'Accueil APPIGS', accelerator: 'Alt+Home', click: () => run('home') }
    ] },
    { label: 'Université', submenu: UNIVERSITY_LINKS.map(({ id, label, url }) => ({
      id, label, click: () => visitUniversity(url)
    })) },
    { label: 'CERI', submenu: [
      { id: 'ceri-pedago', label: 'Serveur pédagogique…', enabled: Boolean(openSsh) && ready(),
        click: () => { if (ready() && openSsh) void openSsh(window).catch(() => {}); } }
    ] },
    { label: 'Fichiers', submenu: [
      { id: 'downloads', label: 'Téléchargements…', accelerator: 'Control+J', enabled: Boolean(downloads),
        click: () => { void downloads?.show(window).catch(() => {}); } }
    ] }
  ];
  const viewMenu = snow?.viewMenu?.();
  if (viewMenu) template.push(viewMenu);
  template.push(helpMenu(window, undefined, { checkUpdates }));
  const menu = Menu.buildFromTemplate(template);
  snow?.bindMenu?.(window, menu);
  const refresh = () => {
    if (window.isDestroyed() || contents.isDestroyed()) return;
    menu.getMenuItemById('back').enabled = ready() && historyTarget(contents, -1);
    menu.getMenuItemById('forward').enabled = ready() && historyTarget(contents, 1);
    menu.getMenuItemById('reload').enabled = ready() && canReload(contents);
    menu.getMenuItemById('home').enabled = ready();
    menu.getMenuItemById('ceri-pedago').enabled = Boolean(openSsh) && canVisitUniversity();
    for (const { id } of UNIVERSITY_LINKS) menu.getMenuItemById(id).enabled = canVisitUniversity();
  };
  window.setMenu(menu); window.setMenuBarVisibility(true);
  for (const event of ['did-navigate', 'did-navigate-in-page', 'did-finish-load', 'did-fail-load']) contents.on(event, refresh);
  if (universityWindow !== window) {
    universityWindow.on('closed', refresh);
    window.once('closed', () => universityWindow.removeListener('closed', refresh));
  }
  refresh();
  const binding = { menu, refresh };
  bindings.set(window, binding);
  return binding;
}
module.exports = { UNIVERSITY_LINKS, installNavigation, historyTarget, canReload, navigationFor: window => bindings.get(window) };
