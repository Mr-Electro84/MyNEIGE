'use strict';
// Animation de neige saisonnière (décembre) pour la page de connexion.
// Rendu 2D léger par sprites pré-dessinés, mis en pause automatiquement lorsque la fenêtre est masquée.
(() => {
  const canvas = document.getElementById('snow-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let active = false;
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
    // Flocon doux givré (visible sur fond clair comme sur zone foncée).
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
    // Petit flocon perlé bleu-blanc.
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
    // Cristal à 6 branches finement dessiné.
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

  const sprites = makeSprites();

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
      alpha: 0.45 + Math.random() * 0.4
    };
  }

  function resize() {
    width = Math.max(1, window.innerWidth);
    height = Math.max(1, window.innerHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const target = Math.max(28, Math.min(68, Math.round(width / 16)));
    while (flakes.length < target) flakes.push(spawnFlake(true));
    if (flakes.length > target) flakes.length = target;
  }

  function frame(now) {
    if (!running) return;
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
    if (running || !active || document.hidden) return;
    running = true;
    lastTime = 0;
    rafId = window.requestAnimationFrame(frame);
  }

  function onVisibilityChange() {
    if (document.hidden) pauseLoop();
    else startLoop();
  }

  function onMotionChange() {
    if (!active) return;
    flakes = [];
    resize();
  }

  function setActive(next) {
    const enabled = Boolean(next);
    if (enabled === active) return;
    active = enabled;
    if (active) {
      canvas.hidden = false;
      flakes = [];
      resize();
      window.addEventListener('resize', resize);
      document.addEventListener('visibilitychange', onVisibilityChange);
      reducedMotion.addEventListener('change', onMotionChange);
      startLoop();
    } else {
      pauseLoop();
      window.removeEventListener('resize', resize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      reducedMotion.removeEventListener('change', onMotionChange);
      ctx.clearRect(0, 0, width, height);
      flakes = [];
      canvas.hidden = true;
    }
  }

  window.myneigeSnow = Object.freeze({
    setActive,
    isActive: () => active
  });
})();
