'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {
  RELEASES_URL,
  PENDING_INSTALL_FILE,
  parseManifest,
  validRedirectUrl,
  clearPendingInstall,
  createUpdateService
} = require('../src/main/updates');

const PAYLOAD_BYTES = Buffer.from('MZ-myneige-installer-fixture-content');
const PAYLOAD_SHA256 = crypto.createHash('sha256').update(PAYLOAD_BYTES).digest('hex');

function sampleManifest(overrides = {}) {
  return {
    schema: 1,
    version: '1.0.2-alpha.1',
    revision: 2,
    releaseUrl: 'https://github.com/Mr-Electro84/MyNEIGE/releases/tag/v1.0.2-alpha.1',
    installer: {
      url: 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.0.2-alpha.1/MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe',
      sha256: PAYLOAD_SHA256
    },
    portable: {
      url: 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.0.2-alpha.1/MyNEIGE-1.0.2-alpha.1-win-x64-portable.zip'
    },
    ...overrides
  };
}

async function fixture(t, manifest = sampleManifest(), options = {}) {
  const base = path.resolve(__dirname, '../.local');
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'myneige-updates-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const preferenceFile = path.join(directory, 'preferences.json');
  const updatesDir = path.join(directory, 'updates');
  const calls = [], notifications = [], opened = [], revealed = [];
  let installExits = 0;
  let cancelHook = null;

  const transport = {
    async getMetadata() {
      calls.push('metadata');
      if (options.failMetadata) throw new Error('Hors ligne');
      return typeof manifest === 'string' ? manifest : JSON.stringify(manifest);
    },
    async download(url, destinationPath, { expectedSha256, onProgress } = {}) {
      calls.push(['download', url]);
      if (options.downloadHandler) {
        return options.downloadHandler(url, destinationPath, {
          expectedSha256,
          onProgress,
          setCancel: fn => { cancelHook = fn; }
        });
      }
      if (options.failIntegrity) {
        const error = new Error('Empreinte invalide');
        error.code = 'INTEGRITY_ERROR';
        throw error;
      }
      if (options.failDownload) throw new Error('Erreur réseau');
      await fs.mkdir(path.dirname(destinationPath), { recursive: true });
      const data = options.payload ?? PAYLOAD_BYTES;
      onProgress?.({ received: Math.floor(data.length / 2), total: data.length, percent: 50 });
      await fs.writeFile(destinationPath, data);
      onProgress?.({ received: data.length, total: data.length, percent: 100 });
      const actual = crypto.createHash('sha256').update(data).digest('hex');
      if (actual !== expectedSha256) {
        const error = new Error('Empreinte invalide');
        error.code = 'INTEGRITY_ERROR';
        throw error;
      }
      return { path: destinationPath, sha256: actual, size: data.length };
    },
    cancelDownload() {
      calls.push('cancel-download');
      cancelHook?.();
    },
    stop() {
      calls.push('stop');
      cancelHook?.();
    }
  };

  const service = createUpdateService({
    installed: { version: '1.0.1-alpha.1', revision: 1 },
    installMode: options.installMode ?? 'installed',
    preferenceFile,
    updatesDir,
    transport,
    notify: value => notifications.push(value),
    onProgress: value => notifications.push(value),
    openExternal: async url => opened.push(url),
    revealFile: async filePath => revealed.push(filePath),
    requestInstallAndExit: async () => { installExits++; }
  });

  return {
    service,
    preferenceFile,
    updatesDir,
    transport,
    notifications,
    opened,
    revealed,
    calls,
    getInstallExits: () => installExits
  };
}

test('contrat manifeste GitHub : schema, version, révision, URL GitHub et SHA-256 vérifiés', () => {
  const parsed = parseManifest(JSON.stringify(sampleManifest()));
  assert.equal(parsed.version, '1.0.2-alpha.1');
  assert.equal(parsed.revision, 2);
  assert.equal(parsed.installer.filename, 'MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe');
  assert.equal(parsed.installer.sha256, PAYLOAD_SHA256);

  // Manifeste valide sans installateur (ex. avant première publication d'un setup)
  const withoutInstaller = parseManifest(JSON.stringify(sampleManifest({ installer: null })));
  assert.equal(withoutInstaller.installer, null);

  for (const invalid of [
    null,
    {},
    sampleManifest({ schema: 2 }),
    sampleManifest({ version: '<script>' }),
    sampleManifest({ revision: 0 }),
    sampleManifest({ revision: '2' }),
    sampleManifest({ releaseUrl: 'https://evil.test/MyNEIGE/releases' }),
    sampleManifest({ releaseUrl: 'https://github.com/OtherUser/MyNEIGE/releases/tag/v1.0.2' }),
    sampleManifest({ installer: { url: 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/v1.0.2/evil.exe', sha256: PAYLOAD_SHA256 } }),
    sampleManifest({ installer: { url: sampleManifest().installer.url, sha256: 'not-a-sha256' } }),
    sampleManifest({ installer: { url: 'https://evil.test/MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe', sha256: PAYLOAD_SHA256 } })
  ]) {
    assert.throws(() => parseManifest(JSON.stringify(invalid)));
  }
  assert.throws(() => parseManifest('<html>API indisponible</html>'));
});

test('redirections autorisées uniquement vers le CDN GitHub Releases en HTTPS', () => {
  assert.equal(
    validRedirectUrl('https://release-assets.githubusercontent.com/github-production-release-asset/123/setup.exe',
      sampleManifest().installer.url),
    'https://release-assets.githubusercontent.com/github-production-release-asset/123/setup.exe'
  );
  assert.equal(
    validRedirectUrl('https://objects.githubusercontent.com/github-production-release-asset/123/setup.exe',
      sampleManifest().installer.url),
    'https://objects.githubusercontent.com/github-production-release-asset/123/setup.exe'
  );
  for (const bad of [
    'http://release-assets.githubusercontent.com/setup.exe',
    'https://evil.test/setup.exe',
    'https://cas.univ-avignon.fr/setup.exe',
    'https://github.com/OtherUser/MyNEIGE/releases/download/v1/a.exe',
    'https://user:pass@release-assets.githubusercontent.com/setup.exe',
    'https://release-assets.githubusercontent.com:8443/setup.exe',
    'file:///C:/setup.exe'
  ]) {
    assert.throws(() => validRedirectUrl(bad, sampleManifest().installer.url));
  }
});

test('proposition uniquement si la version diffère ET la révision est supérieure', async t => {
  for (const candidate of [
    sampleManifest({ version: '1.0.1-alpha.1', revision: 2 }),
    sampleManifest({ version: '2.0.0', revision: 1 })
  ]) {
    const f = await fixture(t, candidate);
    assert.equal((await f.service.check()).status, 'current');
    assert.equal(f.notifications.length, 0);
  }
  const f = await fixture(t);
  assert.equal((await f.service.check()).status, 'available');
  assert.equal((await f.service.check()).status, 'skipped');
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0].mode, 'installed');
  assert.deepEqual(f.calls, ['metadata']);
});

test('mode portable (ZIP) : bascule sur Option A et ouvre la page GitHub Releases', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'portable' });
  await f.service.check();
  assert.equal(f.notifications[0].mode, 'external');
  const result = await f.service.action('download');
  assert.deepEqual(result, { ok: true, remind: false, closeToast: true });
  assert.deepEqual(f.opened, ['https://github.com/Mr-Electro84/MyNEIGE/releases/tag/v1.0.2-alpha.1']);
  assert.deepEqual(f.calls, ['metadata']);
});

test('mode installé (NSIS) : téléchargement, progression, SHA-256, dossier et Fermer et installer', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'installed' });
  await f.service.check();
  const downloaded = await f.service.action('download');
  assert.equal(downloaded.ok, true);
  assert.equal(downloaded.closeToast, false);
  assert(f.notifications.some(item => item.status === 'downloading' && item.percent === 50));
  assert.equal(f.notifications.at(-1).status, 'ready');

  const folderResult = await f.service.action('open-folder');
  assert.deepEqual(folderResult, { ok: true, closeToast: false });
  assert.equal(f.revealed.length, 1);
  assert(f.revealed[0].endsWith('MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe'));

  const installResult = await f.service.action('install-now');
  assert.deepEqual(installResult, { ok: true, closeToast: true });
  assert.equal(f.getInstallExits(), 1);
  const pendingContent = await fs.readFile(path.join(f.updatesDir, PENDING_INSTALL_FILE), 'utf8');
  assert.equal(pendingContent, `MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe\n${PAYLOAD_SHA256}\n`);

  await clearPendingInstall(f.updatesDir);
  await assert.rejects(fs.readFile(path.join(f.updatesDir, PENDING_INSTALL_FILE)), { code: 'ENOENT' });
});

test('mode installé : réutilisation immédiate si le fichier déjà téléchargé a le bon SHA-256', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'installed' });
  await fs.mkdir(f.updatesDir, { recursive: true });
  await fs.writeFile(path.join(f.updatesDir, 'MyNEIGE-1.0.2-alpha.1-win-x64-setup.exe'), PAYLOAD_BYTES);
  await f.service.check();
  const result = await f.service.action('download');
  assert.equal(result.ok, true);
  assert.equal(f.notifications.at(-1).status, 'ready');
  assert.deepEqual(f.calls, ['metadata']);
});

test('mode installé : échec SHA-256 ou réseau laisse la possibilité de réessayer ou ouvrir GitHub', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'installed', failIntegrity: true });
  await f.service.check();
  const failed = await f.service.action('download');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /SHA-256/);
  assert.equal(f.notifications.at(-1).status, 'available');
  assert.match(f.notifications.at(-1).error, /SHA-256/);

  const opened = await f.service.action('open-releases');
  assert.deepEqual(opened, { ok: true, closeToast: true });
  assert.deepEqual(f.opened, ['https://github.com/Mr-Electro84/MyNEIGE/releases/tag/v1.0.2-alpha.1']);
});

test('mode installé : annulation du téléchargement restaure l’offre sans erreur', async t => {
  let rejectDownload, markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const f = await fixture(t, sampleManifest(), {
    installMode: 'installed',
    downloadHandler: (_url, _dest, { setCancel }) => new Promise((_resolve, reject) => {
      rejectDownload = reject;
      setCancel(() => {
        const error = new Error('Annulé');
        error.code = 'ABORTED';
        reject(error);
      });
      markStarted();
    })
  });
  await f.service.check();
  const pending = f.service.action('download');
  await started;
  const cancelResult = await f.service.action('cancel-download');
  assert.deepEqual(cancelResult, { ok: true, closeToast: false });
  const outcome = await pending;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.canceled, true);
  assert.equal(f.notifications.at(-1).status, 'available');
  assert.equal(f.notifications.at(-1).error, undefined);
  assert(rejectDownload);
});

test('plus tard et refus définitif persistant', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'portable' });
  await f.service.check();
  assert.deepEqual(await f.service.action('later'), { ok: true, remind: false, closeToast: true });
  await assert.rejects(fs.readFile(f.preferenceFile), { code: 'ENOENT' });

  assert.equal((await f.service.check({ manual: true })).status, 'available');
  assert.deepEqual(await f.service.action('never'), { ok: true, remind: true, closeToast: true });
  assert.deepEqual(JSON.parse(await fs.readFile(f.preferenceFile)), { disabled: true });

  // Vérification automatique ignorée après refus, manuelle toujours active sans réactiver les rappels.
  const notifications = [];
  const second = createUpdateService({
    installed: { version: '1.0.1-alpha.1', revision: 1 },
    installMode: 'portable',
    preferenceFile: f.preferenceFile,
    transport: f.transport,
    notify: value => notifications.push(value),
    openExternal: async () => {}
  });
  assert.equal((await second.check()).status, 'skipped');
  assert.equal((await second.check({ manual: true })).status, 'available');
  assert.equal(notifications.length, 1);
  assert.equal(JSON.parse(await fs.readFile(f.preferenceFile)).disabled, true);
});

test('arrêt pendant la vérification ou le téléchargement : aucune action résiduelle', async t => {
  const f = await fixture(t, sampleManifest(), { installMode: 'portable' });
  let resolve;
  f.transport.getMetadata = () => new Promise(done => { resolve = done; });
  const pending = f.service.check({ manual: true });
  assert.equal((await f.service.check({ manual: true })).status, 'busy');
  f.service.stop();
  resolve(JSON.stringify(sampleManifest()));
  assert.equal((await pending).status, 'stopped');
  assert.equal(f.notifications.length, 0);
  assert.equal(RELEASES_URL, 'https://github.com/Mr-Electro84/MyNEIGE/releases');
});
