'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate, meaningfulText } = require('../src/rules');
const { commentBody, rankTable, MARKER } = require('../src/report');
const { applyResult } = require('../src/core');

const NOW = new Date('2026-12-18T00:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();

function pr(over = {}) {
  return {
    number: 1, title: 'Add retry logic to HTTP client', body: 'This adds exponential backoff to the HTTP client. Fixes #10',
    state: 'open', draft: false, headRef: 'feature/retry', headIsFork: true, authorLogin: 'alice', authorType: 'User',
    authorAssociation: 'CONTRIBUTOR', additions: 40, deletions: 5, changedFiles: 2, url: 'https://x/1', labels: [],
    ...over,
  };
}
const rule = (e, id) => e.results.find((r) => r.id === id);

// --- I tre esempi del prompt -------------------------------------------------

test('esempio 1: spam tipico → likely-spam', () => {
  const e = evaluate({
    now: NOW,
    pr: pr({ title: 'Update README.md', body: '', headRef: 'patch-1', authorAssociation: 'FIRST_TIME_CONTRIBUTOR', additions: 1, deletions: 1, changedFiles: 1 }),
    files: [{ filename: 'README.md', additions: 1, deletions: 1 }],
    author: { createdAt: daysAgo(3) },
  });
  assert.equal(e.verdict, 'likely-spam');
  assert.ok(e.score < 25);
});

test('esempio 2: buona PR di un nuovo contributore → ok', () => {
  const e = evaluate({
    now: NOW,
    pr: pr({
      title: 'Fix timezone offset in date parser', headRef: 'fix-date-parsing', authorAssociation: 'FIRST_TIME_CONTRIBUTOR',
      body: 'The parser ignored the offset.\nNow it is applied before converting.\nAdded tests for +02:00 and -05:00.\n\nFixes #142',
      additions: 40, deletions: 12, changedFiles: 3,
    }),
    files: [{ filename: 'src/date.js' }, { filename: 'src/util.js' }, { filename: 'test/date.test.js' }],
    author: { createdAt: daysAgo(4 * 365) },
  });
  assert.equal(e.verdict, 'ok');
});

test('esempio 3: PR enorme non concordata → needs-review', () => {
  const files = Array.from({ length: 85 }, (_, i) => ({ filename: `src/m${i}.js` }));
  const e = evaluate({
    now: NOW,
    pr: pr({ title: 'Refactor whole codebase to new style', body: 'Big refactor.', additions: 6000, deletions: 0, changedFiles: 85 }),
    files,
    author: { createdAt: daysAgo(900) },
  });
  assert.equal(e.verdict, 'needs-review');
  assert.equal(rule(e, 'size').status, 'fail');
  assert.equal(rule(e, 'linked-issue').status, 'fail');
});

// --- Regole singole -----------------------------------------------------------

test('linked-issue riconosce vari formati', () => {
  for (const body of ['Fixes #3', 'closes owner/repo#3', 'Resolves: #99', 'see https://github.com/a/b/issues/4', 'Related #7']) {
    assert.equal(rule(evaluate({ pr: pr({ body }), now: NOW }), 'linked-issue').status, 'pass', body);
  }
  assert.equal(rule(evaluate({ pr: pr({ body: 'Some text without reference, version 2' }), now: NOW }), 'linked-issue').status, 'fail');
});

test('description: vuota, template vuoto, corta, ok', () => {
  assert.equal(rule(evaluate({ pr: pr({ body: '' }), now: NOW }), 'description').points, -20);
  const tpl = '## Description\n<!-- Describe your change -->\n\n## Checklist\n- [ ] Tests added\n- [ ] Docs updated';
  assert.equal(meaningfulText(tpl), '');
  assert.equal(rule(evaluate({ pr: pr({ body: tpl }), now: NOW }), 'description').points, -15);
  assert.equal(rule(evaluate({ pr: pr({ body: 'fix bug' }), now: NOW }), 'description').status, 'warn');
  assert.equal(rule(evaluate({ pr: pr(), now: NOW }), 'description').status, 'pass');
});

test('size: piccola, media, enorme per righe o per file', () => {
  assert.equal(rule(evaluate({ pr: pr({ additions: 10, deletions: 0 }), now: NOW }), 'size').points, 5);
  assert.equal(rule(evaluate({ pr: pr({ additions: 300, deletions: 0 }), now: NOW }), 'size').points, 0);
  assert.equal(rule(evaluate({ pr: pr({ additions: 1001, deletions: 0 }), now: NOW }), 'size').points, -15);
  assert.equal(rule(evaluate({ pr: pr({ changedFiles: 51 }), now: NOW }), 'size').points, -15);
  assert.equal(rule(evaluate({ pr: pr({ additions: 1001 }), now: NOW, config: { maxLines: 5000 } }), 'size').points, 0);
});

test('author: team, contributor, nuovo', () => {
  assert.equal(rule(evaluate({ pr: pr({ authorAssociation: 'MEMBER' }), now: NOW }), 'author').points, 20);
  assert.equal(rule(evaluate({ pr: pr({ authorAssociation: 'CONTRIBUTOR' }), now: NOW }), 'author').points, 15);
  assert.equal(rule(evaluate({ pr: pr({ authorAssociation: 'NONE' }), now: NOW }), 'author').points, -5);
});

test('account-age: nuovissimo, recente, vecchio, sconosciuto', () => {
  const age = (d) => rule(evaluate({ pr: pr(), now: NOW, author: d == null ? null : { createdAt: daysAgo(d) } }), 'account-age').points;
  assert.equal(age(2), -20);
  assert.equal(age(20), -10);
  assert.equal(age(400), 0);
  assert.equal(age(null), 0);
});

test('title: generici vs descrittivi', () => {
  for (const t of ['Update README.md', 'Patch 1', 'fix', 'test', 'Update index.html', 'Create file.txt', 'changes'])
    assert.equal(rule(evaluate({ pr: pr({ title: t }), now: NOW }), 'title').status, 'fail', t);
  for (const t of ['Fix crash when config file is missing', 'Add Italian translation for settings page'])
    assert.equal(rule(evaluate({ pr: pr({ title: t }), now: NOW }), 'title').status, 'pass', t);
  assert.equal(rule(evaluate({ pr: pr({ title: 'Bump x' }), now: NOW }), 'title').status, 'warn');
});

test('branch: patch-N e main del fork', () => {
  assert.equal(rule(evaluate({ pr: pr({ headRef: 'patch-3' }), now: NOW }), 'branch').points, -5);
  assert.equal(rule(evaluate({ pr: pr({ headRef: 'main', headIsFork: true }), now: NOW }), 'branch').points, -5);
  assert.equal(rule(evaluate({ pr: pr({ headRef: 'main', headIsFork: false }), now: NOW }), 'branch').points, 0);
});

test('trivial-docs: solo per nuovi contributori con poche righe di documentazione', () => {
  const docs = [{ filename: 'docs/intro.md' }];
  const base = { additions: 2, deletions: 1 };
  assert.equal(rule(evaluate({ pr: pr({ ...base, authorAssociation: 'NONE' }), files: docs, now: NOW }), 'trivial-docs').points, -15);
  assert.equal(rule(evaluate({ pr: pr({ ...base, authorAssociation: 'CONTRIBUTOR' }), files: docs, now: NOW }), 'trivial-docs').points, 0);
  assert.equal(rule(evaluate({ pr: pr({ ...base, authorAssociation: 'NONE' }), files: [...docs, { filename: 'src/a.js' }], now: NOW }), 'trivial-docs').points, 0);
});

test('sensitive-files: avviso e mai "ok" automatico', () => {
  const e = evaluate({ pr: pr({ authorAssociation: 'CONTRIBUTOR' }), files: [{ filename: '.github/workflows/ci.yml' }], now: NOW, author: { createdAt: daysAgo(999) } });
  assert.equal(rule(e, 'sensitive-files').status, 'warn');
  assert.ok(e.score >= 60);
  assert.equal(e.verdict, 'needs-review');
  const m = evaluate({ pr: pr({ authorAssociation: 'OWNER' }), files: [{ filename: 'package-lock.json' }], now: NOW });
  assert.equal(rule(m, 'sensitive-files').status, 'pass');
});

test('chi ha già contribuito non viene mai marcato come spam', () => {
  const e = evaluate({
    now: NOW,
    pr: pr({ title: 'update', body: '', headRef: 'patch-1', authorAssociation: 'CONTRIBUTOR', additions: 5000, changedFiles: 90 }),
    author: { createdAt: daysAgo(3) },
  });
  assert.ok(e.score < 25);
  assert.equal(e.verdict, 'needs-review');
});

test('bot e utenti fidati: nessuna penalità', () => {
  const bad = { title: 'Update README.md', body: '', headRef: 'patch-1', authorAssociation: 'NONE' };
  const b = evaluate({ pr: pr({ ...bad, authorLogin: 'dependabot[bot]', authorType: 'Bot' }), now: NOW });
  assert.equal(b.verdict, 'ok');
  assert.ok(b.results.every((r) => r.points >= 0));
  const t = evaluate({ pr: pr({ ...bad, authorLogin: 'Mario' }), now: NOW, config: { trustedUsers: ['mario'] } });
  assert.equal(t.verdict, 'ok');
});

test('punteggio sempre tra 0 e 100 e soglie configurabili', () => {
  const e = evaluate({ pr: pr({ authorAssociation: 'OWNER' }), now: NOW, config: { okThreshold: 99 } });
  assert.ok(e.score <= 100 && e.score >= 0);
  assert.equal(e.verdict, 'needs-review');
});

// --- Report e applicazione ----------------------------------------------------

test('commento: marcatore, punteggio e motivazioni', () => {
  const e = evaluate({ pr: pr({ body: '' }), now: NOW });
  const body = commentBody(e);
  assert.ok(body.startsWith(MARKER));
  assert.match(body, /punteggio \d+\/100/);
  assert.match(body, /Descrizione vuota/);
});

test('rankTable ordina per punteggio decrescente', () => {
  const items = [
    { pr: pr({ number: 1, body: '' }), evaluation: null },
    { pr: pr({ number: 2, authorAssociation: 'OWNER' }), evaluation: null },
  ].map((i) => ({ ...i, evaluation: evaluate({ pr: i.pr, now: NOW }) }));
  const md = rankTable(items);
  assert.ok(md.indexOf('#2') < md.indexOf('#1'));
});

function fakeGitHub(comments = []) {
  const calls = [];
  const rec = (name) => async (...a) => { calls.push([name, ...a]); return name === 'listIssueComments' ? comments : {}; };
  return { calls, gh: { removeLabel: rec('removeLabel'), addLabels: rec('addLabels'), listIssueComments: rec('listIssueComments'), createComment: rec('createComment'), updateComment: rec('updateComment'), closePull: rec('closePull') } };
}

test('applyResult: dry-run non scrive nulla', async () => {
  const { gh, calls } = fakeGitHub();
  const item = { pr: pr(), evaluation: evaluate({ pr: pr(), now: NOW }) };
  await applyResult(gh, 'o/r', item, { dryRun: true, closeSpam: true, log: () => {} });
  assert.equal(calls.length, 0);
});

test('applyResult: cambia etichetta, aggiorna il commento esistente, chiude solo se richiesto', async () => {
  const spamPr = pr({ title: 'Update README.md', body: '', headRef: 'patch-1', authorAssociation: 'NONE', additions: 1, deletions: 0, labels: ['pr-filter: ok'] });
  const item = { pr: spamPr, evaluation: evaluate({ pr: spamPr, files: [{ filename: 'README.md' }], author: { createdAt: daysAgo(1) }, now: NOW }) };
  assert.equal(item.evaluation.verdict, 'likely-spam');

  let f = fakeGitHub([{ id: 7, body: `${MARKER}\nvecchio` }]);
  await applyResult(f.gh, 'o/r', item, { log: () => {} });
  const names = f.calls.map((c) => c[0]);
  assert.deepEqual(names, ['removeLabel', 'addLabels', 'listIssueComments', 'updateComment']);
  assert.deepEqual(f.calls[1][3], ['pr-filter: likely-spam']);

  f = fakeGitHub([]);
  await applyResult(f.gh, 'o/r', item, { closeSpam: true, log: () => {} });
  assert.ok(f.calls.some((c) => c[0] === 'createComment'));
  assert.ok(f.calls.some((c) => c[0] === 'closePull'));
});
