'use strict';

// Entrypoint della GitHub Action.
const fs = require('fs');
const { GitHub } = require('./github');
const { validateConfig } = require('./rules');
const { analyzePull, applyResult, mapLimit, countByAuthor } = require('./core');
const { rankTable } = require('./report');

function input(name, fallback = '') {
  const v = process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}
function bool(name, d) {
  const v = input(name, String(d)).toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(v)) return true;
  if (['false', '0', 'no', 'off'].includes(v)) return false;
  throw new Error(`Input "${name}" non valido: usa true o false (ricevuto "${v}").`);
}
function num(name, d) {
  const raw = input(name, String(d));
  const n = Number(raw);
  if (!/^-?\d+(\.\d+)?$/.test(raw) || !Number.isFinite(n)) throw new Error(`Input "${name}" non valido: deve essere un numero (ricevuto "${raw}").`);
  return n;
}

// Valori su una riga: niente a capo che potrebbero iniettare altri output.
const oneLine = (v) => String(v).replace(/[\r\n]+/g, ' ');
function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${oneLine(value)}\n`);
}
function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`);
  else console.log(md);
}
const warn = (m) => console.log(`::warning::${oneLine(m)}`);

function readConfig() {
  return validateConfig({
    okThreshold: num('ok-threshold', 60),
    spamThreshold: num('spam-threshold', 25),
    maxLines: num('max-lines', 1000),
    maxFiles: num('max-files', 50),
    minDescription: num('min-description', 30),
    newAccountDays: num('new-account-days', 30),
    maxOpenPerAuthor: num('max-open-per-author', 5),
    trustedUsers: input('trusted-users').split(/[\s,]+/).filter(Boolean),
  });
}

async function run() {
  const token = input('github-token', process.env.GITHUB_TOKEN || '');
  const repo = input('repository', process.env.GITHUB_REPOSITORY || '');
  if (!token) throw new Error('Token GitHub mancante (input github-token).');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Repository non valido: "${repo}" (atteso owner/nome).`);

  const config = readConfig();
  const opts = {
    labelPrefix: input('label-prefix', 'pr-filter'),
    comment: bool('comment', true),
    closeSpam: bool('close-spam', false),
    dryRun: bool('dry-run', false),
    warn,
  };
  if (opts.labelPrefix.length > 30 || /[,\n]/.test(opts.labelPrefix)) throw new Error('Input "label-prefix" non valido (max 30 caratteri, niente virgole).');
  const failOnSpam = bool('fail-on-spam', false);

  let event = {};
  if (process.env.GITHUB_EVENT_PATH && fs.existsSync(process.env.GITHUB_EVENT_PATH)) {
    try {
      event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    } catch {
      warn('Impossibile leggere il file dell\'evento: proseguo senza.');
    }
  }
  const prNumber = num('pr-number', event.pull_request ? event.pull_request.number : 0);
  let mode = input('mode', 'auto');
  if (mode === 'auto') mode = prNumber ? 'single' : 'rank';

  const gh = new GitHub(token, { log: (m) => console.log(m) });

  if (mode === 'single') {
    if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('Modalità "single" senza un numero di PR valido.');
    const item = await analyzePull(gh, repo, prNumber, config);
    if (item.pr.state !== 'open') {
      console.log(`PR #${prNumber} non è aperta (${item.pr.merged ? 'unita' : 'chiusa'}): niente da fare.`);
      setOutput('verdict', 'skipped');
      return;
    }
    await applyResult(gh, repo, item, opts);
    setOutput('score', item.evaluation.score);
    setOutput('verdict', item.evaluation.verdict);
    summary(rankTable([item]));
    console.log(`Richieste API usate: ${gh.requestCount}`);
    if (failOnSpam && item.evaluation.verdict === 'likely-spam') {
      console.log('::error::PR classificata come likely-spam (fail-on-spam attivo).');
      process.exitCode = 1;
    }
    return;
  }

  if (mode !== 'rank') throw new Error(`Modalità sconosciuta: "${mode}" (usa auto, single o rank).`);
  const maxPrs = num('max-prs', 100);
  if (!Number.isInteger(maxPrs) || maxPrs < 1 || maxPrs > 1000) throw new Error('Input "max-prs" deve essere tra 1 e 1000.');
  const applyInRank = bool('apply-in-rank', false);

  const open = await gh.listOpenPulls(repo, Math.ceil(maxPrs / 100));
  const ctx = { userCache: new Map(), openCounts: null };
  ctx.openCounts = countByAuthor(open);

  const results = await mapLimit(open.slice(0, maxPrs), 4, async (p) => {
    try {
      const item = await analyzePull(gh, repo, p.number, config, ctx);
      if (applyInRank) await applyResult(gh, repo, item, opts);
      return item;
    } catch (e) {
      warn(`PR #${p.number} saltata: ${e.message}`);
      return null;
    }
  });
  const items = results.filter(Boolean);
  summary(rankTable(items));
  setOutput('count', items.length);
  setOutput('spam-count', items.filter((i) => i.evaluation.verdict === 'likely-spam').length);
  console.log(`Valutate ${items.length}/${Math.min(open.length, maxPrs)} PR, richieste API usate: ${gh.requestCount}`);
  if (items.length < Math.min(open.length, maxPrs)) process.exitCode = items.length ? 0 : 1;
}

run().catch((e) => {
  for (const line of String(e.message).split('\n')) console.log(`::error::${line}`);
  process.exitCode = 1;
});
