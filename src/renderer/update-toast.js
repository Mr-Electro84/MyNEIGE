'use strict';
const buttons = [...document.querySelectorAll('button')];
window.myneigeUpdate.onOffer(value => {
  const available = value.status === 'available';
  const messages = {
    coming: ['Fonctionnalité à venir', 'La vérification automatique arrive bientôt. Consultez le site pour la dernière version.'],
    current: ['MyNEIGE est à jour', 'Vous utilisez déjà la dernière version.'],
    error: ['Vérification impossible', 'Service indisponible. Réessayez plus tard depuis le menu Aide.'],
    unavailable: ['Connexion nécessaire', 'Disponible une fois la session MyNEIGE ouverte.']
  };
  const [title, message] = available ? ['Mise à jour disponible',
    `La version ${value.version} est prête à être téléchargée.`] : (messages[value.status] || messages.error);
  document.getElementById('update-title').textContent = title;
  document.getElementById('update-version').textContent = message;
  document.getElementById('update-actions').hidden = !available;
  document.getElementById('update-close').hidden = available;
  document.getElementById('update-website').hidden = value.status !== 'coming';
  document.getElementById('update-error').textContent = '';
  buttons.forEach(button => { button.disabled = false; });
});
for (const choice of ['download', 'later', 'never', 'close', 'website']) {
  document.getElementById(`update-${choice}`).addEventListener('click', async () => {
    buttons.forEach(button => { button.disabled = true; });
    const error = document.getElementById('update-error'); error.textContent = '';
    try {
      const result = await window.myneigeUpdate.action(choice);
      if (result.ok) return;
    } catch { /* L’erreur reste dans le toast, sans alerte bloquante. */ }
    error.textContent = choice === 'website' ? 'Impossible d’ouvrir le site web.' :
      'Action impossible pour le moment.';
    buttons.forEach(button => { button.disabled = false; });
  });
}
