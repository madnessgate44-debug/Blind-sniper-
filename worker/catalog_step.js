import { createGithubTreeFs } from './repo_tree_fs.js';
import { discoverBody, buildCatalog, renderCatalogPrompt } from '../.github/coder/body_compat.js';

export async function buildRepoCatalog({ owner, repo, sha, token, fetchImpl, maxReads = 16, maxPromptChars = 6000 } = {}) {
  const resultShape = {
    outcome: 'invalid',
    text: '',
    counts: null,
    reads: 0
  };

  if (
    !Number.isInteger(maxReads) || maxReads < 0 || maxReads > 40 ||
    !Number.isInteger(maxPromptChars) || maxPromptChars < 500 || maxPromptChars > 20000
  ) {
    return resultShape;
  }

  if (maxReads === 0) {
    return {
      outcome: 'unavailable',
      text: '',
      counts: null,
      reads: 0
    };
  }

  let fsResult;
  try {
    fsResult = await createGithubTreeFs({ owner, repo, sha, token, fetchImpl, maxReads });
  } catch (err) {
    return resultShape;
  }

  if (!fsResult.ok) {
    const errCode = fsResult.error;
    const reads = fsResult.stats ? fsResult.stats().reads : 0;
    if (errCode === 'tree_truncated') {
      return {
        outcome: 'truncated',
        text: '',
        counts: null,
        reads
      };
    }
    if (errCode === 'tree_unavailable') {
      return {
        outcome: 'unavailable',
        text: '',
        counts: null,
        reads
      };
    }
    return resultShape;
  }

  let body, cat, text;
  const getStats = fsResult.stats;
  try {
    body = await discoverBody(fsResult.fs, {});
    cat = buildCatalog(body, {});
    text = renderCatalogPrompt(cat);
  } catch (err) {
    const st = getStats();
    const failed = st.failed || 0;
    const successfulReads = st.reads - failed;
    const outcome = successfulReads === 0 ? 'unavailable' : 'truncated';
    return {
      outcome,
      text: '',
      counts: null,
      reads: st.reads
    };
  }

  const st = getStats();
  const failed = st.failed || 0;
  const isCapped = st.capped === true;
  const successfulReads = st.reads - failed;

  let outcome;
  if (failed > 0) {
    outcome = successfulReads === 0 ? 'unavailable' : 'truncated';
  } else if (isCapped) {
    outcome = 'truncated';
  } else {
    outcome = 'loaded';
  }

  if (text.length > maxPromptChars) {
    outcome = 'truncated';
    const sliceIdx = text.lastIndexOf('\n', maxPromptChars);
    if (sliceIdx !== -1 && sliceIdx > 0) {
      text = text.slice(0, sliceIdx);
    } else {
      text = text.slice(0, maxPromptChars);
    }
  }

  return {
    outcome,
    text: outcome === 'unavailable' ? '' : text,
    counts: cat.counts || null,
    reads: st.reads
  };
}
