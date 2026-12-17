import { createApp } from './app.js';
import { loadConfig, missingConfig } from './config.js';
import { createGithub } from './github.js';
import * as git from './git.js';

const config = loadConfig();
const missing = missingConfig(config);
if (missing.length) console.warn(`Not configured yet, missing: ${missing.join(', ')}`);

const gh = createGithub({ token: config.githubToken, owner: config.githubOwner });

// "Live" means the site's container answers inside the cluster. Any HTTP
// reply counts, even an error page: it proves the container is running.
async function isLive(name) {
  try {
    await fetch(config.siteCheckUrl.replaceAll('{name}', name), { signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

const server = createApp({ config, gh, git, isLive }).listen(config.port, () => {
  console.log(`Launchpad listening on port ${config.port}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
