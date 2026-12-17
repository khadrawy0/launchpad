import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const run = promisify(execFile);
const IDENTITY = ['-c', 'user.name=Launchpad', '-c', 'user.email=launchpad@users.noreply.github.com'];

function scrub(text, token) {
  if (!token) return text;
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64');
  return String(text).replaceAll(token, '***').replaceAll(b64, '***');
}

async function git(args, { cwd, token }) {
  // The token goes in an HTTP header for this one command, never into the URL
  // or the repo's config file.
  const auth = token
    ? ['-c', `http.extraheader=Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]
    : [];
  try {
    return await run('git', [...IDENTITY, ...auth, ...args], {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (err) {
    throw new Error(`git ${args[0]} failed: ${scrub(err.stderr || err.message, token)}`);
  }
}

async function writeFiles(dir, files) {
  for (const f of files) {
    const target = join(dir, f.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, f.data);
  }
}

// Create a brand-new repository history from `files` and push it.
export async function pushFiles({ remote, token, files, message, branch = 'main' }) {
  const dir = await mkdtemp(join(tmpdir(), 'launchpad-'));
  try {
    await git(['init', '-b', branch], { cwd: dir });
    await writeFiles(dir, files);
    await git(['add', '-A'], { cwd: dir });
    await git(['commit', '-m', message], { cwd: dir });
    await git(['remote', 'add', 'origin', remote], { cwd: dir });
    await git(['push', 'origin', branch], { cwd: dir, token });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Add or change files in an existing repository (clone, commit, push).
export async function commitToRepo({ remote, token, files, message }) {
  const dir = await mkdtemp(join(tmpdir(), 'launchpad-'));
  try {
    await git(['clone', '--depth', '1', remote, dir], { token });
    await writeFiles(dir, files);
    await git(['add', '-A'], { cwd: dir });
    for (let attempt = 1; ; attempt++) {
      try {
        const status = await git(['status', '--porcelain'], { cwd: dir });
        if (status.stdout.trim() && attempt === 1) await git(['commit', '-m', message], { cwd: dir });
        await git(['push', 'origin', 'HEAD'], { cwd: dir, token });
        return;
      } catch (err) {
        if (attempt >= 3) throw err;
        // Someone else (a CI run) pushed first: take their changes and retry.
        await git(['pull', '--rebase', 'origin', 'HEAD'], { cwd: dir, token });
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
