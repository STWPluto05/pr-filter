'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { evaluate, validateConfig } = require('../src/rules');
const { GitHub, normalizePull } = require('../src/github');
const { applyResult, mapLimit, countByAuthor } = require('../src/core');

const NOW = new Date('2026-12-18T00:00:00Z');
const pr = (o = {}) => ({ number: 1, title: 'Add retry logic to HTTP client', body: 'Adds exponential backoff to the client. Fixes #10', state: 'open',
  draft: false, headRef: 'feature/x', headIsFork: true, authorLogin: 'alice', authorType: 'User', authorAssociation: 'NONE',
  additions: 40, deletions: 5, changedFiles: 2, labels: [], ...o });
const rule = (e, id) => e.results.find((r) => r.id === id);

// --- Configurazione ------------------------------------------------------------

test('validateConfig: accetta i default e rifiuta valori sbagliati con messaggi chiari', () => {
  assert.equal(validateConfig().okThreshold, 60);
  assert.throws(() => validateConfig({ okThreshold: 150 }), /okThreshold.*tra 0 e 100/);
  assert.throws(() => validateConfig({ maxLines: NaN }), /maxLines/);
  assert.throws(() => validateConfig({ spamThreshold: 70, okThreshold: 60 }), /minore di "okThreshold"/);
  assert.throws(() => validateConfig({ trustedUsers: 'mario' }), /trustedUsers/);
  assert.throws(() => evaluate({ pr: pr(), config: { maxFiles: -1 } }), /maxFiles/);
});

// --- Nuovi controlli -----------------------------------------------------------

test('tests: codice senza test → avviso, con test → bonus', () => {
  const code = [{ filename: 'src/a.js', additions: 80, deletions: 0 }];
  assert.equal(rule(evaluate({ pr: pr(), files: code, now: NOW }), 'tests').points, -5);
  assert.equal(rule(evaluate({ pr: pr(), files: [...code, { filename: 'test/a.test.js' }], now: NOW }), 'tests').points, 5);
  assert.equal(rule(evaluate({ pr: pr(), files: [{ filename: 'src/a_test.go' }, ...code], now: NOW }), 'tests').points, 5);
  assert.equal(rule(evaluate({ pr: pr(), files: [{ filename: 'README.md' }], now: NOW }), 'tests').points, 0);
});

test('mass-deletion: un esterno che cancella molto codice', () => {
  const e = evaluate({ pr: pr({ additions: 2, deletions: 900 }), now: NOW });
  assert.equal(rule(e, 'mass-deletion').points, -15);
  assert.notEqual(e.verdict, 'ok');
  assert.equal(rule(evaluate({ pr: pr({ additions: 2, deletions: 900, authorAssociation: 'MEMBER' }), now: NOW }), 'mass-deletion').points, 0);
});

test('suspicious-content: caratteri invisibili e link/parole da spam', () => {
  assert.equal(rule(evaluate({ pr: pr({ body: 'Fixes #1 \u202E harmless' }), now: NOW }), 'suspicious-content').status, 'fail');
  assert.equal(rule(evaluate({ pr: pr(), files: [{ filename: 'src/ad\u200Bmin.js' }], now: NOW }), 'suspicious-content').status, 'fail');
  assert.equal(rule(evaluate({ pr: pr({ body: 'Great project! Visit bit.ly/xyz for free followers' }), now: NOW }), 'suspicious-content').points, -25);
  assert.equal(rule(evaluate({ pr: pr({ body: 'Join the crypto giveaway now' }), now: NOW }), 'suspicious-content').status, 'fail');
  assert.equal(rule(evaluate({ pr: pr(), now: NOW }), 'suspicious-content').status, 'pass');
});

test('binary-files: eseguibili aggiunti da un esterno', () => {
  const e = evaluate({ pr: pr(), files: [{ filename: 'tools/setup.exe', status: 'added' }], now: NOW });
  assert.equal(rule(e, 'binary-files').points, -15);
  assert.equal(rule(evaluate({ pr: pr(), files: [{ filename: 'old.jar', status: 'removed' }], now: NOW }), 'binary-files').points, 0);
});

test('conflicts e author-open-prs', () => {
  assert.equal(rule(evaluate({ pr: pr({ mergeable: false }), now: NOW }), 'conflicts').points, -5);
  assert.equal(rule(evaluate({ pr: pr({ mergeable: null }), now: NOW }), 'conflicts').status, 'info');
  assert.equal(rule(evaluate({ pr: pr(), authorOpenPrs: 12, now: NOW }), 'author-open-prs').points, -10);
  assert.equal(rule(evaluate({ pr: pr({ authorAssociation: 'CONTRIBUTOR' }), authorOpenPrs: 12, now: NOW }), 'author-open-prs').points, 0);
  assert.equal(rule(evaluate({ pr: pr(), authorOpenPrs: 2, now: NOW }), 'author-open-prs').points, 0);
});

test('dati sporchi: file non validi ignorati, PR senza campi non fa crashare', () => {
  const e = evaluate({ pr: { number: 5 }, files: [null, { nope: 1 }, { filename: 'a.md' }], now: NOW });
  assert.ok(e.score >= 0 && e.score <= 100);
  assert.ok(e.results.every((r) => typeof r.reason === 'string'));
});

test('normalizePull: utente eliminato e campi mancanti', () => {
  const p = normalizePull({ number: 3, user: null, labels: ['x', { name: 'y' }] });
  assert.equal(p.authorLogin, 'ghost');
  assert.deepEqual(p.labels, ['x', 'y']);
  assert.equal(p.mergeable, null);
  assert.throws(() => normalizePull({}), /non validi/);
});

// --- Client GitHub -------------------------------------------------------------

function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ s, url: `http://127.0.0.1:${s.address().port}` }));
  });
}

test('client: riprova su 502 e su limite di frequenza, poi riesce', async () => {
  let n = 0;
  const { s, url } = await server((req, res) => {
    n++;
    if (n === 1) { res.writeHead(502); return res.end('bad gateway'); }
    if (n === 2) { res.writeHead(429, { 'retry-after': '1' }); return res.end('{"message":"slow down"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  const waits = [];
  try {
    const gh = new GitHub('t', { apiUrl: url, sleep: async (ms) => waits.push(ms) });
    assert.deepEqual(await gh.request('GET', '/x'), { ok: true });
    assert.equal(n, 3);
    assert.equal(waits[1], 1000);
  } finally { s.close(); }
});

test('client: non riprova su 404 e dà un errore chiaro', async () => {
  let n = 0;
  const { s, url } = await server((req, res) => { n++; res.writeHead(404); res.end('{"message":"Not Found"}'); });
  try {
    const gh = new GitHub('t', { apiUrl: url, sleep: async () => {} });
    await assert.rejects(gh.request('GET', '/x'), (e) => e.status === 404 && /Not Found/.test(e.message));
    assert.equal(n, 1);
  } finally { s.close(); }
});

test('client: limite API esaurito con reset troppo lontano → errore senza attese infinite', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const { s, url } = await server((req, res) => {
    res.writeHead(403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) });
    res.end('{"message":"API rate limit exceeded"}');
  });
  try {
    const gh = new GitHub('t', { apiUrl: url, sleep: async () => assert.fail('non deve aspettare') });
    await assert.rejects(gh.request('GET', '/x'), /troppo lunga/);
  } finally { s.close(); }
});

test('client: timeout e risposta non JSON', async () => {
  const { s, url } = await server((req, res) => {
    if (req.url === '/slow') return; // non risponde mai
    res.writeHead(500); res.end('<html>oops</html>');
  });
  try {
    const gh = new GitHub('t', { apiUrl: url, timeoutMs: 100, retries: 1, sleep: async () => {} });
    await assert.rejects(gh.request('GET', '/slow'), /timeout/);
    await assert.rejects(gh.request('GET', '/err'), (e) => e.status === 500 && /oops/.test(e.message));
  } finally { s.closeAllConnections(); s.close(); }
});

// --- Applicazione e utilità ----------------------------------------------------

test('applyResult: un errore di permessi non blocca gli altri passi', async () => {
  const calls = [];
  const denied = Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
  const gh = {
    removeLabel: async () => {},
    addLabels: async () => { calls.push('label'); throw denied; },
    listIssueComments: async () => [],
    createComment: async () => { calls.push('comment'); },
    closePull: async () => {},
  };
  const warnings = [];
  const item = { pr: pr(), evaluation: evaluate({ pr: pr(), now: NOW }) };
  const failed = await applyResult(gh, 'o/r', item, { log: () => {}, warn: (m) => warnings.push(m) });
  assert.deepEqual(failed, ['etichetta']);
  assert.deepEqual(calls, ['label', 'comment']);
  assert.match(warnings[0], /pull-requests: write/);
});

test('applyResult: niente commento su PR bloccate, niente chiusura di PR già chiuse', async () => {
  const calls = [];
  const rec = (n) => async () => { calls.push(n); return []; };
  const gh = { removeLabel: rec('rm'), addLabels: rec('add'), listIssueComments: rec('list'), createComment: rec('create'), closePull: rec('close') };
  const spam = pr({ title: 'Update README.md', body: '', headRef: 'patch-1', locked: true, additions: 1, deletions: 0 });
  const ev = evaluate({ pr: spam, files: [{ filename: 'README.md' }], author: { createdAt: '2026-12-17T00:00:00Z' }, now: NOW });
  assert.equal(ev.verdict, 'likely-spam');
  await applyResult(gh, 'o/r', { pr: spam, evaluation: ev }, { closeSpam: true, log: () => {} });
  assert.ok(!calls.includes('create'));
  assert.ok(calls.includes('close'));
  calls.length = 0;
  await applyResult(gh, 'o/r', { pr: { ...spam, state: 'closed' }, evaluation: ev }, { closeSpam: true, log: () => {} });
  assert.ok(!calls.includes('close'));
});

test('mapLimit rispetta il limite e l\'ordine; countByAuthor conta per autore', async () => {
  let active = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 3, async (x) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return x * 2;
  });
  assert.deepEqual(out, [2, 4, 6, 8, 10, 12, 14]);
  assert.ok(peak <= 3);
  const m = countByAuthor([{ user: { login: 'a' } }, { user: { login: 'a' } }, { user: null }]);
  assert.equal(m.get('a'), 2);
});
