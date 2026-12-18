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
  maxOpenPerAuthor: 5,
  trustedUsers: [],
});

/** Controlla la configurazione e restituisce errori leggibili invece di comportamenti strani. */
function validateConfig(config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const errors = [];
  const int = (k, min, max) => {
    const v = cfg[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || !Number.isInteger(v) || v < min || v > max)
      errors.push(`"${k}" deve essere un numero intero tra ${min} e ${max} (ricevuto: ${JSON.stringify(v)}).`);
  };
  int('okThreshold', 0, 100);
  int('spamThreshold', 0, 100);
  int('maxLines', 1, 1e7);
  int('maxFiles', 1, 1e5);
  int('minDescription', 0, 10000);
  int('newAccountDays', 0, 36500);
  int('maxOpenPerAuthor', 1, 1000);
  if (!errors.length && cfg.spamThreshold >= cfg.okThreshold)
    errors.push(`"spamThreshold" (${cfg.spamThreshold}) deve essere minore di "okThreshold" (${cfg.okThreshold}).`);
  if (!Array.isArray(cfg.trustedUsers) || cfg.trustedUsers.some((u) => typeof u !== 'string'))
    errors.push('"trustedUsers" deve essere una lista di nomi utente.');
  if (errors.length) {
    const e = new Error(`Configurazione non valida:\n- ${errors.join('\n- ')}`);
    e.errors = errors;
    throw e;
  }
  return cfg;
}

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

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs)\/|[._-](test|spec)s?\.\w+$|_test\.go$|Tests?\.(java|kt|cs|swift)$/i;

const BINARY_FILE = /\.(exe|dll|so|dylib|bin|jar|war|apk|ipa|msi|dmg|deb|rpm|zip|7z|rar|tar|gz|tgz|bz2|xz|pyc|class|o|a|wasm)$/i;

// Caratteri invisibili o di controllo della direzione del testo ("Trojan Source").
const HIDDEN_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/;

const SPAM_CONTENT =
  /\b(bit\.ly|tinyurl\.com|t\.me|cutt\.ly|goo\.gl|is\.gd|shorturl\.at|rb\.gy)\/|\b(casino|betting|airdrop|crypto giveaway|free (robux|followers|v-?bucks)|buy (followers|likes)|seo services|escort|viagra|loan offer)\b/i;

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

  function tests({ pr, files }) {
    const code = files.filter((f) => !DOC_FILE.test(f.filename) && !TEST_FILE.test(f.filename) && !SENSITIVE_FILE.test(f.filename));
    const lines = code.reduce((n, f) => n + (f.additions || 0) + (f.deletions || 0), 0);
    if (!code.length) return { id: 'tests', status: 'pass', points: 0, reason: 'Nessun file di codice modificato.' };
    if (files.some((f) => TEST_FILE.test(f.filename))) return { id: 'tests', status: 'pass', points: 5, reason: 'Include modifiche ai test.' };
    if (lines >= 50 || (!files.some((f) => f.additions != null) && (pr.additions || 0) >= 50))
      return { id: 'tests', status: 'warn', points: -5, reason: 'Modifica al codice senza test.' };
    return { id: 'tests', status: 'pass', points: 0, reason: 'Modifica al codice piccola, test non indispensabili.' };
  },

  function massDeletion({ pr }) {
    const add = pr.additions || 0;
    const del = pr.deletions || 0;
    if (MAINTAINER.has(pr.authorAssociation)) return { id: 'mass-deletion', status: 'pass', points: 0, reason: 'Autore del team.' };
    if (del >= 300 && del > add * 5)
      return { id: 'mass-deletion', status: 'fail', points: -15, forceReview: true, reason: `Rimuove molto codice (${del} righe tolte, ${add} aggiunte).` };
    return { id: 'mass-deletion', status: 'pass', points: 0, reason: 'Nessuna rimozione massiccia.' };
  },

  function suspiciousContent({ pr, files }) {
    const text = `${pr.title}\n${pr.body || ''}`;
    if (HIDDEN_CHARS.test(text) || files.some((f) => HIDDEN_CHARS.test(f.filename)))
      return { id: 'suspicious-content', status: 'fail', points: -25, forceReview: true, reason: 'Contiene caratteri invisibili o di controllo del testo: possibile tentativo di nascondere qualcosa.' };
    const m = text.match(SPAM_CONTENT);
    if (m) return { id: 'suspicious-content', status: 'fail', points: -25, reason: `Contenuto tipico dello spam ("${m[0].trim()}").` };
    return { id: 'suspicious-content', status: 'pass', points: 0, reason: 'Nessun contenuto sospetto.' };
  },

  function binaryFiles({ pr, files }) {
    if (MAINTAINER.has(pr.authorAssociation)) return { id: 'binary-files', status: 'pass', points: 0, reason: 'Autore del team.' };
    const hits = files.filter((f) => BINARY_FILE.test(f.filename) && f.status !== 'removed').map((f) => f.filename);
    if (hits.length)
      return { id: 'binary-files', status: 'fail', points: -15, forceReview: true, reason: `Aggiunge file binari o eseguibili (${hits.slice(0, 3).join(', ')}${hits.length > 3 ? ', …' : ''}).` };
    return { id: 'binary-files', status: 'pass', points: 0, reason: 'Nessun file binario.' };
  },

  function conflicts({ pr }) {
    if (pr.mergeable === false) return { id: 'conflicts', status: 'warn', points: -5, reason: 'Ha conflitti con il branch principale.' };
    if (pr.mergeable === true) return { id: 'conflicts', status: 'pass', points: 0, reason: 'Nessun conflitto.' };
    return { id: 'conflicts', status: 'info', points: 0, reason: 'Stato dei conflitti non ancora calcolato da GitHub.' };
  },

  function openPrsByAuthor({ pr, authorOpenPrs, config }) {
    if (authorOpenPrs == null) return { id: 'author-open-prs', status: 'info', points: 0, reason: 'Numero di PR aperte dell\'autore non disponibile.' };
    if (authorOpenPrs > config.maxOpenPerAuthor && !KNOWN.has(pr.authorAssociation))
      return { id: 'author-open-prs', status: 'fail', points: -10, reason: `L'autore ha ${authorOpenPrs} PR aperte in questo repository (invio in massa?).` };
    return { id: 'author-open-prs', status: 'pass', points: 0, reason: `L'autore ha ${authorOpenPrs} PR aperte.` };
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
function evaluate({ pr, files = [], author = null, authorOpenPrs = null, now = new Date(), config = {} }) {
  if (!pr || typeof pr !== 'object') throw new Error('evaluate: manca la pull request.');
  const cfg = validateConfig(config);
  const trusted = isTrusted(pr, cfg);
  const ctx = { pr, files: Array.isArray(files) ? files.filter((f) => f && typeof f.filename === 'string') : [], author, authorOpenPrs, now, config: cfg };

  const results = RULES.map((rule) => {
    let r;
    try {
      r = rule(ctx);
    } catch (e) {
      // Una regola rotta non deve mai bloccare la valutazione.
      return { id: rule.name, status: 'info', points: 0, reason: `Regola non valutata (${e.message}).` };
    }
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

module.exports = { evaluate, validateConfig, meaningfulText, DEFAULT_CONFIG, RULE_COUNT: RULES.length, TEST_FILE, BINARY_FILE, HIDDEN_CHARS, SPAM_CONTENT, ISSUE_REF, GENERIC_TITLE, DOC_FILE, SENSITIVE_FILE };
