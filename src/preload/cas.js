'use strict';
// Sandboxed, isolated preload. No contextBridge or IPC API is exposed to the site.
const { ipcRenderer } = require('electron');
(() => {
  if (!process.isMainFrame || window.top !== window) return;
  function trustedDocument() {
    try {
      const url = new URL(location.href);
      const services = url.searchParams.getAll('service');
      if (url.origin !== 'https://cas.univ-avignon.fr' || url.pathname !== '/cas/login' ||
          url.username || url.password || url.hash || services.length !== 1) return false;
      const service = new URL(services[0]);
      return service.origin === 'https://www.appigs.univ-avignon.fr' && !service.username && !service.password && !service.hash;
    } catch { return false; }
  }
  function fields() {
    try {
      if (!trustedDocument()) return null;
      const forms = document.querySelectorAll('form#fm1');
      if (forms.length !== 1) return null;
      const form = forms[0];
      const action = new URL(form.action);
      if (form.method.toLowerCase() !== 'post' || action.origin !== 'https://cas.univ-avignon.fr' ||
          action.pathname !== '/cas/login' || action.username || action.password || action.hash || form.target) return null;
      const actionServices = action.searchParams.getAll('service');
      if (actionServices.length && (actionServices.length !== 1 || actionServices[0] !== new URL(location.href).searchParams.get('service'))) return null;
      const one = selector => { const nodes = form.querySelectorAll(selector); return nodes.length === 1 && nodes[0].form === form ? nodes[0] : null; };
      const user = one('input#username[name="username"]');
      const password = one('input#password[name="password"]');
      const execution = one('input[type="hidden"][name="execution"]');
      const event = one('input[type="hidden"][name="_eventId"]');
      if (!user || !password || user.type !== 'text' || password.type !== 'password' ||
          user.disabled || password.disabled || user.readOnly || password.readOnly ||
          !execution?.value || execution.value.length > 32768 || event?.value !== 'submit') return null;
      for (const node of [user, password, execution, event]) {
        if (form.elements.namedItem(node.name) !== node) return null;
      }
      // Submitter attributes can override the form's target/action/method.
      for (const button of form.querySelectorAll('button,input[type="submit"],input[type="image"]')) {
        if (['formaction', 'formmethod', 'formtarget', 'formenctype'].some(name => button.hasAttribute(name))) return null;
      }
      return { form, user, password, execution, event };
    } catch { return null; }
  }
  async function fill() {
    if (!trustedDocument()) return;
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2, '0')).join('');
    const report = status => ipcRenderer.send('myneige:cas-result', { status, nonce });
    let nodes = fields();
    if (!nodes) { report('UNSUPPORTED'); return; }
    if (nodes.user.value || nodes.password.value) { report('SKIPPED'); return; }
    const snapshot = { url: location.href, action: nodes.form.action, execution: nodes.execution.value, event: nodes.event.value };
    let credentials;
    try {
      credentials = await ipcRenderer.invoke('myneige:cas-prefill', nonce);
      const current = fields();
      if (!credentials) { report('UNAVAILABLE'); return; }
      if (!current || credentials.nonce !== nonce || location.href !== snapshot.url || current.form !== nodes.form ||
          current.user !== nodes.user || current.password !== nodes.password || current.form.action !== snapshot.action ||
          current.execution.value !== snapshot.execution || current.event.value !== snapshot.event) { report('UNSUPPORTED'); return; }
      if (current.user.value || current.password.value) { report('SKIPPED'); return; }
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setValue.call(current.user, credentials.username);
      setValue.call(current.password, credentials.password);
      // Setting .value does not dispatch input/change, click or submit. CAS keeps
      // its live hidden fields, cookie jar and normal manual submit listeners.
      current.form.addEventListener('submit', event => {
        if (!fields()) { event.preventDefault(); setValue.call(current.user, ''); setValue.call(current.password, ''); }
      }, true);
      window.addEventListener('pagehide', () => {
        setValue.call(current.user, ''); setValue.call(current.password, '');
      }, { once: true });
      report('PREFILLED');
    } catch { report('UNAVAILABLE'); }
    finally {
      if (credentials) { credentials.username = ''; credentials.password = ''; }
      credentials = undefined; nodes = undefined;
    }
  }
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', fill, { once: true });
  else void fill();
})();

(() => {
  // Animation de neige saisonnière (décembre) limitée aux pages HTML d'APPIGS (NEIGE).
  // Isolée dans le monde preload : aucune API n'est exposée au site.
  if (!process.isMainFrame || window.top !== window) return;
  const APPIGS_HOSTS = new Set(['www.appigs.univ-avignon.fr', 'appigs.univ-avignon.fr']);
  function isAppigsLocation() {
    try {
      const url = new URL(location.href);
      return url.protocol === 'https:' && APPIGS_HOSTS.has(url.hostname) &&
        !url.username && !url.password && (!url.port || url.port === '443');
    } catch { return false; }
  }
  function isHtmlDocument() {
    return /^text\/html\b/i.test(document.contentType || '') && Boolean(document.documentElement);
  }
  if (!isAppigsLocation()) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let desired = false;
  let canvas = null;
  let ctx = null;
  let sprites = null;
  let running = false;
  let rafId = 0;
  let lastTime = 0;
  let width = 0;
  let height = 0;
  let flakes = [];

  function makeSprites() {
    const create = (size, draw) => {
      const sprite = document.createElement('canvas');
      sprite.width = size;
      sprite.height = size;
      draw(sprite.getContext('2d'), size / 2);
      return sprite;
    };
    const softFlake = create(24, (c, r) => {
      const g = c.createRadialGradient(r, r, 1, r, r, r - 1);
      g.addColorStop(0, 'rgba(255, 255, 255, 0.96)');
      g.addColorStop(0.52, 'rgba(182, 202, 248, 0.85)');
      g.addColorStop(1, 'rgba(93, 109, 187, 0)');
      c.fillStyle = g;
      c.beginPath();
      c.arc(r, r, r - 1, 0, Math.PI * 2);
      c.fill();
    });
    const dotFlake = create(16, (c, r) => {
      c.fillStyle = 'rgba(116, 140, 212, 0.72)';
      c.beginPath();
      c.arc(r, r, r - 2.5, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = 'rgba(255, 255, 255, 0.92)';
      c.beginPath();
      c.arc(r - 0.8, r - 0.8, (r - 2.5) * 0.55, 0, Math.PI * 2);
      c.fill();
    });
    const crystal = create(28, (c, r) => {
      c.translate(r, r);
      c.strokeStyle = 'rgba(104, 129, 206, 0.85)';
      c.lineCap = 'round';
      c.lineWidth = 1.4;
      for (let i = 0; i < 6; ++i) {
        c.beginPath();
        c.moveTo(0, 0);
        c.lineTo(0, -(r - 3));
        c.moveTo(0, -(r - 7.5));
        c.lineTo(-3, -(r - 5));
        c.moveTo(0, -(r - 7.5));
        c.lineTo(3, -(r - 5));
        c.stroke();
        c.rotate(Math.PI / 3);
      }
      c.fillStyle = 'rgba(255, 255, 255, 0.95)';
      c.beginPath();
      c.arc(0, 0, 2, 0, Math.PI * 2);
      c.fill();
    });
    return [softFlake, dotFlake, crystal];
  }

  function spawnFlake(randomY) {
    const kind = Math.random() < 0.24 ? 2 : (Math.random() < 0.55 ? 0 : 1);
    const size = kind === 2 ? 9 + Math.random() * 6 : (kind === 0 ? 6 + Math.random() * 6 : 4 + Math.random() * 4);
    const speedFactor = reducedMotion.matches ? 0.55 : 1;
    return {
      kind,
      x: Math.random() * width,
      y: randomY ? Math.random() * height : -size - Math.random() * 24,
      size,
      vy: (24 + Math.random() * 34) * speedFactor,
      drift: (10 + Math.random() * 18) * speedFactor,
      phase: Math.random() * Math.PI * 2,
      freq: 0.7 + Math.random() * 0.9,
      angle: Math.random() * Math.PI * 2,
      spin: (Math.random() - 0.5) * 0.9 * speedFactor,
      alpha: 0.4 + Math.random() * 0.36
    };
  }

  function resize() {
    if (!canvas || !ctx) return;
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const target = Math.max(28, Math.min(72, Math.round(width / 18)));
    while (flakes.length < target) flakes.push(spawnFlake(true));
    if (flakes.length > target) flakes.length = target;
  }

  function frame(now) {
    if (!running || !ctx || !sprites) return;
    const dt = lastTime ? Math.min((now - lastTime) / 1000, 0.05) : 0.016;
    lastTime = now;
    ctx.clearRect(0, 0, width, height);
    for (let i = 0; i < flakes.length; ++i) {
      const f = flakes[i];
      f.phase += f.freq * dt;
      f.y += f.vy * dt;
      f.x += Math.sin(f.phase) * f.drift * dt;
      f.angle += f.spin * dt;
      if (f.y - f.size > height) {
        flakes[i] = spawnFlake(false);
        continue;
      }
      if (f.x < -f.size) f.x = width + f.size;
      else if (f.x > width + f.size) f.x = -f.size;

      ctx.globalAlpha = f.alpha;
      const sprite = sprites[f.kind];
      if (f.kind === 2) {
        ctx.save();
        ctx.translate(f.x, f.y);
        ctx.rotate(f.angle);
        ctx.drawImage(sprite, -f.size / 2, -f.size / 2, f.size, f.size);
        ctx.restore();
      } else {
        ctx.drawImage(sprite, f.x - f.size / 2, f.y - f.size / 2, f.size, f.size);
      }
    }
    ctx.globalAlpha = 1;
    rafId = window.requestAnimationFrame(frame);
  }

  function pauseLoop() {
    running = false;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    lastTime = 0;
  }

  function startLoop() {
    if (running || !canvas || document.hidden) return;
    running = true;
    lastTime = 0;
    rafId = window.requestAnimationFrame(frame);
  }

  function onVisibilityChange() {
    if (document.hidden) pauseLoop();
    else startLoop();
  }

  function onMotionChange() {
    if (!canvas) return;
    flakes = [];
    resize();
  }

  function unmount() {
    pauseLoop();
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    reducedMotion.removeEventListener('change', onMotionChange);
    if (canvas) {
      canvas.remove();
      canvas = null;
      ctx = null;
    }
    flakes = [];
  }

  function mount() {
    if (canvas || !isAppigsLocation() || !isHtmlDocument()) return;
    const node = document.createElement('canvas');
    node.id = 'myneige-snow-overlay';
    node.setAttribute('data-myneige-snow', 'active');
    node.setAttribute('aria-hidden', 'true');
    // Repli de positionnement immédiat en complément de la feuille injectée côté Chromium.
    try {
      node.style.position = 'fixed';
      node.style.top = '0';
      node.style.left = '0';
      node.style.width = '100%';
      node.style.height = '100%';
      node.style.pointerEvents = 'none';
      node.style.zIndex = '2147483647';
      node.style.display = 'block';
    } catch { /* Ignoré si la CSP interdit les styles en ligne : insertCSS reste actif. */ }
    const context = node.getContext('2d');
    if (!context) return;
    canvas = node;
    ctx = context;
    sprites ??= makeSprites();
    document.documentElement.append(canvas);
    flakes = [];
    resize();
    window.addEventListener('resize', resize);
    document.addEventListener('visibilitychange', onVisibilityChange);
    reducedMotion.addEventListener('change', onMotionChange);
    startLoop();
  }

  function sync() {
    if (desired && isAppigsLocation() && isHtmlDocument()) mount();
    else unmount();
  }

  function setDesired(next) {
    desired = Boolean(next);
    if (document.readyState !== 'loading' || !desired) sync();
  }

  ipcRenderer.on('myneige:snow-state', (_event, value) => {
    setDesired(Boolean(value?.active));
  });

  window.addEventListener('pagehide', unmount, { once: true });

  function bootstrap() {
    if (!isAppigsLocation() || !isHtmlDocument()) return;
    if (desired) sync();
    ipcRenderer.send('myneige:snow-page-ready');
  }

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', bootstrap, { once: true });
  else bootstrap();
})();
