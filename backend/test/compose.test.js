import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAllDocuments } from 'yaml';
import { planCompose } from '../src/compose.js';
import { prepareProject } from '../src/detect.js';
import { composeWorkflowYaml } from '../src/templates.js';
import { deploySite } from '../src/deploy.js';
import { readZip } from '../src/zip.js';
import { UserError } from '../src/errors.js';
import { config, makeZip } from './helpers.js';

const TASKBOARD = `
services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: taskboard
      POSTGRES_PASSWORD: taskboard
      POSTGRES_DB: taskboard
    volumes:
      - dbdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U taskboard"]
  backend:
    build: ./backend
    environment:
      PGHOST: db
      PGUSER: taskboard
    depends_on:
      db:
        condition: service_healthy
  frontend:
    build: ./frontend
    ports:
      - "8080:80"
    depends_on:
      - backend
volumes:
  dbdata:
`;

const taskboardFiles = {
  'docker-compose.yml': TASKBOARD,
  'backend/Dockerfile': 'FROM node:20-alpine\nEXPOSE 3000\nCMD ["node","x.js"]\n',
  'backend/package.json': '{}',
  'frontend/Dockerfile': 'FROM nginx:alpine\nEXPOSE 80\n',
  'frontend/package.json': '{}',
};

const plan = (compose, extra = {}) => {
  const files = Object.entries({ 'docker-compose.yml': compose, ...extra }).map(([path, data]) => ({ path, data: Buffer.from(data) }));
  return planCompose({ files, composeFile: 'docker-compose.yml', name: 'shop', dockerhubUsername: 'alicedh', baseDomain: '1.2.3.4.nip.io' });
};
const docsOf = (m) => parseAllDocuments(m.text).map((d) => d.toJS());
const byPath = (p, path) => p.manifests.find((m) => m.path === path);

test('compose: Taskboard becomes db + backend + frontend with one public service', () => {
  const files = Object.entries(taskboardFiles).map(([path, data]) => ({ path, data: Buffer.from(data) }));
  const p = planCompose({ files, composeFile: 'docker-compose.yml', name: 'shop', dockerhubUsername: 'alicedh', baseDomain: '1.2.3.4.nip.io' });
  assert.deepEqual(p.serviceNames, ['db', 'backend', 'frontend']);
  assert.deepEqual(p.buildServices, ['backend', 'frontend']);
  assert.equal(p.publicService, 'frontend');
  assert.equal(p.publicPort, 80);
  assert.deepEqual(p.warnings, []);
  assert.deepEqual(p.manifests.map((m) => m.path).sort(), ['backend.yaml', 'db.yaml', 'frontend.yaml', 'ingress.yaml', 'volumes.yaml']);

  const [dbDeploy, dbService] = docsOf(byPath(p, 'db.yaml'));
  assert.equal(dbDeploy.spec.strategy.type, 'Recreate');
  assert.equal(dbDeploy.spec.template.spec.enableServiceLinks, false);
  const c = dbDeploy.spec.template.spec.containers[0];
  assert.equal(c.image, 'postgres:16-alpine');
  assert.ok(c.env.some((e) => e.name === 'PGDATA' && e.value.endsWith('/pgdata')));
  assert.equal(c.resources.limits.memory, '512Mi');
  assert.equal(dbService.spec.ports[0].port, 5432); // port guessed from the image

  const [beDeploy, beService] = docsOf(byPath(p, 'backend.yaml'));
  assert.equal(beDeploy.spec.template.spec.containers[0].image, 'alicedh/shop-backend:latest');
  assert.equal(beService.spec.ports[0].port, 3000); // port read from the Dockerfile's EXPOSE
  assert.equal(beDeploy.spec.template.spec.containers[0].env.find((e) => e.name === 'PGHOST').value, 'db');

  const [pvc] = docsOf(byPath(p, 'volumes.yaml'));
  assert.equal(pvc.kind, 'PersistentVolumeClaim');
  assert.equal(pvc.metadata.name, 'dbdata');

  const [ingress] = docsOf(byPath(p, 'ingress.yaml'));
  assert.equal(ingress.spec.rules[0].host, 'shop.1.2.3.4.nip.io');
  assert.equal(ingress.spec.rules[0].http.paths[0].backend.service.name, 'frontend');
});

test('compose: every built service has exactly one image line the pipeline can rewrite', () => {
  const files = Object.entries(taskboardFiles).map(([path, data]) => ({ path, data: Buffer.from(data) }));
  const p = planCompose({ files, composeFile: 'docker-compose.yml', name: 'shop', dockerhubUsername: 'alicedh', baseDomain: 'x' });
  for (const s of p.buildServices) {
    const lines = byPath(p, `${s}.yaml`).text.match(/^\s+image: \S+$/gm);
    assert.equal(lines.length, 1, s);
  }
});

test('compose: environment as a list, defaults and escaped dollars', () => {
  const p = plan(`
services:
  web:
    image: nginx:alpine
    ports: ["80"]
    environment:
      - A=1
      - B=\${NOPE:-fallback}
      - C=cost $$5
      - D=\${MISSING}
      - E
`);
  const env = docsOf(byPath(p, 'web.yaml'))[0].spec.template.spec.containers[0].env;
  assert.deepEqual(Object.fromEntries(env.map((e) => [e.name, e.value])), { A: '1', B: 'fallback', C: 'cost $5', D: '' });
  assert.equal(p.warnings.length, 2);
  assert.ok(p.warnings.some((w) => /MISSING/.test(w)));
  assert.ok(p.warnings.some((w) => /Skipped E/.test(w)));
});

test('compose: numbers in environment become strings', () => {
  const p = plan('services:\n  web:\n    image: nginx\n    ports: ["80:80"]\n    environment:\n      PORT: 80\n      DEBUG: true\n');
  const env = docsOf(byPath(p, 'web.yaml'))[0].spec.template.spec.containers[0].env;
  assert.deepEqual(env, [{ name: 'PORT', value: '80' }, { name: 'DEBUG', value: 'true' }]);
});

test('compose: only ready-made images (no build) needs no image rewriting', () => {
  const p = plan(`
services:
  wp:
    image: wordpress:6
    ports: ["8080:80"]
  mysql:
    image: mysql:8
    volumes: ["data:/var/lib/mysql"]
`);
  assert.deepEqual(p.buildServices, []);
  assert.equal(p.publicService, 'wp');
  const wf = composeWorkflowYaml({ name: 'shop', manifestsRepo: 'm', composeFile: 'docker-compose.yml', buildServices: p.buildServices, publicService: 'wp', publicPort: 80 });
  assert.match(wf, /BUILD_SERVICES: ""/);
});

test('compose: with several published ports it exposes the most likely website and says so', () => {
  const p = plan(`
services:
  api:
    image: nginx
    ports: ["3000:3000"]
  frontend:
    image: nginx
    ports: ["8080:80"]
`);
  assert.equal(p.publicService, 'frontend');
  assert.ok(p.warnings.some((w) => /frontend/.test(w)));
});

test('compose: ignored settings are reported, not hidden', () => {
  const p = plan('services:\n  web:\n    image: nginx\n    ports: ["80"]\n    command: nginx -g x\n    user: root\n');
  assert.ok(p.warnings.some((w) => /command/.test(w)));
  assert.ok(p.warnings.some((w) => /user/.test(w)));
});

test('compose: things Launchpad cannot deploy are refused with a reason', () => {
  const web = (extra) => `services:\n  web:\n    image: nginx\n    ports: ["80"]\n${extra}`;
  assert.throws(() => plan(web('    env_file: .env\n')), /env_file.*environment/);
  assert.throws(() => plan(web('    privileged: true\n')), /privileged/);
  assert.throws(() => plan(web('    volumes:\n      - ./data:/data\n')), /folder from your computer/);
  assert.throws(() => plan('services:\n  web:\n    image: nginx\n'), /No service publishes a port/);
  assert.throws(() => plan('services:\n  web:\n    image: nginx\n    ports: ["8000-8010:80-90"]\n'), /port format/);
  assert.throws(() => plan('services:\n  My_Web:\n    image: nginx\n    ports: ["80"]\n'), /lowercase/);
  assert.throws(() => plan('services:\n  web:\n    ports: ["80"]\n'), /neither/);
  assert.throws(() => plan('services:\n  web:\n    build: ../elsewhere\n    ports: ["80"]\n'), /outside/);
  assert.throws(() => plan('services:\n  web:\n    build: ./web\n    ports: ["80"]\n'), /web\/Dockerfile.*not in the zip/);
  assert.throws(() => plan('services: {}\n'), /no services/);
  assert.throws(() => plan('services: [unclosed\n'), UserError);
  assert.throws(() => plan('nothing: true\n'), /no services/);
});

test('compose: a project folder with compose wins over the folders inside it', () => {
  const zip = makeZip({
    'taskboard/docker-compose.yml': TASKBOARD,
    'taskboard/backend/Dockerfile': 'FROM x\nEXPOSE 3000\n',
    'taskboard/backend/package.json': '{}',
    'taskboard/frontend/Dockerfile': 'FROM x\nEXPOSE 80\n',
    'taskboard/frontend/package.json': '{}',
    'manifests-repo/taskboard/app.yaml': 'x: 1',
    'taskboard/.git/config': 'x',
  });
  const r = prepareProject(readZip(zip));
  assert.equal(r.project.type, 'compose');
  assert.equal(r.folder, 'taskboard');
  assert.ok(r.files.some((f) => f.path === 'docker-compose.yml'));
  assert.ok(!r.files.some((f) => f.path.startsWith('manifests-repo')));
});

test('compose: the workflow builds the stack, tests the website, pushes and updates every built image', () => {
  const wf = composeWorkflowYaml({ name: 'shop', manifestsRepo: 'manifests-repo', composeFile: 'docker-compose.yml', buildServices: ['backend', 'frontend'], publicService: 'frontend', publicPort: 80 });
  assert.match(wf, /BUILD_SERVICES: "backend frontend"/);
  assert.match(wf, /PUBLIC_SERVICE: frontend/);
  assert.match(wf, /working-directory: manifests\/sites\/shop/);
  assert.ok(!/__[A-Z_]+__/.test(wf));
});

test('deploy: a compose project gets one manifest file per service and its own workflow', async () => {
  const calls = [];
  const state = {};
  const gh = {
    repoExists: async () => false,
    listDir: async () => [],
    createRepo: async () => calls.push('createRepo'),
    setSecret: async () => calls.push('setSecret'),
  };
  const git = {
    commitToRepo: async (a) => { calls.push('commitToRepo'); state.manifests = a; },
    pushFiles: async (a) => { calls.push('pushFiles'); state.code = a; },
  };
  const zip = makeZip({ ...Object.fromEntries(Object.entries(taskboardFiles).map(([p, d]) => [`taskboard/${p}`, d])), 'manifests-repo/x.yaml': 'x: 1' });
  const result = await deploySite({ name: 'shop', zipBuffer: zip }, { config, gh, git });

  assert.deepEqual(calls, ['createRepo', 'setSecret', 'setSecret', 'setSecret', 'commitToRepo', 'pushFiles']);
  assert.equal(result.type, 'compose');
  assert.deepEqual(result.services, ['db', 'backend', 'frontend']);
  assert.equal(result.folder, 'taskboard');
  assert.equal(result.url, 'http://shop.1.2.3.4.nip.io');
  assert.deepEqual(state.manifests.files.map((f) => f.path).sort(), [
    'sites/shop/backend.yaml', 'sites/shop/db.yaml', 'sites/shop/frontend.yaml', 'sites/shop/ingress.yaml', 'sites/shop/volumes.yaml',
  ]);
  const paths = state.code.files.map((f) => f.path);
  assert.ok(paths.includes('docker-compose.yml') && paths.includes('.github/workflows/ci.yml'));
  assert.ok(!paths.includes('Dockerfile') && !paths.includes('.dockerignore')); // each service has its own
  assert.ok(!paths.some((p) => p.startsWith('manifests-repo')));
});
