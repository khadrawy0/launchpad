// "Live" means the site answers on its public address.
// Traefik (the cluster's router) replies with fixed error pages while a site
// is not deployed yet, so those do not count as live.
export async function isSiteLive(url, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(4000), redirect: 'manual' });
    const body = (await res.text()).slice(0, 200).trim();
    if (res.status === 404 && body === '404 page not found') return false; // no route for this host yet
    if ([502, 503, 504].includes(res.status)) return false; // route exists, no healthy pod yet
    return true;
  } catch {
    return false;
  }
}
