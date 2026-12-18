'use strict';

// Prova completa dell'action contro un finto server API GitHub locale.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const MAIN = path.join(__dirname, '..', 'src', 'main.js');
const old = new Date(Date.now() - 2000 * 86400000).toISOString();
const fresh = new Date(Date.now() - 2 * 86400000).toISOString();

const PULLS = {
  1: { number: 1, title: 'Update README.md', body: null, draft: false, html_url: 'https://github.com/o/r/pull/1',
    head: { ref: 'patch-1', repo: { full_name: 'spammer/r' } }, base: { repo: { full_name: 'o/r' } },
    user: { login: 'spammer', type: 'User' }, author_association: 'FIRST_TIME_CONTRIBUTOR', additions: 1, deletions: 1, changed_files: 1, labels: [] },
  2: { number: 2, title: 'Fix crash when config file is missing', body: 'Handle ENOENT and fall back to defaults. Fixes #5', draft: false,
    html_url: 'https://github.com/o/r/pull/2', head: { ref: 'fix-config', repo: { full_name: 'dev/r' } }, base: { repo: { full_name: 'o/r' } },
    user: { login: 'dev', type: 'User' }, author_association: 'CONTRIBUTOR', additions: 20, deletions: 3, changed_files: 2, labels: [] },
};
PULLS[3] = { ...PULLS[1], number: 3, state: 'closed' };
const FILES = { 3: [], 1: [{ filename: 'README.md', additions: 1, deletions: 1 }], 2: [{ filename: 'src/config.js' }, { filename: 'test/config.test.js' }] };
const USERS = { spammer: { created_at: fresh }, dev: { created_at: old } };

function startServer() {
  const writes = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const page = Number(url.searchParams.get('page') || 1);
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(data === undefined ? '' : JSON.stringify(data)); };
      let m;
      if (req.method !== 'GET') writes.push({ method: req.method, path: url.pathname, body: body ? JSON.parse(body) : null });
      if (req.method === 'GET' && url.pathname === '/repos/o/r/pulls') return send(200, page === 1 ? Object.values(PULLS).filter((p) => p.state !== 'closed') : []);
      if (req.method === 'GET' && (m = url.pathname.match(/^\/repos\/o\/r\/pulls\/(\d+)$/))) return send(200, PULLS[m[1]]);
      if (req.method === 'GET' && (m = url.pathname.match(/^\/repos\/o\/r\/pulls\/(\d+)\/files$/))) return send(200, page === 1 ? FILES[m[1]] : []);
      if (req.method === 'GET' && (m = url.pathname.match(/^\/users\/(.+)$/))) return send(200, USERS[m[1]]);
      if (req.method === 'GET' && url.pathname.endsWith('/comments')) return send(200, []);
      if (req.method === 'DELETE') return send(204);
      return send(req.method === 'POST' ? 201 : 200, {});
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, writes, url: `http://127.0.0.1:${server.address().port}` })));
}

function runAction(apiUrl, inputs, event) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prf-'));
  const eventPath = path.join(dir, 'event.json');
  fs.writeFileSync(eventPath, JSON.stringify(event || {}));
  const env = { PATH: process.env.PATH, GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: eventPath,
    GITHUB_OUTPUT: path.join(dir, 'out'), GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), 'INPUT_GITHUB-TOKEN': 't' };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  return new Promise((resolve) => execFile(process.execPath, [MAIN], { env }, (err, stdout) => {
    const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
    resolve({ code: err ? err.code : 0, stdout, output: read('out'), summary: read('summary') });
  }));
}

test('single: etichetta e commenta la PR spam, non la chiude di default', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, {}, { pull_request: { number: 1 } });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.output, /verdict=likely-spam/);
    assert.ok(s.writes.some((w) => w.method === 'POST' && w.path.endsWith('/labels') && w.body.labels[0] === 'pr-filter: likely-spam'));
    assert.ok(s.writes.some((w) => w.method === 'POST' && w.path.endsWith('/comments')));
    assert.ok(!s.writes.some((w) => w.method === 'PATCH' && w.path === '/repos/o/r/pulls/1'));
  } finally { s.server.close(); }
});

test('single con close-spam: chiude la PR', async () => {
  const s = await startServer();
  try {
    await runAction(s.url, { 'close-spam': 'true' }, { pull_request: { number: 1 } });
    assert.ok(s.writes.some((w) => w.method === 'PATCH' && w.path === '/repos/o/r/pulls/1' && w.body.state === 'closed'));
  } finally { s.server.close(); }
});

test('rank: tabella ordinata nel riepilogo, nessuna scrittura', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, {}, {});
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.output, /^count=2$/m);
    assert.ok(r.summary.indexOf('#2') < r.summary.indexOf('#1'));
    assert.equal(s.writes.length, 0);
  } finally { s.server.close(); }
});

test('dry-run: nessuna scrittura', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, { 'dry-run': 'true', 'close-spam': 'true' }, { pull_request: { number: 1 } });
    assert.match(r.stdout, /\[dry-run\] #1/);
    assert.equal(s.writes.length, 0);
  } finally { s.server.close(); }
});

test('input non validi: errore chiaro, nessuna scrittura', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, { 'ok-threshold': 'tanto' }, { pull_request: { number: 1 } });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /::error::Input "ok-threshold" non valido/);
    const r2 = await runAction(s.url, { 'spam-threshold': '80' }, { pull_request: { number: 1 } });
    assert.match(r2.stdout, /minore di "okThreshold"/);
    const r3 = await runAction(s.url, { 'close-spam': 'forse' }, { pull_request: { number: 1 } });
    assert.match(r3.stdout, /close-spam/);
    assert.equal(s.writes.length, 0);
  } finally { s.server.close(); }
});

test('PR chiusa: saltata senza scrivere', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, {}, { pull_request: { number: 3 } });
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.output, /verdict=skipped/);
    assert.equal(s.writes.length, 0);
  } finally { s.server.close(); }
});

test('fail-on-spam: il job fallisce sulle PR spam', async () => {
  const s = await startServer();
  try {
    const r = await runAction(s.url, { 'fail-on-spam': 'true', 'dry-run': 'true' }, { pull_request: { number: 1 } });
    assert.equal(r.code, 1);
    assert.match(r.stdout, /fail-on-spam/);
  } finally { s.server.close(); }
});
