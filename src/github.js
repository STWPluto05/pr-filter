'use strict';

// Client minimo e robusto per l'API REST di GitHub: solo fetch nativo (Node 20+).
// - timeout per ogni richiesta
// - nuovi tentativi con attesa crescente su errori di rete, 5xx, 429 e limiti di frequenza
// - rispetta gli header Retry-After e X-RateLimit-Reset
// - errori chiari con status e messaggio di GitHub

const RETRYABLE = new Set([408, 429, 500, 502, 503, 504]);
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

class GitHubError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
    this.data = data;
  }
}

class GitHub {
  /**
   * @param {string} token  token GitHub (vuoto = anonimo, solo repo pubblici, 60 richieste/ora)
   * @param {object} [opts] apiUrl, timeoutMs, retries, maxWaitMs, sleep, log
   */
  constructor(token, opts = {}) {
    this.token = token || '';
    this.apiUrl = String(opts.apiUrl || process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
    this.timeoutMs = opts.timeoutMs ?? 20000;
    this.retries = opts.retries ?? 4;
    this.maxWaitMs = opts.maxWaitMs ?? 60000;
    this.sleep = opts.sleep || realSleep;
    this.log = opts.log || (() => {});
    this.requestCount = 0;
  }

  /** Quanto aspettare prima di riprovare, o null se non ha senso riprovare. */
  waitFor(res, attempt) {
    const backoff = Math.min(1000 * 2 ** attempt, 16000) + Math.floor(Math.random() * 250);
    if (!res) return backoff; // errore di rete o timeout
    const retryAfter = Number(res.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    if ((res.status === 403 || res.status === 429) && remaining === '0' && reset) {
      return Math.max(0, reset * 1000 - Date.now()) + 1000;
    }
    if (RETRYABLE.has(res.status)) return backoff;
    return null;
  }

  async request(method, path, body) {
    const url = `${this.apiUrl}${path}`;
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      let res = null;
      try {
        this.requestCount++;
        res = await fetch(url, {
          method,
          signal: AbortSignal.timeout(this.timeoutMs),
          headers: {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'pr-filter-action',
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        lastError = new GitHubError(`GitHub API ${method} ${path}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`, 0);
      }

      if (res) {
        if (res.status === 204) return null;
        const text = await res.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = { message: text.slice(0, 200) };
        }
        if (res.ok) return data;
        const msg = (data && data.message) || res.statusText;
        lastError = new GitHubError(`GitHub API ${method} ${path} → ${res.status}: ${msg}`, res.status, data);
        // 403 "secondary rate limit" non ha sempre gli header: riconoscilo dal messaggio.
        const secondary = res.status === 403 && /secondary rate limit|abuse/i.test(msg);
        const wait = secondary ? this.waitFor(null, attempt + 2) : this.waitFor(res, attempt);
        if (wait === null) throw lastError;
        if (wait > this.maxWaitMs) throw new GitHubError(`${lastError.message} (attesa richiesta ${Math.round(wait / 1000)}s, troppo lunga)`, res.status, data);
        if (attempt === this.retries) break;
        this.log(`Riprovo ${method} ${path} tra ${Math.round(wait / 1000)}s (${res.status}).`);
        await this.sleep(wait);
        continue;
      }

      if (attempt === this.retries) break;
      const wait = this.waitFor(null, attempt);
      this.log(`Riprovo ${method} ${path} tra ${Math.round(wait / 1000)}s (${lastError.message}).`);
      await this.sleep(wait);
    }
    throw lastError;
  }

  async paginate(path, maxPages = 10) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      if (!Array.isArray(items)) throw new GitHubError(`Risposta inattesa da ${path}: non è una lista.`, 0, items);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  getPull(repo, n) { return this.request('GET', `/repos/${repo}/pulls/${n}`); }
  listPullFiles(repo, n) { return this.paginate(`/repos/${repo}/pulls/${n}/files`, 30); }
  listOpenPulls(repo, maxPages = 10) { return this.paginate(`/repos/${repo}/pulls?state=open&sort=created&direction=desc`, maxPages); }
  getUser(login) { return this.request('GET', `/users/${encodeURIComponent(login)}`); }
  listIssueComments(repo, n) { return this.paginate(`/repos/${repo}/issues/${n}/comments`); }
  createComment(repo, n, body) { return this.request('POST', `/repos/${repo}/issues/${n}/comments`, { body }); }
  updateComment(repo, id, body) { return this.request('PATCH', `/repos/${repo}/issues/comments/${id}`, { body }); }
  addLabels(repo, n, labels) { return this.request('POST', `/repos/${repo}/issues/${n}/labels`, { labels }); }
  async removeLabel(repo, n, name) {
    try {
      await this.request('DELETE', `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(name)}`);
    } catch (e) {
      if (e.status !== 404) throw e;
    }
  }
  closePull(repo, n) { return this.request('PATCH', `/repos/${repo}/pulls/${n}`, { state: 'closed' }); }
}

/** Converte la risposta dell'API nel formato usato dalle regole. Tollera campi mancanti. */
function normalizePull(p) {
  if (!p || typeof p !== 'object' || !Number.isInteger(p.number)) throw new Error('Dati della pull request non validi.');
  const user = p.user || { login: 'ghost', type: 'User' }; // account eliminati
  return {
    number: p.number,
    title: String(p.title || ''),
    body: p.body == null ? '' : String(p.body),
    state: p.state || 'open',
    merged: !!p.merged,
    locked: !!p.locked,
    draft: !!p.draft,
    url: p.html_url || '',
    headRef: (p.head && p.head.ref) || '',
    headIsFork: !!(p.head && p.head.repo && p.base && p.base.repo && p.head.repo.full_name !== p.base.repo.full_name),
    authorLogin: user.login,
    authorType: user.type,
    authorAssociation: p.author_association || 'NONE',
    additions: Number(p.additions) || 0,
    deletions: Number(p.deletions) || 0,
    changedFiles: Number(p.changed_files) || 0,
    commits: Number(p.commits) || 0,
    mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
    createdAt: p.created_at,
    labels: (p.labels || []).map((l) => (typeof l === 'string' ? l : l.name)),
  };
}

module.exports = { GitHub, GitHubError, normalizePull };
