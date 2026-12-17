// A site name becomes the GitHub repo, the Docker image, the Kubernetes
// namespace and the first part of the address, so it must fit all of them.
const RESERVED = new Set([
  'default', 'kube-system', 'kube-public', 'kube-node-lease', 'argocd', 'platform',
  'launchpad', 'taskboard', 'site-a', 'backend', 'frontend', 'postgres', 'kubernetes', 'api', 'www',
]);

export function checkName(name) {
  if (typeof name !== 'string' || !/^[a-z][a-z0-9-]{1,28}[a-z0-9]$/.test(name)) {
    return 'Use 3 to 30 lowercase letters, numbers or hyphens, starting with a letter.';
  }
  if (RESERVED.has(name)) return 'This name is reserved. Pick another one.';
  return null;
}
