import sodium from 'libsodium-wrappers';

export function createGithub({ token, owner, fetchImpl = fetch }) {
  async function api(method, path, body) {
    const res = await fetchImpl(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'launchpad',
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.message || `GitHub API error ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  return {
    async repoExists(name) {
      try {
        await api('GET', `/repos/${owner}/${name}`);
        return true;
      } catch (err) {
        if (err.status === 404) return false;
        throw err;
      }
    },

    createRepo: (name, description) => api('POST', '/user/repos', { name, description, private: true }),

    async setSecret(repo, name, value) {
      await sodium.ready;
      const { key_id, key } = await api('GET', `/repos/${owner}/${repo}/actions/secrets/public-key`);
      const sealed = sodium.crypto_box_seal(
        sodium.from_string(value),
        sodium.from_base64(key, sodium.base64_variants.ORIGINAL)
      );
      await api('PUT', `/repos/${owner}/${repo}/actions/secrets/${name}`, {
        encrypted_value: sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL),
        key_id,
      });
    },

    async latestRun(repo) {
      const data = await api('GET', `/repos/${owner}/${repo}/actions/runs?per_page=1`);
      const run = data.workflow_runs?.[0];
      return run ? { status: run.status, conclusion: run.conclusion, url: run.html_url } : null;
    },

    async listDir(repo, path) {
      try {
        const data = await api('GET', `/repos/${owner}/${repo}/contents/${path}`);
        return Array.isArray(data) ? data : [];
      } catch (err) {
        if (err.status === 404) return [];
        throw err;
      }
    },
  };
}
