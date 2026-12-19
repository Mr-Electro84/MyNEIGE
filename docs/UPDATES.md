# Vérification et installation des mises à jour

## Fonctionnement général (GitHub Releases)

La vérification automatique et manuelle des mises à jour est activée (`UPDATE_CHECK_ENABLED = true`) et repose sur le dépôt GitHub du projet (`Mr-Electro84/MyNEIGE`).

La version installée et sa révision sont lues dans `package.json`. La révision est un entier positif strictement croissant à chaque publication : **5 pour 2.0.1-beta.1** (précédemment 4 pour 1.1.1-alpha.1, 3 pour 1.1.0-alpha.1, 2 pour 1.0.2-alpha.1 et 1 pour 1.0.1-alpha.1). Incrémenter `revision` en même temps que `version` pour chaque nouvelle livraison. La construction recopie ces deux champs dans le paquet ; ne pas utiliser `app.getVersion()`, qui désigne Electron dans ce lancement supervisé.

Une fois les relais de la session prêts, l’application consulte une seule fois le manifeste statique `https://raw.githubusercontent.com/Mr-Electro84/MyNEIGE/main/update.json`. Cette étape intervient après la connexion VPN, mais **l’appel HTTPS et sa résolution DNS passent hors VPN**, par le relais public confiné sur le réseau habituel. Le formulaire reste local et sans accès réseau ; une session Chromium dédiée ne partage aucun cookie universitaire. Les seuls hôtes ajoutés au relais public pour les mises à jour sont :

- `raw.githubusercontent.com` (manifeste `update.json`, HTTP 200 direct sans redirection, limite 8 Kio, délai 10 s),
- `github.com` (point d’entrée de téléchargement de la Release `https://github.com/Mr-Electro84/MyNEIGE/releases/download/…`),
- `release-assets.githubusercontent.com` et `objects.githubusercontent.com` (cibles autorisées de la redirection 302 GitHub Releases, au plus 2 sauts).

Les politiques de navigation des sites universitaires restent inchangées et aucun repli réseau direct n’existe.

## Format du manifeste `update.json`

Le fichier `update.json` à la racine de la branche `main` respecte ce contrat :

```json
{
  "schema": 1,
  "version": "1.1.2-alpha.1",
  "revision": 5,
  "releaseUrl": "https://github.com/Mr-Electro84/MyNEIGE/releases/tag/v1.1.2-alpha.1",
  "installer": {
    "url": "https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.1.2-alpha.1/MyNEIGE-1.1.2-alpha.1-win-x64-setup.exe",
    "sha256": "<empreinte SHA-256 hexadécimale sur 64 caractères>"
  },
  "portable": {
    "url": "https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.1.2-alpha.1/MyNEIGE-1.1.2-alpha.1-win-x64-portable.zip"
  }
}
```

- `installer` peut valoir `null` lorsqu’aucun installateur `.exe` n’est encore associé à la version courante (le client bascule alors proprement sur l’ouverture de `releaseUrl`).
- Lors d’une construction de distribution autorisée (`scripts/build-distribution.ps1`), un fichier `dist/MyNEIGE-<version>-win-x64-update.json` prêt à publier est généré avec l’empreinte SHA-256 exacte de l’installateur.

## Parcours selon le mode d’exécution

Le contrôleur natif (`BrowserPilot::prepare`) détecte le mode d’exécution et le transmet à Electron dans `BOOT` :

- **`installed`** : exécution depuis `%ProgramFiles%\MyNEIGE` avec `distribution.json` et `Uninstall.exe` présents.
- **`portable`** : exécution depuis un ZIP portable (`distribution.json` présent hors installation NSIS).
- **`dev`** : exécution depuis les sources (`npm start`, sans `distribution.json`).

Un toast local, non modal, apparaît en bas de l’écran si **la version diffère et la révision reçue est supérieure**. Il ne prend pas le focus et reste visible jusqu’au choix de l’utilisateur :

### Mode installé (NSIS) — téléchargement intégré et vérification SHA-256
- **Télécharger la mise à jour** télécharge l’installateur NSIS en flux dans `%LOCALAPPDATA%\MyNEIGE\updates\` (fichier temporaire `.part`), avec barre de progression, délai d’inactivité de 30 s, plafond de 512 Mio et bouton **Annuler**.
- L’empreinte **SHA-256** est calculée et contrôlée avant tout renommage final. En cas d’écart ou d’erreur réseau, le fichier `.part` est supprimé et un lien **Ouvrir GitHub** permet une récupération manuelle. Si le fichier déjà présent sur disque possède déjà l’empreinte attendue, il est réutilisé immédiatement.
- Une fois vérifiée, la mise à jour affiche **Fermer et installer**, **Ouvrir le dossier** et **Plus tard**.
- **Fermer et installer** revérifie l’empreinte SHA-256, écrit le descripteur `%LOCALAPPDATA%\MyNEIGE\updates\pending-install.txt` (nom de fichier + SHA-256) puis ferme proprement la session (`UI_STOP`). Une fois le VPN, WFP, le contrôleur et le verrou `Global\MyNEIGE-Desktop-v1` libérés, le lanceur natif **non élevé** (`MyNEIGE.exe`) consomme le descripteur, vérifie l’emplacement (aucun lien symbolique / reparse point), **recalcule le SHA-256 via Windows CNG (`bcrypt`)**, puis lance l’installateur via `ShellExecuteW` (l’UAC Windows normal de NSIS s’ouvre alors). Tout descripteur obsolète est nettoyé au démarrage suivant.

### Mode ZIP portable (et développement) — ouverture sur GitHub Releases
- **Télécharger sur GitHub** ouvre la page de la Release (`releaseUrl`) dans le navigateur par défaut. Aucun exécutable n’est téléchargé ni lancé automatiquement par MyNEIGE.

### Préférences et contrôle manuel
- **Plus tard** ferme le toast pour ce lancement. La vérification est renouvelée au prochain lancement et à la prochaine connexion.
- **Ne plus rappeler** conserve le refus pour le compte Windows dans `%LOCALAPPDATA%\MyNEIGE\update-preferences.json`, y compris pour les versions futures, puis affiche l’alerte rappelant les releases GitHub (`https://github.com/Mr-Electro84/MyNEIGE/releases`).
- **Aide → Vérifier les mises à jour**, dans le formulaire comme dans les fenêtres universitaires et leurs pop-ups, relance explicitement le contrôle même après un report ou un refus des rappels automatiques (sans réactiver ces derniers). Avant la préparation des relais de session, le toast invite à établir la connexion MyNEIGE.
- Le raccourci **Effacer les données locales** (`--reset-user-data`) supprime également le dossier `%LOCALAPPDATA%\MyNEIGE\updates` et `update-preferences.json`.

## Remplacement par NSIS

Après les pages d’accueil et de licence, le nouvel installateur détecte l’installation précédente au chemin protégé fixe (`Program Files\MyNEIGE`), via le registre 64 bits et le désinstalleur présent. Il refuse un emplacement inattendu ou une installation détectée sans désinstalleur.

Il copie le précédent désinstalleur dans son répertoire temporaire NSIS, l’exécute silencieusement et attend sa fin avec `_?=`. L’ancien programme retire les fichiers de **son propre inventaire**, y compris ceux devenus obsolètes dans la nouvelle version. Les fichiers personnels non inventoriés, les données locales, les identifiants et OpenVPN sont conservés.

Le verrou d’installation supplémentaire reste détenu pendant cette transition. Les verrous historiques du lanceur et de la session sont temporairement libérés pour permettre aux anciens désinstalleurs de fonctionner, puis réacquis avant toute copie. Une application qui démarre pendant cet intervalle empêche la poursuite de l’installation. Tout échec de nettoyage ou présence résiduelle du lanceur, du désinstalleur ou de l’inscription de désinstallation interrompt l’installation. Ce mécanisme ne fournit pas de retour automatique à l’ancienne version après une erreur de copie : conserver le paquet précédent pour une réparation manuelle.

Les futurs désinstalleurs vérifient en plus la disparition des fichiers inventoriés avant de retirer l’inscription Windows ; les dossiers contenant des fichiers personnels restent conservés sans suppression récursive.

## Validation

- `npm run test:js` couvre le contrat du manifeste `update.json`, le filtrage strict des URLs et redirections CDN GitHub, le basculement Option A (portable) vs Option B (installé NSIS), le contrôle SHA-256, la réutilisation d’un fichier déjà vérifié, l’annulation, le descripteur `pending-install.txt`, les préférences et l’arrêt en cours d’opération.
- `.local\poc\myneige-poc.exe self-test` vérifie la liste blanche exacte du relais public (`raw.githubusercontent.com`, `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`) et le rejet des domaines voisins ou de l’ancien hébergement.
- `npm run test:updates` utilise Electron, un proxy CONNECT authentifié et un serveur TLS local simulant `raw.githubusercontent.com`, `github.com` et `release-assets.githubusercontent.com`. Il vérifie l’absence de DNS local, les limites HTTP du manifeste, le rejet d’une redirection vers un domaine tiers, le rejet d’un fichier corrompu (SHA-256), le téléchargement complet avec redirection 302 et écriture de `pending-install.txt`, le mode portable vers GitHub Releases, le toast sandboxé (captures `.local/updates/toast.png` et `.local/updates/toast-ready.png`), l’origine IPC et les menus.
- Reste à valider en conditions réelles (hors tests simulés) : la lecture réelle de `update.json` poussé sur `main` via le relais public avec VPN actif, ainsi que le parcours complet installé NSIS → téléchargement d’une vraie Release GitHub → **Fermer et installer** → remplacement NSIS sur une installation dédiée (après construction explicite de deux paquets).

Références : [requêtes Chromium Electron](https://www.electronjs.org/docs/latest/api/net/), [arguments NSIS et attente du désinstalleur](https://nsis.sourceforge.io/Docs/Chapter3.html).
