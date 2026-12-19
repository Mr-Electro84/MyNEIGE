'use strict';
const buttons = [...document.querySelectorAll('button')];
const titleEl = document.getElementById('update-title');
const messageEl = document.getElementById('update-version');
const actionsEl = document.getElementById('update-actions');
const downloadBtn = document.getElementById('update-download');
const progressBoxEl = document.getElementById('update-progress-box');
const progressTrackEl = document.getElementById('update-progress-track');
const progressBarEl = document.getElementById('update-progress-bar');
const readyActionsEl = document.getElementById('update-ready-actions');
const closeBtn = document.getElementById('update-close');
const websiteBtn = document.getElementById('update-website');
const openReleasesBtn = document.getElementById('update-open-releases');
const releasesSepEl = document.getElementById('update-releases-sep');
const errorEl = document.getElementById('update-error');

function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`;
}

window.myneigeUpdate.onOffer(value => {
  const status = value?.status || 'error';
  const available = status === 'available';
  const downloading = status === 'downloading';
  const ready = status === 'ready';
  const installedMode = value?.mode === 'installed';

  const messages = {
    coming: ['Fonctionnalité à venir', 'Consultez les releases GitHub de MyNEIGE pour télécharger la dernière version.'],
    current: ['MyNEIGE est à jour', 'Vous utilisez déjà la dernière version.'],
    error: ['Vérification impossible', 'Service indisponible. Réessayez plus tard depuis le menu Aide.'],
    unavailable: ['Connexion nécessaire', 'Disponible une fois la session MyNEIGE ouverte.']
  };

  let title, message;
  if (available) {
    title = 'Mise à jour disponible';
    message = installedMode
      ? `La version ${value.version} est disponible. Elle sera téléchargée et vérifiée (SHA-256).`
      : `La version ${value.version} est disponible sur GitHub Releases.`;
    downloadBtn.textContent = installedMode ? 'Télécharger la mise à jour' : 'Télécharger sur GitHub';
  } else if (downloading) {
    title = 'Téléchargement en cours';
    const received = Number(value.received) || 0;
    const total = Number(value.total) || 0;
    const percent = total > 0 ? Math.max(0, Math.min(100, Number(value.percent) || 0)) : 0;
    message = total > 0
      ? `Version ${value.version} · ${percent} % (${formatMegabytes(received)} / ${formatMegabytes(total)})`
      : `Version ${value.version} · ${formatMegabytes(received)} téléchargés`;
    progressTrackEl.setAttribute('aria-valuenow', String(percent));
    progressBarEl.style.width = `${percent}%`;
  } else if (ready) {
    title = 'Mise à jour prête';
    message = `La version ${value.version} est téléchargée et vérifiée (SHA-256).`;
  } else {
    [title, message] = messages[status] || messages.error;
  }

  titleEl.textContent = title;
  messageEl.textContent = message;
  actionsEl.hidden = !available;
  progressBoxEl.hidden = !downloading;
  readyActionsEl.hidden = !ready;
  closeBtn.hidden = available || downloading || ready;
  websiteBtn.hidden = status !== 'coming';
  const showFallbackReleases = available && installedMode && Boolean(value?.error);
  openReleasesBtn.hidden = !showFallbackReleases;
  releasesSepEl.hidden = !showFallbackReleases;
  errorEl.textContent = value?.error || '';
  buttons.forEach(button => { button.disabled = false; });
});

const bindings = [
  ['update-download', 'download'],
  ['update-later', 'later'],
  ['update-never', 'never'],
  ['update-open-releases', 'open-releases'],
  ['update-cancel-download', 'cancel-download'],
  ['update-install-now', 'install-now'],
  ['update-open-folder', 'open-folder'],
  ['update-ready-later', 'later'],
  ['update-close', 'close'],
  ['update-website', 'website']
];

for (const [id, choice] of bindings) {
  document.getElementById(id).addEventListener('click', async () => {
    const keepCancelable = choice === 'download';
    buttons.forEach(button => { button.disabled = true; });
    errorEl.textContent = '';
    try {
      const result = await window.myneigeUpdate.action(choice);
      if (result?.ok) {
        if (result.closeToast === false && !keepCancelable) {
          buttons.forEach(button => { button.disabled = false; });
        }
        return;
      }
      if (result?.error) errorEl.textContent = result.error;
      else errorEl.textContent = choice === 'website' ? 'Impossible d’ouvrir GitHub Releases.' : 'Action impossible pour le moment.';
    } catch {
      errorEl.textContent = choice === 'website' ? 'Impossible d’ouvrir GitHub Releases.' : 'Action impossible pour le moment.';
    }
    buttons.forEach(button => { button.disabled = false; });
  });
}
