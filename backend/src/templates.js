import { readFileSync } from 'node:fs';

const load = (name) => readFileSync(new URL(`./templates/${name}`, import.meta.url), 'utf8');

function render(text, vars) {
  let out = text;
  for (const [key, value] of Object.entries(vars)) out = out.replaceAll(`__${key}__`, String(value));
  const left = out.match(/__[A-Z_]+__/);
  if (left) throw new Error(`Template placeholder not filled: ${left[0]}`);
  return out;
}

export const workflowYaml = ({ name, port, manifestsRepo }) =>
  render(load('ci.yml'), { SITE: name, PORT: port, MANIFESTS_REPO: manifestsRepo });

export const manifestYaml = ({ name, port, dockerhubUsername, baseDomain, memoryLimit }) =>
  render(load('app.yaml'), {
    SITE: name,
    PORT: port,
    DH_USER: dockerhubUsername,
    HOST: `${name}.${baseDomain}`,
    MEM_LIMIT: memoryLimit,
  });

export const dockerignore = (extra = []) =>
  ['.git', '.github', 'Dockerfile', '.dockerignore', 'node_modules', ...extra].join('\n') + '\n';

export const composeWorkflowYaml = ({ name, manifestsRepo, composeFile, buildServices, publicService, publicPort }) =>
  render(load('ci-compose.yml'), {
    SITE: name,
    MANIFESTS_REPO: manifestsRepo,
    COMPOSE_FILE: composeFile,
    BUILD_SERVICES: buildServices.join(' '),
    PUBLIC_SERVICE: publicService,
    PUBLIC_PORT: publicPort,
  });
