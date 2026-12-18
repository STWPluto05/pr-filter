'use strict';

// Entrypoint della GitHub Action.
const fs = require('fs');
const { GitHub } = require('./github');
const { analyzePull, applyResult } = require('./core');
const { rankTable } = require('./report');

function input(name, fallback = '') {
  const v = process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return v === undefined || v === '' ? fallback : v.trim();
}
const bool = (name, d) => /^(true|1|yes)$/i.test(input(name, String(d)));
const num = (name, d) => {
  const n = Number(input(name, String(d)));
  if (!Number.isFinite(n)) throw new Error(`Input "${name}" non valido: deve essere un numero.`);
  return n;
};

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  else console.log(md);
}

async function run() {
  const token = input('github-token', process.env.GITHUB_TOKEN);
  const repo = input('repository', process.env.GITHUB_REPOSITORY);
  const config = {
    okThreshold: num('ok-threshold', 60),
    spamThreshold: num('spam-threshold', 25),
    maxLines: num('max-lines', 1000),
    maxFiles: num('max-files', 50),
    minDescription: num('min-description', 30),
    newAccountDays: num('new-account-days', 30),
    trustedUsers: input('trusted-users').split(/[\s,]+/).filter(Boolean),
  };
  const opts = {
    labelPrefix: input('label-prefix', 'pr-filter'),
    comment: bool('comment', true),
    closeSpam: bool('close-spam', false),
    dryRun: bool('dry-run', false),
  };

  const event = process.env.GITHUB_EVENT_PATH && fs.existsSync(process.env.GITHUB_EVENT_PATH)
    ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
    : {};
  const prNumber = Number(input('pr-number', event.pull_request ? event.pull_request.number : 0));
  let mode = input('mode', 'auto');
  if (mode === 'auto') mode = prNumber ? 'single' : 'rank';

  if (!token) throw new Error('Token GitHub mancante (input github-token).');
  const gh = new GitHub(token);

  if (mode === 'single') {
    if (!prNumber) throw new Error('Modalità "single" senza numero di PR.');
    const item = await analyzePull(gh, repo, prNumber, config);
    await applyResult(gh, repo, item, opts);
    setOutput('score', item.evaluation.score);
    setOutput('verdict', item.evaluation.verdict);
    summary(rankTable([item]));
    return;
  }

  if (mode !== 'rank') throw new Error(`Modalità sconosciuta: "${mode}" (usa auto, single o rank).`);
  const maxPrs = num('max-prs', 100);
  const open = (await gh.listOpenPulls(repo)).slice(0, maxPrs);
  const cache = new Map();
  const items = [];
  for (const p of open) {
    try {
      const item = await analyzePull(gh, repo, p.number, config, cache);
      items.push(item);
      if (bool('apply-in-rank', false)) await applyResult(gh, repo, item, opts);
    } catch (e) {
      console.log(`::warning::PR #${p.number} saltata: ${e.message}`);
    }
  }
  summary(rankTable(items));
  setOutput('count', items.length);
}

run().catch((e) => {
  console.log(`::error::${e.message}`);
  process.exitCode = 1;
});
