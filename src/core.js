'use strict';

const { evaluate } = require('./rules');
const { normalizePull } = require('./github');
const { MARKER, commentBody } = require('./report');

const VERDICTS = ['ok', 'needs-review', 'likely-spam'];

/** Conta le PR aperte per autore (una sola lettura dell'elenco, riusata). */
function countByAuthor(openPulls) {
  const m = new Map();
  for (const p of openPulls) {
    const login = p.user && p.user.login;
    if (login) m.set(login, (m.get(login) || 0) + 1);
  }
  return m;
}

/**
 * Scarica i dati di una PR e la valuta.
 * ctx: { userCache, openCounts } per non ripetere chiamate già fatte.
 */
async function analyzePull(gh, repo, number, config, ctx = {}) {
  const userCache = ctx.userCache || new Map();
  const pr = normalizePull(await gh.getPull(repo, number));
  const files = (await gh.listPullFiles(repo, number)).map((f) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
  }));

  let author = userCache.get(pr.authorLogin);
  if (author === undefined) {
    try {
      const u = await gh.getUser(pr.authorLogin);
      author = { createdAt: u.created_at, publicRepos: u.public_repos, followers: u.followers };
    } catch {
      author = null; // utente eliminato o non leggibile: la regola lo segnala come "non disponibile"
    }
    userCache.set(pr.authorLogin, author);
  }

  let authorOpenPrs = null;
  try {
    if (!ctx.openCounts) ctx.openCounts = countByAuthor(await gh.listOpenPulls(repo, 5));
    authorOpenPrs = ctx.openCounts.get(pr.authorLogin) || (pr.state === 'open' ? 1 : 0);
  } catch {
    authorOpenPrs = null;
  }

  return { pr, files, evaluation: evaluate({ pr, files, author, authorOpenPrs, config }) };
}

const isPermissionError = (e) => e && (e.status === 403 || e.status === 401) && !/rate limit/i.test(e.message);

/**
 * Applica etichetta, commento ed eventuale chiusura. In dry-run non scrive nulla.
 * Ogni passo è indipendente: se uno fallisce per permessi, gli altri vengono comunque tentati.
 * Restituisce l'elenco dei passi falliti.
 */
async function applyResult(gh, repo, { pr, evaluation }, opts) {
  const { labelPrefix = 'pr-filter', comment = true, closeSpam = false, dryRun = false, log = console.log, warn = log } = opts;
  const label = `${labelPrefix}: ${evaluation.verdict}`;
  const shouldClose = closeSpam && evaluation.verdict === 'likely-spam' && !pr.draft && pr.state === 'open';
  const actions = [`etichetta "${label}"`];
  if (comment) actions.push('commento');
  if (shouldClose) actions.push('chiusura');

  if (dryRun) {
    log(`[dry-run] #${pr.number}: ${evaluation.score}/100 ${evaluation.verdict} → ${actions.join(', ')}`);
    return [];
  }

  const failed = [];
  const step = async (name, fn) => {
    try {
      await fn();
    } catch (e) {
      failed.push(name);
      const hint = isPermissionError(e)
        ? ' Controlla che il workflow abbia "pull-requests: write" e "issues: write" e usi pull_request_target per le PR dai fork.'
        : '';
      warn(`#${pr.number}: ${name} non riuscito: ${e.message}.${hint}`);
      if (!isPermissionError(e) && e.status !== 404 && e.status !== 422) throw e;
    }
  };

  await step('etichetta', async () => {
    for (const v of VERDICTS) {
      const old = `${labelPrefix}: ${v}`;
      if (old !== label && pr.labels.includes(old)) await gh.removeLabel(repo, pr.number, old);
    }
    if (!pr.labels.includes(label)) await gh.addLabels(repo, pr.number, [label]);
  });

  if (comment && !pr.locked) {
    await step('commento', async () => {
      const body = commentBody(evaluation, { closed: shouldClose });
      const existing = (await gh.listIssueComments(repo, pr.number)).find((c) => c.body && c.body.startsWith(MARKER));
      if (existing) {
        if (existing.body !== body) await gh.updateComment(repo, existing.id, body);
      } else {
        await gh.createComment(repo, pr.number, body);
      }
    });
  }
  if (shouldClose) await step('chiusura', () => gh.closePull(repo, pr.number));

  log(`#${pr.number}: ${evaluation.score}/100 ${evaluation.verdict} → ${actions.join(', ')}${failed.length ? ` (non riusciti: ${failed.join(', ')})` : ''}`);
  return failed;
}

/** Esegue fn su ogni elemento con al massimo `limit` operazioni in parallelo, mantenendo l'ordine. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

module.exports = { analyzePull, applyResult, mapLimit, countByAuthor };
