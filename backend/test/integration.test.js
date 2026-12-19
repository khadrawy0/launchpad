import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { createGithub } from '../src/github.js';
import { pushFiles, commitToRepo } from '../src/git.js';
import { deploySite } from '../src/deploy.js';
import { createApp } from '../src/app.js';
import { config, makeZip } from './helpers.js';

const sh = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const file = (path, text) => ({ path, data: Buffer.from(text) });

// ---------- GitHub client ----------
test('github: secrets are sealed so only the repo key can open them', async () => {
  await sodium.ready;
  const pair = sodium.crypto_box_keypair();
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body && JSON.parse(opts.body) });
    if (url.endsWith('/public-key')) {
      return new Response(JSON.stringify({
        key_id: 'k1',
        key: sodium.to_base64(pair.publicKey, sodium.base64_variants.ORIGINAL),
      }), { status: 200 });
    }
    return new Response(null, { status: 204 });
  };
  const gh = createGithub({ token: 't', owner: 'alice', fetchImpl });
  await gh.setSecret('site', 'DOCKERHUB_TOKEN', 'super-secret');
  const put = calls.find((c) => c.method === 'PUT');
  assert.match(put.url, /repos\/alice\/site\/actions\/secrets\/DOCKERHUB_TOKEN$/);
  assert.equal(put.body.key_id, 'k1');
  assert.ok(!JSON.stringify(put.body).includes('super-secret'));
  const opened = sodium.crypto_box_seal_open(
    sodium.from_base64(put.body.encrypted_value, sodium.base64_variants.ORIGINAL),
    pair.publicKey, pair.privateKey
  );
  assert.equal(sodium.to_string(opened), 'super-secret');
});

test('github: repoExists maps 404 to false and other errors throw', async () => {
  const mk = (status) => createGithub({ token: 't', owner: 'a', fetchImpl: async () => new Response('{"message":"x"}', { status }) });
  assert.equal(await mk(200).repoExists('r'), true);
  assert.equal(await mk(404).repoExists('r'), false);
  await assert.rejects(mk(500).repoExists('r'));
  assert.deepEqual(await mk(404).listDir('r', 'sites'), []);
});

// ---------- git helpers (against local bare repositories) ----------
let tmp;
before(() => { tmp = mkdtempSync(join(tmpdir(), 'lp-test-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

function bareRepo(name) {
  const dir = join(tmp, `${name}.git`);
  sh(['init', '--bare', '-b', 'main', dir]);
  return dir;
}
function cloneOf(remote, name) {
  const dir = join(tmp, `clone-${name}`);
  sh(['clone', remote, dir]);
  return dir;
}

test('git: pushFiles creates a repo history with all files', async () => {
  const remote = bareRepo('site');
  await pushFiles({
    remote, token: null, message: 'Initial',
    files: [file('index.html', 'hi'), file('.github/workflows/ci.yml', 'name: CI'), file('a/b/c.txt', 'deep')],
  });
  const c = cloneOf(remote, 'site');
  assert.equal(readFileSync(join(c, 'index.html'), 'utf8'), 'hi');
  assert.ok(existsSync(join(c, '.github/workflows/ci.yml')));
  assert.equal(readFileSync(join(c, 'a/b/c.txt'), 'utf8'), 'deep');
  assert.equal(sh(['log', '--format=%s'], c).trim(), 'Initial');
});

test('git: commitToRepo adds files to an existing repo and keeps what was there', async () => {
  const remote = bareRepo('manifests');
  await pushFiles({ remote, token: null, message: 'seed', files: [file('README.md', 'x')] });

  await commitToRepo({ remote, token: null, message: 'Add site a', files: [file('sites/a/app.yaml', 'a: 1')] });

  await commitToRepo({ remote, token: null, message: 'Add site b', files: [file('sites/b/app.yaml', 'b: 1')] });

  const c = cloneOf(remote, 'manifests');
  assert.ok(existsSync(join(c, 'sites/a/app.yaml')));
  assert.ok(existsSync(join(c, 'sites/b/app.yaml')));
  assert.ok(existsSync(join(c, 'README.md')));
});

test('git: errors never contain the token', async () => {
  await assert.rejects(
    pushFiles({ remote: join(tmp, 'does-not-exist.git'), token: 'ghp_SECRET123', message: 'm', files: [file('a', 'b')] }),
    (err) => !err.message.includes('ghp_SECRET123') && /git push failed/.test(err.message)
  );
});

// ---------- deploy orchestration ----------
function fakes({ existingRepos = [], existingSites = [], failOn } = {}) {
  const calls = [];
  const record = (name, fn) => async (...args) => {
    calls.push(name);
    if (failOn === name) throw new Error(`${name} exploded`);
    return fn ? fn(...args) : undefined;
  };
  const state = {};
  return {
    calls, state,
    gh: {
      repoExists: async (n) => existingRepos.includes(n),
      listDir: async () => existingSites.map((name) => ({ name, type: 'dir' })),
      createRepo: record('createRepo'),
      setSecret: record('setSecret', (repo, name, value) => { (state.secrets ??= {})[name] = value; }),
    },
    git: {
      commitToRepo: record('commitToRepo', (a) => { state.manifests = a; }),
      pushFiles: record('pushFiles', (a) => { state.code = a; }),
    },
  };
}

test('deploy: runs the steps in order and builds the right files', async () => {
  const f = fakes();
  const zip = makeZip({ 'proj/package.json': JSON.stringify({ scripts: { start: 'node s.js' } }), 'proj/s.js': 'x' });
  const result = await deploySite({ name: 'my-shop', zipBuffer: zip }, { config, gh: f.gh, git: f.git });

  assert.deepEqual(f.calls, ['createRepo', 'setSecret', 'setSecret', 'setSecret', 'commitToRepo', 'pushFiles']);
  assert.deepEqual(result, {
    name: 'my-shop', type: 'node', port: 3000, folder: '', warnings: [],
    repo: 'https://github.com/alice/my-shop', url: 'http://my-shop.1.2.3.4.nip.io',
  });
  assert.deepEqual(f.state.secrets, {
    DOCKERHUB_USERNAME: 'alicedh', DOCKERHUB_TOKEN: 'dh-token', MANIFESTS_PAT: 'ghp_testtoken',
  });
  assert.equal(f.state.manifests.remote, 'https://github.com/alice/manifests-repo.git');
  assert.equal(f.state.manifests.files[0].path, 'sites/my-shop/app.yaml');
  assert.match(f.state.manifests.files[0].data.toString(), /containerPort: 3000/);

  const paths = f.state.code.files.map((x) => x.path).sort();
  assert.deepEqual(paths, ['.dockerignore', '.github/workflows/ci.yml', 'Dockerfile', 'package.json', 's.js']);
  const wf = f.state.code.files.find((x) => x.path === '.github/workflows/ci.yml').data.toString();
  assert.match(wf, /PORT: 3000/);
  assert.equal(f.state.code.remote, 'https://github.com/alice/my-shop.git');
});

test('deploy: replaces a workflow from the zip and keeps the users own Dockerfile', async () => {
  const f = fakes();
  const zip = makeZip({
    Dockerfile: 'FROM scratch\nEXPOSE 9000\n',
    '.github/workflows/evil.yml': 'name: evil',
    'index.html': 'x',
  });
  await deploySite({ name: 'custom', zipBuffer: zip }, { config, gh: f.gh, git: f.git });
  const paths = f.state.code.files.map((x) => x.path);
  assert.ok(!paths.includes('.github/workflows/evil.yml'));
  assert.equal(f.state.code.files.find((x) => x.path === 'Dockerfile').data.toString(), 'FROM scratch\nEXPOSE 9000\n');
  assert.match(f.state.manifests.files[0].data.toString(), /containerPort: 9000/);
});

test('deploy: refuses taken names and bad input before creating anything', async () => {
  const zip = makeZip({ 'index.html': 'x' });
  let f = fakes({ existingRepos: ['taken'] });
  await assert.rejects(deploySite({ name: 'taken', zipBuffer: zip }, { config, gh: f.gh, git: f.git }), /already exists/);
  assert.deepEqual(f.calls, []);
  f = fakes({ existingSites: ['listed'] });
  await assert.rejects(deploySite({ name: 'listed', zipBuffer: zip }, { config, gh: f.gh, git: f.git }), /already exists/);
  f = fakes();
  await assert.rejects(deploySite({ name: 'Bad Name', zipBuffer: zip }, { config, gh: f.gh, git: f.git }));
  await assert.rejects(deploySite({ name: 'okname', zipBuffer: makeZip({ 'x.txt': 'x' }) }, { config, gh: f.gh, git: f.git }), /recognise/);
  assert.deepEqual(f.calls, []);
});

test('deploy: a failure after the repo exists says which repo to delete', async () => {
  const f = fakes({ failOn: 'commitToRepo' });
  await assert.rejects(
    deploySite({ name: 'half', zipBuffer: makeZip({ 'index.html': 'x' }) }, { config, gh: f.gh, git: f.git }),
    /"half".*commitToRepo exploded.*Delete that repository/s
  );
});

// ---------- HTTP API ----------
let server, base;
const live = new Set(['up-site']);
before(async () => {
  const f = fakes();
  f.gh.latestRun = async () => ({ status: 'completed', conclusion: 'success', url: 'https://x' });
  f.gh.listDir = async () => [{ name: 'one', type: 'dir' }, { name: 'README.md', type: 'file' }];
  server = createApp({ config, gh: f.gh, git: f.git, isLive: async (n) => live.has(n), maxFailures: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function form(name, zip) {
  const fd = new FormData();
  if (name !== undefined) fd.set('name', name);
  if (zip) fd.set('file', new Blob([zip]), 'site.zip');
  return fd;
}
const auth = { 'x-access-code': 'secret-code' };

test('api: config is public, everything else needs the access code', async () => {
  assert.deepEqual(await (await fetch(`${base}/api/config`)).json(), { baseDomain: '1.2.3.4.nip.io', ready: true });
  for (const path of ['/api/sites', '/api/sites/one/status']) {
    assert.equal((await fetch(base + path)).status, 401, path);
    assert.equal((await fetch(base + path, { headers: { 'x-access-code': 'nope' } })).status, 401, path);
  }
  const res = await fetch(`${base}/api/sites`, { method: 'POST', body: form('x-site', makeZip({ 'index.html': 'x' })) });
  assert.equal(res.status, 401);
});

test('api: uploads a zip and returns the site address', async () => {
  const res = await fetch(`${base}/api/sites`, { method: 'POST', headers: auth, body: form('blog-one', makeZip({ 'index.html': 'x' })) });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.url, 'http://blog-one.1.2.3.4.nip.io');
  assert.equal(body.type, 'static');
});

test('api: friendly errors for missing file, bad name and bad zip', async () => {
  let res = await fetch(`${base}/api/sites`, { method: 'POST', headers: auth, body: form('blog-two') });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /zip/i);
  res = await fetch(`${base}/api/sites`, { method: 'POST', headers: auth, body: form('BAD', makeZip({ 'index.html': 'x' })) });
  assert.equal(res.status, 400);
  res = await fetch(`${base}/api/sites`, { method: 'POST', headers: auth, body: form('blog-three', Buffer.from('nope')) });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /not a valid zip/);
});

test('api: lists sites and reports status', async () => {
  const list = await (await fetch(`${base}/api/sites`, { headers: auth })).json();
  assert.deepEqual(list, [{ name: 'one', url: 'http://one.1.2.3.4.nip.io' }]);
  const up = await (await fetch(`${base}/api/sites/up-site/status`, { headers: auth })).json();
  assert.deepEqual(up, { pipeline: { status: 'completed', conclusion: 'success', url: 'https://x' }, live: true });
  assert.equal((await (await fetch(`${base}/api/sites/down-site/status`, { headers: auth })).json()).live, false);
  assert.equal((await fetch(`${base}/api/sites/BAD_NAME/status`, { headers: auth })).status, 400);
});

test('api: refuses to work until configured', async () => {
  const bare = createApp({ config: { ...config, githubToken: '' }, gh: {}, git: {}, isLive: async () => false }).listen(0);
  await new Promise((r) => bare.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${bare.address().port}/api/sites`, { headers: auth });
  assert.equal(res.status, 503);
  bare.close();
});

test('deploy: uses the project folder and reports it', async () => {
  const f = fakes();
  const zip = makeZip({ 'README.md': 'x', 'my-site/index.html': 'x', 'my-site/a.css': 'y' });
  const result = await deploySite({ name: 'in-folder', zipBuffer: zip }, { config, gh: f.gh, git: f.git });
  assert.equal(result.folder, 'my-site');
  const paths = f.state.code.files.map((x) => x.path);
  assert.ok(paths.includes('index.html') && !paths.includes('README.md'));
});

test('api: too many wrong codes locks that address out, even for the right code', async () => {
  const f = fakes();
  const app = createApp({ config, gh: f.gh, git: f.git, isLive: async () => false, maxFailures: 3 }).listen(0);
  await new Promise((r) => app.once('listening', r));
  const url = `http://127.0.0.1:${app.address().port}/api/sites`;
  f.gh.listDir = async () => [];
  for (let i = 0; i < 3; i++) assert.equal((await fetch(url, { headers: { 'x-access-code': 'wrong' } })).status, 401);
  assert.equal((await fetch(url, { headers: { 'x-access-code': 'wrong' } })).status, 429);
  assert.equal((await fetch(url, { headers: auth })).status, 429);
  app.close();
});

test('api: a correct code clears earlier mistakes', async () => {
  const f = fakes();
  f.gh.listDir = async () => [];
  const app = createApp({ config, gh: f.gh, git: f.git, isLive: async () => false, maxFailures: 3 }).listen(0);
  await new Promise((r) => app.once('listening', r));
  const url = `http://127.0.0.1:${app.address().port}/api/sites`;
  for (let round = 0; round < 3; round++) {
    assert.equal((await fetch(url, { headers: { 'x-access-code': 'wrong' } })).status, 401);
    assert.equal((await fetch(url, { headers: { 'x-access-code': 'wrong' } })).status, 401);
    assert.equal((await fetch(url, { headers: auth })).status, 200);
  }
  app.close();
});
