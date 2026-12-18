'use strict';

// Client minimo per l'API REST di GitHub, solo fetch nativo (Node 18+).

class GitHub {
  constructor(token, { apiUrl = process.env.GITHUB_API_URL || 'https://api.github.com' } = {}) {
    this.token = token || ''; // senza token: solo lettura su repo pubblici, 60 richieste/ora
    this.apiUrl = apiUrl.replace(/\/$/, '');
  }

  async request(method, path, body) {
    const res = await fetch(`${this.apiUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'pr-filter-action',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const err = new Error(`GitHub API ${method} ${path} → ${res.status}: ${data && data.message}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async paginate(path, maxPages = 10) {
    const out = [];
    const sep = path.includes('?') ? '&' : '?';
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.request('GET', `${path}${sep}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  getPull(repo, n) { return this.request('GET', `/repos/${repo}/pulls/${n}`); }
  listPullFiles(repo, n) { return this.paginate(`/repos/${repo}/pulls/${n}/files`, 30); }
  listOpenPulls(repo) { return this.paginate(`/repos/${repo}/pulls?state=open&sort=created&direction=desc`); }
  getUser(login) { return this.request('GET', `/users/${encodeURIComponent(login)}`); }
  listIssueComments(repo, n) { return this.paginate(`/repos/${repo}/issues/${n}/comments`); }
  createComment(repo, n, body) { return this.request('POST', `/repos/${repo}/issues/${n}/comments`, { body }); }
  updateComment(repo, id, body) { return this.request('PATCH', `/repos/${repo}/issues/comments/${id}`, { body }); }
  addLabels(repo, n, labels) { return this.request('POST', `/repos/${repo}/issues/${n}/labels`, { labels }); }
  removeLabel(repo, n, name) {
    return this.request('DELETE', `/repos/${repo}/issues/${n}/labels/${encodeURIComponent(name)}`).catch((e) => {
      if (e.status !== 404) throw e;
    });
  }
  closePull(repo, n) { return this.request('PATCH', `/repos/${repo}/pulls/${n}`, { state: 'closed' }); }
}

/** Converte la risposta dell'API nel formato usato dalle regole. */
function normalizePull(p) {
  return {
    number: p.number,
    title: p.title,
    body: p.body,
    draft: !!p.draft,
    url: p.html_url,
    headRef: p.head && p.head.ref,
    headIsFork: !!(p.head && p.head.repo && p.base && p.base.repo && p.head.repo.full_name !== p.base.repo.full_name),
    authorLogin: p.user && p.user.login,
    authorType: p.user && p.user.type,
    authorAssociation: p.author_association,
    additions: p.additions,
    deletions: p.deletions,
    changedFiles: p.changed_files,
    createdAt: p.created_at,
    labels: (p.labels || []).map((l) => l.name),
  };
}

module.exports = { GitHub, normalizePull };
