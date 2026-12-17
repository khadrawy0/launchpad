export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT) || 3000,
    accessCode: env.ACCESS_CODE || '',
    githubToken: env.GITHUB_TOKEN || '',
    githubOwner: env.GITHUB_OWNER || '',
    manifestsRepo: env.MANIFESTS_REPO || 'manifests-repo',
    dockerhubUsername: env.DOCKERHUB_USERNAME || '',
    dockerhubToken: env.DOCKERHUB_TOKEN || '',
    baseDomain: env.BASE_DOMAIN || '',
    siteCheckUrl: env.SITE_CHECK_URL || 'http://{name}.{name}.svc.cluster.local/',
  };
}

export function missingConfig(config) {
  return ['accessCode', 'githubToken', 'githubOwner', 'dockerhubUsername', 'dockerhubToken', 'baseDomain']
    .filter((key) => !config[key]);
}
