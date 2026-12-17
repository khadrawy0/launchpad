import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { UserError } from './errors.js';
import { missingConfig } from './config.js';
import { checkName } from './names.js';
import { deploySite } from './deploy.js';

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

export function createApp({ config, gh, git, isLive }) {
  const app = express();
  app.disable('x-powered-by');

  app.get('/api/health', (req, res) => res.json({ status: 'ok' }));
  app.get('/api/config', (req, res) =>
    res.json({ baseDomain: config.baseDomain, ready: missingConfig(config).length === 0 })
  );

  function requireCode(req, res, next) {
    if (missingConfig(config).length > 0) {
      return res.status(503).json({ error: 'Launchpad is not configured yet. Set its environment variables.' });
    }
    const given = Buffer.from(String(req.get('x-access-code') || ''));
    const wanted = Buffer.from(config.accessCode);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
      return res.status(401).json({ error: 'Wrong access code.' });
    }
    next();
  }

  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 1 } });

  // The access code is checked before the upload is read.
  app.post('/api/sites', requireCode, upload.single('file'), wrap(async (req, res) => {
    if (!req.file) throw new UserError('Choose a zip file to upload.');
    const result = await deploySite({ name: req.body.name, zipBuffer: req.file.buffer }, { config, gh, git });
    res.status(201).json(result);
  }));

  app.get('/api/sites', requireCode, wrap(async (req, res) => {
    const dirs = await gh.listDir(config.manifestsRepo, 'sites');
    res.json(
      dirs.filter((d) => d.type === 'dir').map((d) => ({ name: d.name, url: `http://${d.name}.${config.baseDomain}` }))
    );
  }));

  app.get('/api/sites/:name/status', requireCode, wrap(async (req, res) => {
    const { name } = req.params;
    if (checkName(name)) throw new UserError('Invalid site name.');
    const [pipeline, live] = await Promise.all([gh.latestRun(name).catch(() => null), isLive(name)]);
    res.json({ pipeline, live });
  }));

  // The built web page (present in the Docker image, absent in development).
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir));
    app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile('index.html', { root: publicDir }));
  }

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof UserError) return res.status(err.status).json({ error: err.message });
    if (err instanceof multer.MulterError) {
      const tooBig = err.code === 'LIMIT_FILE_SIZE';
      return res.status(tooBig ? 413 : 400).json({ error: tooBig ? 'The zip is too large (limit 50 MB).' : err.message });
    }
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong on the server.' });
  });

  return app;
}
