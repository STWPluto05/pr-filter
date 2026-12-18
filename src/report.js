'use strict';

const MARKER = '<!-- pr-filter-report -->';
const ICON = { pass: '✅', warn: '⚠️', fail: '❌', info: 'ℹ️', skip: '⏭️' };
const VERDICT_TEXT = {
  ok: '✅ **Sembra a posto.** Grazie per il contributo!',
  'needs-review': '👀 **Da controllare.** Alcuni punti qui sotto potrebbero rallentare la revisione.',
  'likely-spam': '🚫 **Probabilmente non pronta.** Se è un contributo in buona fede, sistemare i punti qui sotto aiuta molto i maintainer.',
};

function commentBody(evaluation, { closed = false } = {}) {
  const rows = evaluation.results
    .map((r) => `| ${ICON[r.status] || ''} | \`${r.id}\` | ${r.points > 0 ? '+' : ''}${r.points} | ${r.reason.replace(/\|/g, '\\|')} |`)
    .join('\n');
  return [
    MARKER,
    `### PR Filter: punteggio ${evaluation.score}/100`,
    '',
    VERDICT_TEXT[evaluation.verdict],
    closed ? '\n> Questa PR è stata chiusa automaticamente. Un maintainer può riaprirla in qualsiasi momento.' : '',
    '',
    '| | Regola | Punti | Dettaglio |',
    '|---|---|---|---|',
    rows,
    '',
    '<sub>Controllo automatico con regole semplici e trasparenti. Non è un giudizio sulla persona: un maintainer leggerà comunque la PR.</sub>',
  ].join('\n');
}

function rankTable(items) {
  const sorted = [...items].sort((a, b) => b.evaluation.score - a.evaluation.score || a.pr.number - b.pr.number);
  const icon = { ok: '✅', 'needs-review': '👀', 'likely-spam': '🚫' };
  const lines = sorted.map(({ pr, evaluation: e }) => {
    const issues = e.results.filter((r) => r.points < 0).map((r) => r.id).join(', ') || '-';
    const title = String(pr.title).replace(/\|/g, '\\|').slice(0, 70);
    return `| ${e.score} | ${icon[e.verdict]} ${e.verdict} | [#${pr.number}](${pr.url}) ${title}${pr.draft ? ' _(draft)_' : ''} | @${pr.authorLogin} | ${issues} |`;
  });
  const count = (v) => sorted.filter((x) => x.evaluation.verdict === v).length;
  return [
    `## PR Filter: ${sorted.length} pull request aperte`,
    '',
    `✅ ok: ${count('ok')} · 👀 da controllare: ${count('needs-review')} · 🚫 probabile spam: ${count('likely-spam')}`,
    '',
    '| Punteggio | Verdetto | PR | Autore | Problemi |',
    '|---|---|---|---|---|',
    ...lines,
  ].join('\n');
}

module.exports = { MARKER, commentBody, rankTable };
