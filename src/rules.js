'use strict';

// Motore di regole: funzioni pure, nessun accesso alla rete.
// Ogni regola riceve il contesto normalizzato e restituisce
// { id, status: 'pass'|'warn'|'fail'|'info'|'skip', points, reason }.

const DEFAULT_CONFIG = Object.freeze({
  okThreshold: 60,
  spamThreshold: 25,
  maxLines: 1000,
  maxFiles: 50,
  minDescription: 30,
  newAccountDays: 30,
  trustedUsers: [],
});

const NEWCOMER = new Set(['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', 'MANNEQUIN']);
const MAINTAINER = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const KNOWN = new Set([...MAINTAINER, 'CONTRIBUTOR']);

const ISSUE_REF =
  /\b(close[sd]?|fix(e[sd])?|resolve[sd]?|refs?|related to|see|part of)\b[:\s]+([\w.-]+\/[\w.-]+)?#\d+|https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+|(^|\s)#\d+\b/i;

const GENERIC_TITLE =
  /^(update|edit|change|modify|create|add|delete|fix|test|patch|changes?|updates?|wip|pr|pull request|readme|minor|typo|new)( (the )?[\w./-]+(\.\w+)?)?( ?\d+)?$/i;

const DOC_FILE = /(^|\/)(docs?|documentation)\/|\.(md|mdx|markdown|rst|txt|adoc)$|(^|\/)(LICENSE|AUTHORS|CONTRIBUTORS|CHANGELOG|README)(\.\w+)?$/i;

const SENSITIVE_FILE =
  /^\.github\/(workflows|actions)\/|(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock)$|(^|\/)(Dockerfile|Makefile|setup\.py|setup\.cfg|build\.gradle(\.kts)?|\.npmrc|\.pypirc)$|\.(sh|ps1|bat)$/i;

/** Ripulisce la descrizione da commenti HTML, titoli e checkbox vuote del template. */
function meaningfulText(body) {
  return String(body || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .filter((l) => !/^\s*#{1,6}\s/.test(l))
    .filter((l) => !/^\s*[-*]\s*\[ \]/.test(l))
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
}

function daysBetween(fromIso, now) {
  return (now.getTime() - new Date(fromIso).getTime()) / 86400000;
}

const RULES = [
  function linkedIssue({ pr }) {
    const text = `${pr.title}\n${pr.body || ''}`;
    return ISSUE_REF.test(text)
      ? { id: 'linked-issue', status: 'pass', points: 15, reason: 'Collegata a una issue.' }
      : { id: 'linked-issue', status: 'fail', points: -10, reason: 'Nessuna issue collegata (es. "Fixes #123").' };
  },

  function description({ pr, config }) {
    const raw = String(pr.body || '').trim();
    const text = meaningfulText(raw);
    if (!raw) return { id: 'description', status: 'fail', points: -20, reason: 'Descrizione vuota.' };
    if (!text) return { id: 'description', status: 'fail', points: -15, reason: 'Il template della PR è stato lasciato vuoto.' };
    if (text.length < config.minDescription)
      return { id: 'description', status: 'warn', points: -10, reason: `Descrizione molto corta (${text.length} caratteri).` };
    return { id: 'description', status: 'pass', points: 5, reason: 'Descrizione presente.' };
  },

  function size({ pr, config }) {
    const lines = (pr.additions || 0) + (pr.deletions || 0);
    const files = pr.changedFiles || 0;
    const label = `${files} file, +${pr.additions || 0}/-${pr.deletions || 0}`;
    if (lines > config.maxLines || files > config.maxFiles)
      return { id: 'size', status: 'fail', points: -15, reason: `Modifica molto grande (${label}): difficile da revisionare.` };
    if (lines <= 50) return { id: 'size', status: 'pass', points: 5, reason: `Modifica piccola (${label}).` };
    return { id: 'size', status: 'pass', points: 0, reason: `Dimensione ragionevole (${label}).` };
  },

  function authorAssociation({ pr }) {
    const a = pr.authorAssociation || 'NONE';
    if (MAINTAINER.has(a)) return { id: 'author', status: 'pass', points: 20, reason: `Autore del team (${a}).` };
    if (a === 'CONTRIBUTOR') return { id: 'author', status: 'pass', points: 15, reason: 'Autore che ha già contribuito al progetto.' };
    return { id: 'author', status: 'warn', points: -5, reason: 'Primo contributo a questo progetto: benvenuto!' };
  },

  function accountAge({ author, now, config }) {
    if (!author || !author.createdAt)
      return { id: 'account-age', status: 'info', points: 0, reason: 'Età dell\'account non disponibile.' };
    const days = Math.floor(daysBetween(author.createdAt, now));
    if (days < 7) return { id: 'account-age', status: 'fail', points: -20, reason: `Account GitHub creato ${days} giorni fa.` };
    if (days < config.newAccountDays)
      return { id: 'account-age', status: 'warn', points: -10, reason: `Account GitHub recente (${days} giorni).` };
    return { id: 'account-age', status: 'pass', points: 0, reason: `Account GitHub di ${days} giorni.` };
  },

  function title({ pr }) {
    const t = String(pr.title || '').trim();
    if (GENERIC_TITLE.test(t)) return { id: 'title', status: 'fail', points: -10, reason: `Titolo generico ("${t}").` };
    if (t.length < 10) return { id: 'title', status: 'warn', points: -5, reason: 'Titolo troppo corto.' };
    return { id: 'title', status: 'pass', points: 0, reason: 'Titolo descrittivo.' };
  },

  function branch({ pr }) {
    const ref = pr.headRef || '';
    if (/^patch-\d+$/i.test(ref))
      return { id: 'branch', status: 'warn', points: -5, reason: `Branch creato in automatico dall'editor web ("${ref}").` };
    if (pr.headIsFork && /^(main|master)$/i.test(ref))
      return { id: 'branch', status: 'warn', points: -5, reason: `PR aperta dal branch "${ref}" del fork.` };
    return { id: 'branch', status: 'pass', points: 0, reason: `Branch dedicato ("${ref}").` };
  },

  function trivialDocsFromNewcomer({ pr, files }) {
    const lines = (pr.additions || 0) + (pr.deletions || 0);
    const newcomer = NEWCOMER.has(pr.authorAssociation || 'NONE');
    const onlyDocs = files.length > 0 && files.every((f) => DOC_FILE.test(f.filename));
    if (newcomer && onlyDocs && lines <= 10)
      return {
        id: 'trivial-docs',
        status: 'fail',
        points: -15,
        reason: 'Modifica minima solo alla documentazione da un nuovo contributore (schema frequente nello spam).',
      };
    return { id: 'trivial-docs', status: 'pass', points: 0, reason: 'Non è una modifica banale alla sola documentazione.' };
  },

  function sensitiveFiles({ pr, files }) {
    if (MAINTAINER.has(pr.authorAssociation)) return { id: 'sensitive-files', status: 'pass', points: 0, reason: 'Autore del team.' };
    const hits = files.map((f) => f.filename).filter((n) => SENSITIVE_FILE.test(n));
    if (hits.length)
      return {
        id: 'sensitive-files',
        status: 'warn',
        points: -5,
        forceReview: true,
        reason: `Modifica file sensibili (${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''}): controllare con attenzione.`,
      };
    return { id: 'sensitive-files', status: 'pass', points: 0, reason: 'Nessun file sensibile modificato.' };
  },

  function draft({ pr }) {
    return pr.draft
      ? { id: 'draft', status: 'info', points: 0, reason: 'PR in bozza (draft).' }
      : { id: 'draft', status: 'pass', points: 0, reason: 'PR pronta per la revisione.' };
  },
];

function isTrusted(pr, config) {
  const login = String(pr.authorLogin || '').toLowerCase();
  return (
    pr.authorType === 'Bot' ||
    login.endsWith('[bot]') ||
    config.trustedUsers.map((u) => u.toLowerCase()).includes(login)
  );
}

/**
 * Valuta una PR.
 * @param {object} input { pr, files, author, now?, config? }
 * @returns {{ score:number, verdict:'ok'|'needs-review'|'likely-spam', trusted:boolean, results:object[] }}
 */
function evaluate({ pr, files = [], author = null, now = new Date(), config = {} }) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const trusted = isTrusted(pr, cfg);
  const ctx = { pr, files, author, now, config: cfg };

  const results = RULES.map((rule) => {
    const r = rule(ctx);
    if (trusted && r.points < 0) return { ...r, status: 'skip', points: 0, forceReview: false, reason: `${r.reason} (ignorato: autore fidato)` };
    return r;
  });

  const raw = 50 + results.reduce((s, r) => s + r.points, 0);
  const score = Math.max(0, Math.min(100, raw));

  let verdict = score >= cfg.okThreshold ? 'ok' : score < cfg.spamThreshold ? 'likely-spam' : 'needs-review';
  // Chi fa già parte del progetto non viene mai etichettato come spam.
  if (verdict === 'likely-spam' && KNOWN.has(pr.authorAssociation)) verdict = 'needs-review';
  // File sensibili: mai "ok" automatico.
  if (verdict === 'ok' && results.some((r) => r.forceReview)) verdict = 'needs-review';
  if (trusted) verdict = 'ok';

  return { score, verdict, trusted, results };
}

module.exports = { evaluate, meaningfulText, DEFAULT_CONFIG, ISSUE_REF, GENERIC_TITLE, DOC_FILE, SENSITIVE_FILE };
