'use strict';

const { evaluate } = require('./rules');
const { normalizePull } = require('./github');
const { MARKER, commentBody } = require('./report');

const VERDICTS = ['ok', 'needs-review', 'likely-spam'];

/** Scarica i dati di una PR e la valuta. `userCache` evita chiamate ripetute per lo stesso autore. */
async function analyzePull(gh, repo, number, config, userCache = new Map()) {
  const raw = await gh.getPull(repo, number);
  const pr = normalizePull(raw);
  const files = (await gh.listPullFiles(repo, number)).map((f) => ({ filename: f.filename, additions: f.additions, deletions: f.deletions }));
  let author = userCache.get(pr.authorLogin);
  if (author === undefined) {
    try {
      const u = await gh.getUser(pr.authorLogin);
      author = { createdAt: u.created_at };
    } catch {
      author = null;
    }
    userCache.set(pr.authorLogin, author);
  }
  return { pr, evaluation: evaluate({ pr, files, author, config }) };
}

/** Applica etichetta, commento ed eventuale chiusura. In dry-run non scrive nulla. */
async function applyResult(gh, repo, { pr, evaluation }, opts) {
  const { labelPrefix = 'pr-filter', comment = true, closeSpam = false, dryRun = false, log = console.log } = opts;
  const label = `${labelPrefix}: ${evaluation.verdict}`;
  const shouldClose = closeSpam && evaluation.verdict === 'likely-spam' && !pr.draft;
  const actions = [`etichetta "${label}"`];
  if (comment) actions.push('commento');
  if (shouldClose) actions.push('chiusura');

  if (dryRun) {
    log(`[dry-run] #${pr.number}: ${evaluation.score}/100 ${evaluation.verdict} → ${actions.join(', ')}`);
    return;
  }

  for (const v of VERDICTS) {
    const old = `${labelPrefix}: ${v}`;
    if (old !== label && pr.labels.includes(old)) await gh.removeLabel(repo, pr.number, old);
  }
  if (!pr.labels.includes(label)) await gh.addLabels(repo, pr.number, [label]);

  if (comment) {
    const body = commentBody(evaluation, { closed: shouldClose });
    const existing = (await gh.listIssueComments(repo, pr.number)).find((c) => c.body && c.body.startsWith(MARKER));
    if (existing) {
      if (existing.body !== body) await gh.updateComment(repo, existing.id, body);
    } else {
      await gh.createComment(repo, pr.number, body);
    }
  }
  if (shouldClose) await gh.closePull(repo, pr.number);
  log(`#${pr.number}: ${evaluation.score}/100 ${evaluation.verdict} → ${actions.join(', ')}`);
}

module.exports = { analyzePull, applyResult };
