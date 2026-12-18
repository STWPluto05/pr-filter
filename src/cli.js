#!/usr/bin/env node
'use strict';

// Prova in locale, sola lettura:
//   GITHUB_TOKEN=... node src/cli.js owner/repo          → classifica tutte le PR aperte
//   GITHUB_TOKEN=... node src/cli.js owner/repo 123      → dettaglio di una PR
// Funziona anche senza token sui repo pubblici (limite: 60 richieste/ora).

const { GitHub } = require('./github');
const { analyzePull } = require('./core');
const { rankTable, commentBody } = require('./report');

async function main() {
  const [repo, number] = process.argv.slice(2);
  if (!repo || !repo.includes('/')) {
    console.error('Uso: node src/cli.js owner/repo [numero-pr]');
    process.exit(2);
  }
  const gh = new GitHub(process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '');

  if (number) {
    const item = await analyzePull(gh, repo, Number(number), {});
    console.log(commentBody(item.evaluation));
    return;
  }
  const open = await gh.listOpenPulls(repo);
  const cache = new Map();
  const items = [];
  for (const p of open.slice(0, Number(process.env.MAX_PRS || 30))) items.push(await analyzePull(gh, repo, p.number, {}, cache));
  console.log(rankTable(items));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
