'use strict';
const mainEl = document.querySelector('main');
const loginTitle = document.getElementById('login-title');
const state = document.getElementById('state');
const profileSetup = document.getElementById('profile-setup');
const profileSetupMessage = document.getElementById('profile-setup-message');
const profileSetupImport = document.getElementById('profile-setup-import');
const profileSetupDeleteWrap = document.getElementById('profile-setup-delete-wrap');
const profileSetupDelete = document.getElementById('profile-setup-delete');

const authSection = document.getElementById('auth-section');
const helloPanel = document.getElementById('hello-panel');
const savedConnect = document.getElementById('saved-connect');
const showManual = document.getElementById('show-manual');
const forget = document.getElementById('forget');

const form = document.getElementById('credentials');
const username = document.getElementById('username');
const password = document.getElementById('password');
const rememberRow = document.getElementById('remember-row');
const remember = document.getElementById('remember');
const connect = document.getElementById('connect');
const backToHelloWrap = document.getElementById('back-to-hello-wrap');
const backToHello = document.getElementById('back-to-hello');

const vaultFallbackActions = document.getElementById('vault-fallback-actions');
const forgetFallback = document.getElementById('forget-fallback');
const vaultText = document.getElementById('vault-state');
const sessionActions = document.getElementById('session-actions');

const profileBar = document.getElementById('profile-bar');
const profileDot = document.getElementById('profile-dot');
const profileText = document.getElementById('profile-state');
const profileBarMessage = document.getElementById('profile-bar-message');
const profileManageToggle = document.getElementById('profile-manage-toggle');
const profileManagePanel = document.getElementById('profile-manage-panel');
const profileImport = document.getElementById('profile-import');
const profileDelete = document.getElementById('profile-delete');

const alphaInfo = document.getElementById('alpha-info');
const alphaDialog = document.getElementById('alpha-dialog');
const alphaClose = document.getElementById('alpha-close');

let currentState = 'INIT';
let authReady = false;
let busy = false;
let manualMode = false;
let profileManageOpen = false;
let profileLoaded = false;
let profileData = { available: false, present: false, ready: false, busy: false, locked: false };
let vault = { available: false, saved: false, hello: false };
let vaultNotice = '';
let vaultNoticeKind = 'info';

const profileMessages = {
  READY: 'Profil personnel prêt',
  EMPTY: 'Aucun profil importé.',
  INVALID: 'Profil invalide ou non pris en charge. Le profil précédent est conservé.',
  ERROR: 'Profil indisponible. Réimportez votre fichier.'
};

const vaultMessages = {
  SAVED: { text: 'Identifiants enregistrés avec Windows Hello.', kind: 'ok' },
  DELETED: { text: 'Identifiants enregistrés supprimés.', kind: 'info' },
  SAVE_FAILED: { text: 'Enregistrement impossible. La connexion se poursuit.', kind: 'warn' },
  DELETE_FAILED: { text: 'Suppression impossible.', kind: 'error' },
  DENIED: { text: 'Windows Hello annulé. Vous pouvez saisir vos identifiants.', kind: 'warn' },
  UNAVAILABLE: { text: 'Windows Hello indisponible. Saisissez vos identifiants.', kind: 'warn' }
};

const stateInfo = Object.freeze({
  INIT: { title: 'Connexion', text: 'Vérification des protections réseau…', tone: 'info', showBanner: true },
  PROFILE_REQUIRED: { title: 'Bienvenue', text: '', tone: 'info', showBanner: false },
  AUTH_REQUIRED: { title: 'Connexion', text: '', tone: 'info', showBanner: false },
  CONNECTING: { title: 'Connexion en cours', text: 'Connexion au VPN universitaire…', tone: 'info', showBanner: true },
  READY: { title: 'Session active', text: 'VPN connecté. La fenêtre universitaire est ouverte.', tone: 'ok', showBanner: true },
  CAS_PREFILLED: { title: 'Session active', text: 'Identifiants CAS préremplis. Cliquez sur « SE CONNECTER » dans la fenêtre universitaire.', tone: 'ok', showBanner: true },
  CAS_MANUAL: { title: 'Session active', text: 'VPN connecté. Saisissez vos identifiants directement sur le site.', tone: 'warn', showBanner: true },
  SESSION_EXTENDED: { title: 'Session active', text: 'Session prolongée de deux heures.', tone: 'ok', showBanner: true },
  BLOCKED: { title: 'Connexion interrompue', text: 'Session arrêtée ou connexion perdue. La navigation est bloquée.', tone: 'error', showBanner: true },
  ERROR: { title: 'Échec de connexion', text: 'La connexion a échoué. Vérifiez vos identifiants ou le diagnostic local.', tone: 'error', showBanner: true }
});

function setFeedback(element, text, kind = 'info') {
  element.textContent = text;
  element.hidden = !text;
  element.dataset.tone = kind;
}

function isSessionFlow() {
  return ['CONNECTING', 'READY', 'CAS_PREFILLED', 'CAS_MANUAL', 'SESSION_EXTENDED', 'BLOCKED', 'ERROR'].includes(currentState);
}

function render() {
  const info = stateInfo[currentState] || { title: 'Connexion', text: 'Vérification de la connexion…', tone: 'info', showBanner: true };
  loginTitle.textContent = info.title;
  state.textContent = info.text;
  state.hidden = !info.showBanner || !info.text;
  state.dataset.tone = info.tone;

  const sessionFlow = isSessionFlow();
  const profileReady = Boolean(profileData.ready);
  const showSetup = !sessionFlow && (currentState === 'PROFILE_REQUIRED' || (profileLoaded && !profileReady));
  const showAuth = currentState === 'AUTH_REQUIRED' && !showSetup;

  profileSetup.hidden = !showSetup;
  authSection.hidden = !showAuth;
  sessionActions.hidden = !sessionFlow;

  const importDisabled = !profileData.available || profileData.busy || profileData.locked || busy;
  const deleteDisabled = importDisabled || !profileData.present;
  const importLabel = profileData.present ? 'Remplacer le profil' : 'Importer un profil';

  profileImport.disabled = importDisabled;
  profileDelete.disabled = deleteDisabled;
  profileImport.textContent = importLabel;

  profileSetupImport.disabled = importDisabled;
  profileSetupDelete.disabled = deleteDisabled;
  profileSetupImport.textContent = importLabel;
  profileSetupDeleteWrap.hidden = !profileData.present;

  const statusLine = profileData.locked
    ? 'Profil personnel prêt · verrouillé'
    : profileData.busy
      ? 'Validation du profil…'
      : profileData.ready
        ? profileMessages.READY
        : (profileMessages[profileData.message] || profileMessages.EMPTY);
  profileText.textContent = statusLine;

  const profileError = profileData.message === 'INVALID' || profileData.message === 'ERROR';
  const setupHint = profileData.busy ? 'Validation du profil…' : (profileError ? profileMessages[profileData.message] : '');
  setFeedback(profileSetupMessage, setupHint, profileError ? 'error' : 'info');

  const showProfileBar = profileReady || (sessionFlow && profileData.present);
  profileBar.hidden = !showProfileBar;
  profileDot.dataset.state = profileData.busy ? 'busy' : ((profileReady || profileData.locked) ? 'ready' : 'error');

  const canManageProfile = showProfileBar && !profileData.locked && profileData.available;
  if (!canManageProfile) profileManageOpen = false;
  profileManageToggle.hidden = !canManageProfile;
  profileManageToggle.setAttribute('aria-expanded', String(profileManageOpen));
  profileManagePanel.hidden = !canManageProfile || !profileManageOpen;

  const barFeedback = (showProfileBar && profileError) ? profileMessages[profileData.message] : '';
  setFeedback(profileBarMessage, barFeedback, 'error');

  const helloReady = Boolean(vault.available && vault.hello && vault.saved);
  if (!helloReady) manualMode = false;
  const useHelloView = showAuth && helloReady && !manualMode;

  helloPanel.hidden = !useHelloView;
  form.hidden = !showAuth || useHelloView;
  backToHelloWrap.hidden = !helloReady || !manualMode;

  const canSaveWithHello = Boolean(vault.available && vault.hello);
  rememberRow.hidden = !canSaveWithHello;
  remember.disabled = !authReady || busy || !canSaveWithHello;
  if (remember.disabled) remember.checked = false;

  savedConnect.disabled = !authReady || busy || !helloReady;
  forget.disabled = !vault.available || !vault.saved || busy;
  forgetFallback.disabled = forget.disabled;

  const showFallbackForget = showAuth && vault.available && vault.saved && !vault.hello;
  vaultFallbackActions.hidden = !showFallbackForget;

  for (const field of [username, password, connect]) field.disabled = !authReady || busy;

  const showVaultText = Boolean(vaultNotice) && (showAuth || sessionFlow);
  setFeedback(vaultText, showVaultText ? vaultNotice : '', vaultNoticeKind);
}

function updateProfile(value) {
  profileLoaded = true;
  profileData = {
    available: Boolean(value?.available),
    present: Boolean(value?.present),
    ready: Boolean(value?.ready),
    busy: Boolean(value?.busy),
    locked: Boolean(value?.locked),
    message: value?.message
  };
  if (profileData.ready && !profileData.message) profileManageOpen = false;
  render();
}

function updateVault(value) {
  vault = { ...vault, ...value };
  if (value.message && vaultMessages[value.message]) {
    vaultNotice = vaultMessages[value.message].text;
    vaultNoticeKind = vaultMessages[value.message].kind;
  } else if (value.message === '') {
    vaultNotice = '';
  }
  render();
}

async function runImportProfile() {
  profileData = { ...profileData, busy: true };
  render();
  try { updateProfile(await window.myneige.importProfile()); }
  catch { updateProfile({ ...await window.myneige.profileStatus(), message: 'ERROR' }); }
}

async function runDeleteProfile() {
  profileData = { ...profileData, busy: true };
  render();
  try { updateProfile(await window.myneige.deleteProfile()); }
  catch { updateProfile({ ...await window.myneige.profileStatus(), message: 'ERROR' }); }
}

async function runForget() {
  busy = true;
  remember.checked = false;
  render();
  try { updateVault(await window.myneige.forget()); }
  catch { updateVault({ message: 'DELETE_FAILED' }); }
  finally { busy = false; render(); }
}

window.myneige.onProfileState(updateProfile);
window.myneige.profileStatus().then(updateProfile).catch(() => updateProfile({ available: false, message: 'ERROR' }));

window.myneige.onVaultState(updateVault);
window.myneige.vaultStatus().then(updateVault).catch(() => updateVault({ available: false }));

profileImport.addEventListener('click', runImportProfile);
profileSetupImport.addEventListener('click', runImportProfile);
profileDelete.addEventListener('click', runDeleteProfile);
profileSetupDelete.addEventListener('click', runDeleteProfile);

profileManageToggle.addEventListener('click', () => {
  profileManageOpen = !profileManageOpen;
  render();
});

showManual.addEventListener('click', () => {
  manualMode = true;
  vaultNotice = '';
  render();
  if (!username.disabled) username.focus();
});

backToHello.addEventListener('click', () => {
  manualMode = false;
  vaultNotice = '';
  render();
  if (!savedConnect.disabled) savedConnect.focus();
});

window.myneige.onState(value => {
  if (value === 'SESSION_EXPIRED') {
    if (alphaDialog.open) alphaDialog.close();
    mainEl.hidden = true;
    document.getElementById('session-ended').hidden = false;
    document.getElementById('ended-close').focus();
    return;
  }
  currentState = value;
  const enabled = value === 'AUTH_REQUIRED';
  authReady = enabled;
  if (!enabled) { username.value = ''; password.value = ''; }
  render();
  if (enabled && !form.hidden && !username.disabled) username.focus();
});

form.addEventListener('submit', async event => {
  event.preventDefault();
  busy = true;
  vaultNotice = '';
  render();
  const submitted = window.myneige.connect(username.value, password.value, remember.checked);
  username.value = ''; password.value = '';
  try { await submitted; }
  catch { currentState = 'ERROR'; authReady = false; }
  finally { busy = false; render(); }
});

savedConnect.addEventListener('click', async () => {
  busy = true;
  vaultNotice = 'Validez la demande Windows Hello…';
  vaultNoticeKind = 'info';
  render();
  try {
    const result = await window.myneige.unlock();
    if (!result.connected) {
      if (result.message === 'DENIED') manualMode = false;
      updateVault({ message: result.message });
    } else {
      vaultNotice = '';
    }
  } catch {
    updateVault({ message: 'UNAVAILABLE' });
  } finally {
    busy = false;
    render();
  }
});

forget.addEventListener('click', runForget);
forgetFallback.addEventListener('click', runForget);

document.getElementById('disconnect').addEventListener('click', () => {
  username.value = ''; password.value = '';
  window.myneige.disconnect();
});

document.getElementById('ended-close').addEventListener('click', () => window.myneige.disconnect());

alphaInfo.addEventListener('click', () => {
  if (!alphaDialog.open) alphaDialog.showModal();
});
alphaClose.addEventListener('click', () => alphaDialog.close());
alphaDialog.addEventListener('click', event => {
  if (event.target === alphaDialog) alphaDialog.close();
});

render();
