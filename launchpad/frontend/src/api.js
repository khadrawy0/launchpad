async function request(path, code, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { 'x-access-code': code, ...options.headers },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

export const api = {
  config: () => fetch('/api/config').then((r) => r.json()),
  sites: (code) => request('/sites', code),
  status: (code, name) => request(`/sites/${name}/status`, code),
  deploy: (code, name, file) => {
    const body = new FormData();
    body.set('name', name);
    body.set('file', file);
    return request('/sites', code, { method: 'POST', body });
  },
};
