'use strict';
const crypto = require('node:crypto');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { externalURL } = require('./policy');

const RELEASES_URL = 'https://github.com/Mr-Electro84/MyNEIGE/releases';
const SITE = RELEASES_URL;
const METADATA_URL = 'https://raw.githubusercontent.com/Mr-Electro84/MyNEIGE/main/update.json';
const RELEASE_PREFIX = 'https://github.com/Mr-Electro84/MyNEIGE/releases/';
const DOWNLOAD_PREFIX = 'https://github.com/Mr-Electro84/MyNEIGE/releases/download/';
const REDIRECT_HOSTS = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const PENDING_INSTALL_FILE = 'pending-install.txt';
const MAX_METADATA_BYTES = 8192;
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024;
const MAX_REDIRECTS = 2;
const UPDATE_CHECK_ENABLED = true;

function validSetupFilename(name) {
  return typeof name === 'string' &&
    name.length <= 128 &&
    !name.includes('..') &&
    /^MyNEIGE-[0-9A-Za-z._-]+-win-x64-setup\.exe$/.test(name);
}

function validSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

function sha256Equal(a, b) {
  if (!validSha256Hex(a) || !validSha256Hex(b)) return false;
  return crypto.timingSafeEqual(Buffer.from(a.toLowerCase(), 'hex'), Buffer.from(b.toLowerCase(), 'hex'));
}

function validGithubReleaseUrl(value, prefix = RELEASE_PREFIX) {
  if (typeof value !== 'string' || !value.startsWith('https://') || !externalURL(value))
    throw new Error('Lien GitHub de mise à jour invalide.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' ||
      url.username || url.password || (url.port && url.port !== '443'))
    throw new Error('Lien GitHub de mise à jour invalide.');
  if (prefix === RELEASE_PREFIX && url.href === RELEASES_URL) return url.href;
  if (!url.href.startsWith(prefix)) throw new Error('Lien GitHub de mise à jour hors périmètre.');
  return url.href;
}

function validRedirectUrl(location, baseUrl) {
  if (typeof location !== 'string' || !location.trim()) throw new Error('Redirection invalide.');
  const url = new URL(location, baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password ||
      (url.port && url.port !== '443') || !externalURL(url.href))
    throw new Error('Redirection HTTPS invalide.');
  if (REDIRECT_HOSTS.has(url.hostname)) return url.href;
  if (url.hostname === 'github.com' && url.href.startsWith(DOWNLOAD_PREFIX)) return url.href;
  throw new Error('Domaine de redirection non autorisé.');
}

function parseManifest(text) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || value.schema !== 1 ||
      typeof value.version !== 'string' ||
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.version) || value.version.length > 80 ||
      !Number.isSafeInteger(value.revision) || value.revision < 1)
    throw new Error('Manifeste de mise à jour invalide.');
  const releaseUrl = validGithubReleaseUrl(value.releaseUrl, RELEASE_PREFIX);
  let installer = null;
  if (value.installer !== undefined && value.installer !== null) {
    if (typeof value.installer !== 'object') throw new Error('Section installateur invalide.');
    const url = validGithubReleaseUrl(value.installer.url, DOWNLOAD_PREFIX);
    const filename = decodeURIComponent(path.posix.basename(new URL(url).pathname));
    if (!validSetupFilename(filename) || !validSha256Hex(value.installer.sha256))
      throw new Error('Installateur ou empreinte SHA-256 invalide.');
    installer = Object.freeze({ url, filename, sha256: value.installer.sha256.toLowerCase() });
  }
  if (value.portable !== undefined && value.portable !== null) {
    if (typeof value.portable !== 'object') throw new Error('Section portable invalide.');
    validGithubReleaseUrl(value.portable.url, RELEASE_PREFIX);
  }
  return Object.freeze({ version: value.version, revision: value.revision, releaseUrl, installer });
}

async function sha256File(filePath) {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Fichier de mise à jour invalide.');
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fsSync.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function formatPendingInstall(filename, sha256) {
  if (!validSetupFilename(filename) || !validSha256Hex(sha256))
    throw new Error('Descripteur d’installation invalide.');
  return `${filename}\n${sha256.toLowerCase()}\n`;
}

async function clearPendingInstall(updatesDir) {
  if (!updatesDir) return;
  for (const name of [PENDING_INSTALL_FILE, `${PENDING_INSTALL_FILE}.tmp`]) {
    await fs.rm(path.join(updatesDir, name), { force: true }).catch(() => {});
  }
}

async function ensurePlainUpdatesDirectory(updatesDir) {
  await fs.mkdir(updatesDir, { recursive: true });
  const stat = await fs.lstat(updatesDir);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Dossier de mise à jour invalide.');
}

// Session dédiée sans cookies universitaires ; aucune requête de secours directe.
function createUpdateTransport({ net, session, port, secret, ready, metadataUrl = METADATA_URL,
  timeout = 10000, downloadTimeout = 30000, maxDownloadBytes = MAX_INSTALLER_BYTES }) {
  const pending = new Set();
  const allowedUrls = new Set([metadataUrl]);
  let stopped = false;
  let activeDownloadCancel = null;
  const expected = `PROXY 127.0.0.1:${port}`;

  session.webRequest.onBeforeRequest((details, callback) => callback({ cancel:
    stopped || !ready() || !allowedUrls.has(details.url) }));
  const configured = session.setProxy({ mode: 'fixed_servers',
    proxyRules: `http=127.0.0.1:${port};https=127.0.0.1:${port}`, proxyBypassRules: '<-loopback>' })
    .then(() => true, () => false);

  function bindProxyAuth(request) {
    request.on('login', (info, callback) => {
      if (!stopped && ready() && info.isProxy && info.host === '127.0.0.1' && info.port === port)
        callback('myneige', secret);
      else callback();
    });
  }

  return {
    async getMetadata() {
      if (stopped || !ready()) throw new Error('Mise à jour indisponible.');
      if (!await configured) throw new Error('Configuration du relais impossible.');
      if (await session.resolveProxy(metadataUrl) !== expected || stopped || !ready())
        throw new Error('Relais indisponible.');
      return new Promise((resolve, reject) => {
        const request = net.request({ url: metadataUrl, session, method: 'GET', redirect: 'error', useSessionCookies: false });
        let done = false;
        const finish = (error, text) => {
          if (done) return;
          done = true; clearTimeout(timer); pending.delete(cancel);
          if (error) { reject(error); request.abort(); } else resolve(text);
        };
        const cancel = () => finish(new Error('Vérification interrompue.'));
        const timer = setTimeout(cancel, timeout);
        pending.add(cancel);
        bindProxyAuth(request);
        request.on('error', () => finish(new Error('Service de mise à jour indisponible.')));
        request.on('response', response => {
          if (response.statusCode !== 200) { finish(new Error('Réponse HTTP invalide.')); return; }
          const chunks = []; let size = 0;
          response.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_METADATA_BYTES) finish(new Error('Réponse trop volumineuse.'));
            else chunks.push(chunk);
          });
          response.on('error', () => finish(new Error('Réponse interrompue.')));
          response.on('end', () => finish(stopped || !ready() ? new Error('Relais indisponible.') : null,
            Buffer.concat(chunks).toString('utf8')));
        });
        request.setHeader('Accept', 'application/json');
        request.setHeader('Cache-Control', 'no-cache');
        request.end();
      });
    },

    async download(url, destinationPath, { expectedSha256, onProgress } = {}) {
      const startUrl = validGithubReleaseUrl(url, DOWNLOAD_PREFIX);
      if (!validSha256Hex(expectedSha256)) throw new Error('Empreinte SHA-256 attendue invalide.');
      if (stopped || !ready()) throw new Error('Mise à jour indisponible.');
      if (activeDownloadCancel) throw new Error('Un téléchargement est déjà en cours.');
      if (!await configured) throw new Error('Configuration du relais impossible.');
      await ensurePlainUpdatesDirectory(path.dirname(destinationPath));

      const partPath = `${destinationPath}.${Date.now()}-${crypto.randomBytes(4).toString('hex')}.part`;
      let canceled = false;
      let currentRequest = null;
      let writeStream = null;
      let activeTimer = null;
      const dynamicUrls = new Set();

      const cleanupPart = () => fs.rm(partPath, { force: true }).catch(() => {});
      const cleanupUrls = () => {
        for (const item of dynamicUrls) allowedUrls.delete(item);
        dynamicUrls.clear();
      };

      const abortActive = (reason, code) => {
        if (canceled) return;
        canceled = true;
        clearTimeout(activeTimer);
        activeTimer = null;
        try { currentRequest?.abort(); } catch { /* ignore */ }
        try { writeStream?.destroy(); } catch { /* ignore */ }
        const error = new Error(reason);
        if (code) error.code = code;
        rejectActive?.(error);
      };

      let rejectActive = null;
      activeDownloadCancel = () => abortActive('Téléchargement annulé.', 'ABORTED');
      const stopCancel = () => abortActive('Téléchargement interrompu.', 'STOPPED');
      pending.add(stopCancel);

      try {
        let currentUrl = startUrl;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          if (canceled || stopped || !ready()) {
            const error = new Error(canceled ? 'Téléchargement annulé.' : 'Relais indisponible.');
            error.code = canceled ? 'ABORTED' : 'STOPPED';
            throw error;
          }
          if (!allowedUrls.has(currentUrl)) {
            allowedUrls.add(currentUrl);
            dynamicUrls.add(currentUrl);
          }
          if (await session.resolveProxy(currentUrl) !== expected || canceled || stopped || !ready())
            throw new Error('Relais indisponible.');

          const hopResult = await new Promise((resolve, reject) => {
            let done = false;
            const finish = (error, result) => {
              if (done) return;
              done = true;
              clearTimeout(activeTimer);
              activeTimer = null;
              rejectActive = null;
              if (error) {
                try { request.abort(); } catch { /* ignore */ }
                try { writeStream?.destroy(); } catch { /* ignore */ }
                reject(error);
              } else {
                resolve(result);
              }
            };
            rejectActive = error => finish(error);
            const resetTimeout = () => {
              clearTimeout(activeTimer);
              activeTimer = setTimeout(() => finish(new Error('Délai de téléchargement dépassé.')), downloadTimeout);
            };
            const request = net.request({ url: currentUrl, session, method: 'GET', redirect: 'manual', useSessionCookies: false });
            currentRequest = request;
            resetTimeout();
            bindProxyAuth(request);

            request.on('error', () => finish(new Error('Erreur réseau pendant le téléchargement.')));
            request.on('redirect', (_statusCode, _method, redirectUrl) => {
              try {
                const nextUrl = validRedirectUrl(redirectUrl, currentUrl);
                finish(null, { redirect: nextUrl });
              } catch (error) {
                finish(error);
              }
            });
            request.on('response', response => {
              resetTimeout();
              const status = response.statusCode;
              if ([301, 302, 303, 307, 308].includes(status)) {
                const rawLocation = response.headers?.location;
                const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
                try {
                  const nextUrl = validRedirectUrl(location, currentUrl);
                  finish(null, { redirect: nextUrl });
                } catch (error) {
                  finish(error);
                }
                return;
              }
              if (status !== 200) {
                finish(new Error('Réponse HTTP invalide.'));
                return;
              }
              const rawLength = response.headers?.['content-length'];
              const lengthText = Array.isArray(rawLength) ? rawLength[0] : rawLength;
              const total = lengthText && /^\d+$/.test(lengthText) ? Number(lengthText) : 0;
              if (total > maxDownloadBytes) {
                finish(new Error('Fichier de mise à jour trop volumineux.'));
                return;
              }

              const hash = crypto.createHash('sha256');
              let received = 0;
              let lastReportAt = 0;
              let lastPercent = -1;
              writeStream = fsSync.createWriteStream(partPath, { flags: 'wx', mode: 0o600 });
              writeStream.on('error', () => finish(new Error('Impossible d’enregistrer la mise à jour.')));

              const report = (force = false) => {
                if (typeof onProgress !== 'function') return;
                const now = Date.now();
                const percent = total > 0 ? Math.min(100, Math.floor((received * 100) / total)) : -1;
                if (!force && now - lastReportAt < 100 && percent === lastPercent) return;
                lastReportAt = now;
                lastPercent = percent;
                onProgress({ received, total, percent });
              };
              report(true);

              response.on('data', chunk => {
                if (done) return;
                if (canceled || stopped || !ready()) {
                  finish(new Error('Téléchargement interrompu.'));
                  return;
                }
                resetTimeout();
                received += chunk.length;
                if (received > maxDownloadBytes) {
                  finish(new Error('Fichier de mise à jour trop volumineux.'));
                  return;
                }
                hash.update(chunk);
                if (!writeStream.write(chunk)) {
                  response.pause();
                  writeStream.once('drain', () => { if (!done) response.resume(); });
                }
                report(false);
              });
              response.on('error', () => finish(new Error('Téléchargement interrompu.')));
              response.on('end', () => {
                if (done) return;
                if (canceled || stopped || !ready()) {
                  finish(new Error('Téléchargement interrompu.'));
                  return;
                }
                if (total > 0 && received !== total) {
                  finish(new Error('Téléchargement incomplet.'));
                  return;
                }
                report(true);
                const stream = writeStream;
                stream.once('finish', () => {
                  const actual = hash.digest('hex');
                  if (!sha256Equal(actual, expectedSha256)) {
                    const error = new Error('Vérification d’intégrité SHA-256 échouée.');
                    error.code = 'INTEGRITY_ERROR';
                    finish(error);
                    return;
                  }
                  finish(null, { sha256: actual, size: received });
                });
                stream.end();
              });
            });
            request.setHeader('Cache-Control', 'no-cache');
            request.end();
          });

          if (hopResult.redirect) {
            currentUrl = hopResult.redirect;
            continue;
          }
          try {
            await fs.rename(partPath, destinationPath);
          } catch {
            await fs.rm(destinationPath, { force: true }).catch(() => {});
            await fs.rename(partPath, destinationPath);
          }
          return { path: destinationPath, sha256: hopResult.sha256, size: hopResult.size };
        }
        throw new Error('Trop de redirections.');
      } catch (error) {
        await cleanupPart();
        throw error;
      } finally {
        clearTimeout(activeTimer);
        currentRequest = null;
        writeStream = null;
        rejectActive = null;
        activeDownloadCancel = null;
        pending.delete(stopCancel);
        cleanupUrls();
      }
    },

    cancelDownload() {
      if (activeDownloadCancel) {
        activeDownloadCancel();
        return true;
      }
      return false;
    },

    stop() {
      stopped = true;
      for (const cancel of [...pending]) cancel();
      void session.closeAllConnections().catch(() => {});
    }
  };
}

function createUpdateService({ installed, installMode = 'dev', preferenceFile, updatesDir,
  transport, openExternal, revealFile, requestInstallAndExit, notify, onProgress }) {
  let stopped = false, checked = false, checking = false, downloading = false, downloadCanceled = false, busy = false;
  let offer = null, downloaded = null;

  const canDirectInstall = candidate =>
    installMode === 'installed' && Boolean(candidate?.installer) && Boolean(updatesDir);

  const emitProgress = value => {
    if (stopped) return;
    if (typeof onProgress === 'function') void onProgress(value);
    else if (typeof notify === 'function') void notify(value);
  };

  return {
    async check({ manual = false } = {}) {
      if (stopped) return { status: 'stopped' };
      if (checking || busy || downloading) return { status: 'busy' };
      if (manual && downloaded) {
        await notify({ status: 'ready', version: downloaded.version });
        return { status: 'ready' };
      }
      if (!manual && checked) return { status: 'skipped' };
      checking = true;
      if (!manual) checked = true;
      try {
        let disabled = false;
        // Un clic explicite ignore le refus des rappels sans modifier ce choix.
        if (!manual) {
          try { disabled = JSON.parse(await fs.readFile(preferenceFile, 'utf8')).disabled === true; }
          catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) return { status: 'error' }; }
        }
        if (disabled || stopped) return { status: 'skipped' };
        const candidate = parseManifest(await transport.getMetadata());
        if (stopped) return { status: 'stopped' };
        if (candidate.version === installed.version || candidate.revision <= installed.revision) {
          offer = null;
          return { status: 'current' };
        }
        offer = candidate;
        await notify({
          status: 'available',
          version: candidate.version,
          mode: canDirectInstall(candidate) ? 'installed' : 'external'
        });
        return { status: 'available' };
      } catch {
        return { status: stopped ? 'stopped' : 'error' };
      } finally {
        checking = false;
      }
    },

    async action(action) {
      if (stopped) return { ok: false };
      if (action === 'cancel-download') {
        if (!downloading) return { ok: false };
        downloadCanceled = true;
        transport.cancelDownload?.();
        return { ok: true, closeToast: false };
      }
      if (busy || checking || downloading) return { ok: false };

      if (action === 'later') {
        if (!offer && !downloaded) return { ok: false };
        offer = null;
        return { ok: true, remind: false, closeToast: true };
      }

      if (action === 'never') {
        if (!offer) return { ok: false };
        busy = true;
        try {
          await fs.mkdir(path.dirname(preferenceFile), { recursive: true });
          const temporary = `${preferenceFile}.tmp`;
          await fs.writeFile(temporary, JSON.stringify({ disabled: true }), { mode: 0o600 });
          await fs.rename(temporary, preferenceFile);
          offer = null;
          downloaded = null;
          return { ok: true, remind: true, closeToast: true };
        } catch {
          return { ok: false };
        } finally {
          busy = false;
        }
      }

      if (action === 'open-releases') {
        const target = offer?.releaseUrl || RELEASES_URL;
        busy = true;
        try {
          await openExternal(target);
          return { ok: true, closeToast: true };
        } catch {
          return { ok: false };
        } finally {
          busy = false;
        }
      }

      if (action === 'open-folder') {
        if (!downloaded || typeof revealFile !== 'function') return { ok: false };
        busy = true;
        try {
          await revealFile(downloaded.path);
          return { ok: true, closeToast: false };
        } catch {
          return { ok: false };
        } finally {
          busy = false;
        }
      }

      if (action === 'install-now') {
        if (!downloaded || !updatesDir || typeof requestInstallAndExit !== 'function') return { ok: false };
        busy = true;
        try {
          const actualHash = await sha256File(downloaded.path);
          if (stopped || !sha256Equal(actualHash, downloaded.sha256))
            return { ok: false, error: 'Vérification d’intégrité SHA-256 échouée.' };
          await ensurePlainUpdatesDirectory(updatesDir);
          const pendingPath = path.join(updatesDir, PENDING_INSTALL_FILE);
          const tempPath = `${pendingPath}.tmp`;
          await fs.writeFile(tempPath, formatPendingInstall(downloaded.filename, downloaded.sha256), { mode: 0o600 });
          await fs.rename(tempPath, pendingPath);
          if (stopped) {
            await clearPendingInstall(updatesDir);
            return { ok: false };
          }
          await requestInstallAndExit();
          return { ok: true, closeToast: true };
        } catch {
          return { ok: false, error: 'Impossible de préparer l’installation.' };
        } finally {
          busy = false;
        }
      }

      if (action === 'download') {
        if (!offer) return { ok: false };
        if (!canDirectInstall(offer)) {
          busy = true;
          try {
            const url = offer.releaseUrl;
            await openExternal(url);
            offer = null;
            return { ok: true, remind: false, closeToast: true };
          } catch {
            return { ok: false };
          } finally {
            busy = false;
          }
        }

        const currentOffer = offer;
        const destinationPath = path.join(updatesDir, currentOffer.installer.filename);
        downloading = true;
        downloadCanceled = false;
        try {
          // Si le fichier déjà présent correspond exactement au SHA-256 attendu, réutilisation immédiate.
          try {
            const existingHash = await sha256File(destinationPath);
            if (downloadCanceled) {
              const aborted = new Error('Téléchargement annulé.');
              aborted.code = 'ABORTED';
              throw aborted;
            }
            if (!stopped && sha256Equal(existingHash, currentOffer.installer.sha256)) {
              downloaded = {
                version: currentOffer.version,
                filename: currentOffer.installer.filename,
                path: destinationPath,
                sha256: currentOffer.installer.sha256
              };
              offer = null;
              await notify({ status: 'ready', version: downloaded.version });
              return { ok: true, closeToast: false };
            }
          } catch (error) {
            if (error?.code === 'ABORTED') throw error;
          }
          if (downloadCanceled) {
            const aborted = new Error('Téléchargement annulé.');
            aborted.code = 'ABORTED';
            throw aborted;
          }

          emitProgress({ status: 'downloading', version: currentOffer.version, received: 0, total: 0, percent: 0 });
          const result = await transport.download(currentOffer.installer.url, destinationPath, {
            expectedSha256: currentOffer.installer.sha256,
            onProgress: progress => emitProgress({
              status: 'downloading',
              version: currentOffer.version,
              received: progress.received,
              total: progress.total,
              percent: progress.percent
            })
          });
          if (stopped) return { ok: false };
          downloaded = {
            version: currentOffer.version,
            filename: currentOffer.installer.filename,
            path: result.path,
            sha256: result.sha256
          };
          offer = null;
          await notify({ status: 'ready', version: downloaded.version });
          return { ok: true, closeToast: false };
        } catch (error) {
          if (stopped) return { ok: false };
          if (error?.code === 'ABORTED') {
            await notify({ status: 'available', version: currentOffer.version, mode: 'installed' });
            return { ok: true, canceled: true, closeToast: false };
          }
          const message = error?.code === 'INTEGRITY_ERROR'
            ? 'Vérification d’intégrité SHA-256 échouée. Réessayez ou ouvrez GitHub.'
            : 'Téléchargement impossible. Réessayez ou ouvrez GitHub.';
          await notify({ status: 'available', version: currentOffer.version, mode: 'installed', error: message });
          return { ok: false, error: message, closeToast: false };
        } finally {
          downloading = false;
        }
      }

      return { ok: false };
    },

    stop() {
      stopped = true;
      offer = null;
      downloaded = null;
      transport.stop();
    }
  };
}

module.exports = {
  RELEASES_URL,
  SITE,
  METADATA_URL,
  RELEASE_PREFIX,
  DOWNLOAD_PREFIX,
  REDIRECT_HOSTS,
  PENDING_INSTALL_FILE,
  UPDATE_CHECK_ENABLED,
  validSetupFilename,
  validSha256Hex,
  sha256Equal,
  validGithubReleaseUrl,
  validRedirectUrl,
  parseManifest,
  sha256File,
  formatPendingInstall,
  clearPendingInstall,
  createUpdateTransport,
  createUpdateService
};
