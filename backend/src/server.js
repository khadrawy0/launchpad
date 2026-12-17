import { createApp } from './app.js';
import { loadConfig, missingConfig } from './config.js';
import { createGithub } from './github.js';
import * as git from './git.js';
import { isSiteLive } from './live.js';

const config = loadConfig();
const missing = missingConfig(config);
if (missing.length) console.warn(`Not configured yet, missing: ${missing.join(', ')}`);

const gh = createGithub({ token: config.githubToken, owner: config.githubOwner });

const isLive = (name) =>
  isSiteLive(config.siteCheckUrl.replaceAll('{name}', name).replaceAll('{domain}', config.baseDomain));

const server = createApp({ config, gh, git, isLive }).listen(config.port, () => {
  console.log(`Launchpad listening on port ${config.port}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
