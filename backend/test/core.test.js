import { test } from 'node:test';
import assert from 'node:assert/strict';
import AdmZip from 'adm-zip';
import { checkName } from '../src/names.js';
import { readZip } from '../src/zip.js';
import { detectProject } from '../src/detect.js';
import { manifestYaml, workflowYaml } from '../src/templates.js';
import { UserError } from '../src/errors.js';
import { makeZip } from './helpers.js';

test('site names', () => {
  for (const ok of ['portfolio', 'my-site-2', 'abc']) assert.equal(checkName(ok), null, ok);
  for (const bad of ['', 'ab', 'My-Site', '1site', 'site_x', '-site', 'site-', 'a'.repeat(31), 'taskboard', 'argocd', 'default']) {
    assert.ok(checkName(bad), bad);
  }
  assert.ok(checkName(undefined));
});

test('zip: strips one top-level folder and skips node_modules and junk', () => {
  const files = readZip(makeZip({
    'proj/index.html': '<h1>hi</h1>',
    'proj/css/app.css': 'a{}',
    'proj/node_modules/x/index.js': 'x',
    'proj/.DS_Store': 'x',
    '__MACOSX/proj/._index.html': 'x',
  }));
  assert.deepEqual(files.map((f) => f.path).sort(), ['css/app.css', 'index.html']);
});

test('zip: keeps paths when files are at the top level', () => {
  const files = readZip(makeZip({ 'index.html': 'x', 'a/b.txt': 'y' }));
  assert.deepEqual(files.map((f) => f.path).sort(), ['a/b.txt', 'index.html']);
});

test('zip: rejects garbage, empty and unsafe archives', () => {
  assert.throws(() => readZip(Buffer.from('not a zip')), UserError);
  assert.throws(() => readZip(new AdmZip().toBuffer()), UserError);
  const evil = new AdmZip();
  evil.addFile('index.html', Buffer.from('x'));
  evil.addFile('../evil.txt', Buffer.from('x'));
  let outcome = 'accepted';
  try {
    const files = readZip(evil.toBuffer());
    // If the library already neutralised the path, nothing may point outside.
    assert.ok(files.every((f) => !f.path.split('/').includes('..')));
  } catch (err) {
    assert.ok(err instanceof UserError);
    outcome = 'rejected';
  }
  assert.ok(['accepted', 'rejected'].includes(outcome));
});

test('zip: enforces size and file count limits', () => {
  assert.throws(() => readZip(makeZip({ 'a.txt': 'x'.repeat(1000) }), { maxBytes: 100 }), UserError);
  assert.throws(() => readZip(makeZip({ 'a.txt': 'x', 'b.txt': 'x', 'c.txt': 'x' }), { maxFiles: 2 }), UserError);
});

const detect = (obj) => detectProject(readZip(makeZip(obj)));

test('detect: static site', () => {
  const p = detect({ 'index.html': 'x' });
  assert.equal(p.type, 'static');
  assert.equal(p.port, 80);
  assert.match(p.dockerfile, /FROM nginx:alpine/);
});

test('detect: node server uses npm start on port 3000', () => {
  const p = detect({ 'package.json': JSON.stringify({ scripts: { start: 'node server.js' } }), 'package-lock.json': '{}' });
  assert.equal(p.type, 'node');
  assert.equal(p.port, 3000);
  assert.match(p.dockerfile, /npm ci --omit=dev/);
});

test('detect: node without a lock file uses npm install', () => {
  const p = detect({ 'package.json': JSON.stringify({ scripts: { start: 'node a.js' } }) });
  assert.match(p.dockerfile, /npm install --omit=dev/);
});

test('detect: vite and create-react-app become static builds', () => {
  const vite = detect({ 'package.json': JSON.stringify({ scripts: { build: 'vite build', dev: 'vite' }, devDependencies: { vite: '1' } }) });
  assert.equal(vite.type, 'node-static');
  assert.match(vite.dockerfile, /\/app\/dist/);
  assert.ok(vite.extraFiles.some((f) => f.path === 'nginx.conf'));
  const cra = detect({ 'package.json': JSON.stringify({ scripts: { start: 'react-scripts start', build: 'react-scripts build' }, dependencies: { 'react-scripts': '5' } }) });
  assert.match(cra.dockerfile, /\/app\/build/);
});

test('detect: node project without start or build is rejected', () => {
  assert.throws(() => detect({ 'package.json': '{}' }), /start/);
});

test('detect: java (maven) on port 8080', () => {
  const p = detect({ 'pom.xml': '<project/>' });
  assert.equal(p.type, 'java');
  assert.equal(p.port, 8080);
  assert.match(p.dockerfile, /eclipse-temurin/);
});

test('detect: gradle is rejected with a helpful message', () => {
  assert.throws(() => detect({ 'build.gradle': 'x' }), /Gradle/);
});

test('detect: laravel vs other php', () => {
  const p = detect({ 'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11' } }) });
  assert.equal(p.type, 'laravel');
  assert.match(p.dockerfile, /APACHE_DOCUMENT_ROOT/);
  assert.match(p.dockerfile, /\$\{APACHE_DOCUMENT_ROOT\}/);
  assert.throws(() => detect({ 'composer.json': '{"require":{}}' }), /Laravel/);
});

test('detect: own Dockerfile wins and its EXPOSE port is used', () => {
  const p = detect({ Dockerfile: 'FROM x\nEXPOSE 5000\n', 'package.json': '{}' });
  assert.equal(p.type, 'docker');
  assert.equal(p.port, 5000);
  assert.equal(p.dockerfile, null);
  assert.equal(detect({ Dockerfile: 'FROM x\n' }).port, 80);
});

test('detect: unknown project is rejected', () => {
  assert.throws(() => detect({ 'readme.txt': 'x' }), UserError);
});

test('templates fill every placeholder', () => {
  const wf = workflowYaml({ name: 'portfolio', port: 80, manifestsRepo: 'manifests-repo' });
  assert.match(wf, /SITE: portfolio/);
  assert.match(wf, /manifests\/sites\/portfolio/);
  assert.match(wf, /\$\{\{ secrets\.DOCKERHUB_TOKEN \}\}/);
  const m = manifestYaml({ name: 'portfolio', port: 3000, dockerhubUsername: 'alicedh', baseDomain: '1.2.3.4.nip.io', memoryLimit: '384Mi' });
  assert.match(m, /image: alicedh\/portfolio:latest/);
  assert.match(m, /host: portfolio\.1\.2\.3\.4\.nip\.io/);
  assert.match(m, /containerPort: 3000/);
  assert.match(m, /targetPort: 3000/);
  assert.ok(!/__[A-Z_]+__/.test(wf + m));
});

import { isSiteLive } from '../src/live.js';

test('live check: Traefik placeholder pages do not count, real answers do', async () => {
  const reply = (status, body) => async () => new Response(body, { status });
  assert.equal(await isSiteLive('http://x', reply(200, '<h1>hi</h1>')), true);
  assert.equal(await isSiteLive('http://x', reply(500, 'app error')), true);
  assert.equal(await isSiteLive('http://x', reply(404, 'Not found page of the app')), true);
  assert.equal(await isSiteLive('http://x', reply(404, '404 page not found')), false);
  assert.equal(await isSiteLive('http://x', reply(503, 'Service Unavailable')), false);
  assert.equal(await isSiteLive('http://x', reply(502, 'Bad Gateway')), false);
  assert.equal(await isSiteLive('http://x', async () => { throw new Error('ECONNREFUSED'); }), false);
});

import { prepareProject } from '../src/detect.js';
const prepare = (obj) => prepareProject(readZip(makeZip(obj)));

test('prepare: project at the top level is used as is', () => {
  const r = prepare({ 'index.html': 'x', 'a.css': 'y' });
  assert.equal(r.folder, '');
  assert.equal(r.project.type, 'static');
});

test('prepare: finds a project inside the single sub-folder and drops the rest', () => {
  const r = prepare({ 'notes.txt': 'x', 'site/index.html': 'x', 'site/css/a.css': 'y' });
  assert.equal(r.folder, 'site');
  assert.deepEqual(r.files.map((f) => f.path).sort(), ['css/a.css', 'index.html']);
});

test('prepare: works through two nested folders', () => {
  const r = prepare({ 'outer/inner/index.html': 'x', 'outer/inner/a.css': 'y' });
  assert.equal(r.folder, 'inner');
  assert.equal(r.project.type, 'static');
});

test('prepare: several projects in one zip is an error that names them', () => {
  assert.throws(() => prepare({ 'a/index.html': 'x', 'b/index.html': 'x' }), /several projects.*a, b/);
});

test('prepare: too deep is not found', () => {
  assert.throws(() => prepare({ 'x/y/z/w/index.html': 'a', 'x/other.txt': 'b' }), UserError);
});

test('errors list what the zip contained and give hints', () => {
  assert.throws(
    () => prepare({ 'home.html': 'x', 'css/a.css': 'y' }),
    (err) => /home\.html/.test(err.message) && /css\//.test(err.message) && /Rename your main page to index\.html/.test(err.message)
  );
  assert.throws(() => prepare({ 'app.py': 'x' }), /Python projects need their own Dockerfile/);
  assert.throws(() => prepare({ 'index.php': 'x' }), /Plain PHP/);
});
