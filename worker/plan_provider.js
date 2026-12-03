export function makePlanProvider(env, fetchImpl = globalThis.fetch) {
  const shaRegex = /^[0-9a-f]{40}$/;
  const modelRegex = /^[A-Za-z0-9._-]+$/;

  async function listRepoFiles() {
    const owner = env.GH_OWNER;
    const repo = env.GH_REPO;
    const token = env.GH_READ_TOKEN;
    const sha = env.CODER_WORKFLOW_SHA;

    if (!owner || !repo || !token || !sha || !shaRegex.test(sha)) {
      return { ok: false, error: 'planner_unavailable' };
    }

    const url = `https://api.github.com/repos/${owner}/${repo}/git/trees/main?recursive=1`;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'bs-planner'
        },
        signal: controller.signal
      });
      clearTimeout(timeoutId);

      if (!res.ok) {
        return { ok: false, error: 'planner_unavailable' };
      }

      const data = await res.json();
      if (!data || data.truncated === true || !Array.isArray(data.tree)) {
        return { ok: false, error: 'planner_unavailable' };
      }

      const allowedPrefixes = ['tests/', 'scripts/', 'docs/'];
      const paths = [];
      for (const item of data.tree) {
        if (item && item.type === 'blob' && typeof item.path === 'string') {
          if (allowedPrefixes.some(prefix => item.path.startsWith(prefix))) {
            paths.push(item.path);
          }
        }
      }

      paths.sort();
      return { ok: true, paths: paths.slice(0, 400) };
    } catch (err) {
      clearTimeout(timeoutId);
      return { ok: false, error: 'planner_unavailable' };
    }
  }

  async function planModel(prompt) {
    const keys = [env.GEMINI_API_KEY, env.GEMINI_API_KEY_2]
      .filter((k) => typeof k === 'string' && k.length > 0);
    const model = env.GEMINI_MODEL;

    if (keys.length === 0 || !model || !modelRegex.test(model)) {
      return { ok: false, error: 'planner_unavailable' };
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    let sawQuota = false;

    for (const apiKey of keys) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15000);

      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            contents: [{
              role: 'user',
              parts: [{ text: prompt }]
            }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0
            }
          }),
          signal: controller.signal
        });
        clearTimeout(timeoutId);

        if (res.status === 429) {
          sawQuota = true;
          continue;
        }
        if (!res.ok) {
          return { ok: false, error: 'model_http_error' };
        }

        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof text !== 'string' || text.length === 0) {
          return { ok: false, error: 'planner_failed' };
        }

        return { ok: true, text };
      } catch (err) {
        clearTimeout(timeoutId);
        const msg = String(err?.message || '');
        if (apiKey && msg.includes(apiKey)) {
          // sanitize error
        }
        return { ok: false, error: 'planner_failed' };
      }
    }

    return { ok: false, error: sawQuota ? 'model_quota' : 'planner_failed' };
  }

  return {
    listRepoFiles,
    planModel
  };
}
