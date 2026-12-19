'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { historyTarget, canReload } = require('../src/main/navigation');
test('history navigation refuses absent entries and destinations outside the university', () => {
  const contents = { navigationHistory: { canGoToOffset: () => false } };
  assert(!historyTarget(contents, -1));
  contents.navigationHistory = { canGoToOffset: () => true, getActiveIndex: () => 1,
    getEntryAtIndex: index => ({ url: index === 0 ? 'https://www.appigs.univ-avignon.fr/one' : 'https://evil.test/' }) };
  assert(historyTarget(contents, -1)); assert(!historyTarget(contents, 1));
});
test('reload requires an allowed university page or active history entry', () => {
  assert(!canReload({ getURL: () => '', navigationHistory: { getActiveIndex: () => -1 } }));
  assert(!canReload({ getURL: () => 'about:blank', navigationHistory: { getActiveIndex: () => -1 } }));
  assert(!canReload({ getURL: () => 'https://evil.test/', navigationHistory: { getActiveIndex: () => 0, getEntryAtIndex: () => ({ url: 'https://evil.test/' }) } }));
  assert(canReload({ getURL: () => 'https://www.appigs.univ-avignon.fr/extranet/etu_suivi.html' }));
  // Après une erreur réseau transitoire, l'entrée active reste l'URL universitaire autorisée.
  assert(canReload({
    getURL: () => 'chrome-error://chromewebdata/',
    navigationHistory: { getActiveIndex: () => 0, getEntryAtIndex: () => ({ url: 'https://www.appigs.univ-avignon.fr/extranet/etu_suivi.html' }) }
  }));
});
