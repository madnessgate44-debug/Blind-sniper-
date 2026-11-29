export const TOOLS = [
  {
    name: 'list_repositories',
    description: 'List public repositories for the configured owner.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'GitHub owner username/org (defaults to GH_OWNER env var)' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'inspect_repository',
    description: 'Get metadata and stats for a specific repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' }
      },
      required: ['repo'],
      additionalProperties: false
    }
  },
  {
    name: 'read_file',
    description: 'Read and decode a text file from a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string' },
        ref: { type: 'string', description: 'Git ref, branch, or commit SHA' }
      },
      required: ['repo', 'path'],
      additionalProperties: false
    }
  },
  {
    name: 'search_code',
    description: 'Requires a configured GitHub read token; otherwise returns search_code_unavailable_no_github_read_token. Search code within a repository using GitHub code search query.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        query: { type: 'string' }
      },
      required: ['repo', 'query'],
      additionalProperties: false
    }
  },
  {
    name: 'list_issues',
    description: 'List issues for a repository (excludes pull requests).',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        limit: { type: 'number', minimum: 1, maximum: 30 }
      },
      required: ['repo'],
      additionalProperties: false
    }
  },
  {
    name: 'list_pull_requests',
    description: 'List pull requests for a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        limit: { type: 'number', minimum: 1, maximum: 30 }
      },
      required: ['repo'],
      additionalProperties: false
    }
  }
];

const OWNER_REPO_REGEX = /^[A-Za-z0-9._-]{1,100}$/;

function validateOwner(owner) {
  return typeof owner === 'string' && OWNER_REPO_REGEX.test(owner);
}

function validateRepo(repo) {
  return typeof repo === 'string' && OWNER_REPO_REGEX.test(repo);
}

function validatePath(pathStr) {
  if (typeof pathStr !== 'string' || !pathStr) return false;
  if (pathStr.startsWith('/')) return false;
  const segments = pathStr.split('/');
  if (segments.includes('..') || pathStr.includes('..')) return false;
  return true;
}

function encodePath(pathStr) {
  return pathStr.split('/').map(encodeURIComponent).join('/');
}

function truncateBody(body) {
  if (typeof body !== 'string') return body;
  return body.length > 500 ? body.slice(0, 500) : body;
}

function parseAllowlist(env) {
  const allowlistStr = env?.GH_REPO_ALLOWLIST;
  if (!allowlistStr) {
    return null;
  }
  const repos = allowlistStr.split(',')
    .map(s => s.trim())
    .filter(s => s.length > 0);
  return new Set(repos);
}

export async function callTool(name, args = {}, env = {}, fetchImpl = fetch) {
  try {
    const allowedOwner = env?.GH_OWNER;
    const owner = args.owner !== undefined ? args.owner : allowedOwner;

    if (!owner || (allowedOwner && owner !== allowedOwner) || !validateOwner(owner)) {
      return { ok: false, error: 'owner_not_allowed' };
    }

    if (args.repo !== undefined && !validateRepo(args.repo)) {
      return { ok: false, error: 'invalid_repo' };
    }

    const repoAllowlist = parseAllowlist(env);
    if (repoAllowlist && args.repo !== undefined && !repoAllowlist.has(args.repo)) {
      return { ok: false, error: 'repo_not_allowed' };
    }

    const headers = {
      'Accept': 'application/vnd.github+json',
      'User-Agent': 'bs-mcp',
      'X-GitHub-Api-Version': '2022-11-28'
    };

    if (env?.GH_READ_TOKEN) {
      headers['Authorization'] = `Bearer ${env.GH_READ_TOKEN}`;
    }

    async function ghGet(url) {
      const res = await fetchImpl(url, { method: 'GET', headers });
      if (!res.ok) {
        return { ok: false, error: `github_${res.status}` };
      }
      const data = await res.json();
      return { ok: true, data };
    }

    if (name === 'list_repositories') {
      const url = `https://api.github.com/users/${encodeURIComponent(owner)}/repos`;
      const res = await ghGet(url);
      if (!res.ok) return res;

      let filteredData = res.data;
      if (repoAllowlist) {
        filteredData = res.data.filter(r => repoAllowlist.has(r.name));
      }

      const data = filteredData.map(r => ({
        name: r.name,
        full_name: r.full_name,
        private: r.private,
        html_url: r.html_url,
        description: r.description
      }));
      return { ok: true, data };
    }

    if (name === 'inspect_repository') {
      if (!args.repo) return { ok: false, error: 'missing_repo' };
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(args.repo)}`;
      const res = await ghGet(url);
      if (!res.ok) return res;
      return {
        ok: true,
        data: {
          name: res.data.name,
          full_name: res.data.full_name,
          description: res.data.description,
          stargazers_count: res.data.stargazers_count,
          forks_count: res.data.forks_count,
          open_issues_count: res.data.open_issues_count,
          default_branch: res.data.default_branch
        }
      };
    }

    if (name === 'read_file') {
      if (!args.repo || !args.path) return { ok: false, error: 'missing_path_or_repo' };
      if (!validatePath(args.path)) return { ok: false, error: 'invalid_path' };

      let url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(args.repo)}/contents/${encodePath(args.path)}`;
      if (args.ref) {
        url += `?ref=${encodeURIComponent(args.ref)}`;
      }

      const res = await ghGet(url);
      if (!res.ok) return res;

      if (res.data.type !== 'file' || typeof res.data.content !== 'string') {
        return { ok: false, error: 'not_a_file' };
      }

      const cleanBase64 = res.data.content.replace(/\s+/g, '');
      const binaryStr = atob(cleanBase64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
      }
      const fullText = new TextDecoder('utf-8').decode(bytes);

      const truncated = fullText.length > 20000;
      const content = fullText.slice(0, 20000);

      return {
        ok: true,
        data: {
          sha: res.data.sha,
          file_text: content,
          truncated
        }
      };
    }

    if (name === 'search_code') {
      if (!env?.GH_READ_TOKEN) return { ok: false, error: 'search_code_unavailable_no_github_read_token' };
      if (!args.repo || typeof args.query !== 'string' || !args.query || args.query.length > 256) return { ok: false, error: 'missing_query_or_repo' };
      if (/\b(repo|org|user):/i.test(args.query)) return { ok: false, error: 'query_qualifier_not_allowed' };
      const q = `${args.query} repo:${owner}/${args.repo}`;
      const url = `https://api.github.com/search/code?q=${encodeURIComponent(q)}`;
      const res = await ghGet(url);
      if (!res.ok) return res;

      const items = (res.data.items || []).map(item => ({
        name: item.name,
        path: item.path,
        sha: item.sha,
        html_url: item.html_url
      }));

      return {
        ok: true,
        data: {
          total_count: res.data.total_count,
          items
        }
      };
    }

    if (name === 'list_issues') {
      if (!args.repo) return { ok: false, error: 'missing_repo' };
      const state = args.state || 'open';
      const limit = Math.min(Math.max(args.limit || 30, 1), 30);
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(args.repo)}/issues?state=${encodeURIComponent(state)}&per_page=${limit}`;
      const res = await ghGet(url);
      if (!res.ok) return res;

      const issues = res.data
        .filter(item => !item.pull_request)
        .slice(0, limit)
        .map(item => ({
          number: item.number,
          title: item.title,
          state: item.state,
          body: truncateBody(item.body),
          html_url: item.html_url
        }));

      return { ok: true, data: issues };
    }

    if (name === 'list_pull_requests') {
      if (!args.repo) return { ok: false, error: 'missing_repo' };
      const state = args.state || 'open';
      const limit = Math.min(Math.max(args.limit || 30, 1), 30);
      const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(args.repo)}/pulls?state=${encodeURIComponent(state)}&per_page=${limit}`;
      const res = await ghGet(url);
      if (!res.ok) return res;

      const prs = res.data.slice(0, limit).map(item => ({
        number: item.number,
        title: item.title,
        state: item.state,
        body: truncateBody(item.body),
        html_url: item.html_url
      }));

      return { ok: true, data: prs };
    }

    return { ok: false, error: 'unknown_tool' };
  } catch (err) {
    return { ok: false, error: 'internal_error' };
  }
}
