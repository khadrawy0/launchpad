import path from 'node:path';
import { parse, stringify } from 'yaml';
import { UserError } from './errors.js';

export const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'];

const MAX_SERVICES = 8;
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const PREFERRED_PUBLIC = ['frontend', 'web', 'nginx', 'app', 'site', 'client', 'ui', 'www', 'proxy'];

// Well-known images: the port they listen on and how much memory they may use.
const KNOWN = {
  postgres: { port: 5432, memory: '512Mi' }, postgresql: { port: 5432, memory: '512Mi' },
  mysql: { port: 3306, memory: '768Mi' }, mariadb: { port: 3306, memory: '512Mi' },
  mongo: { port: 27017, memory: '768Mi' },
  redis: { port: 6379, memory: '128Mi' }, valkey: { port: 6379, memory: '128Mi' },
  memcached: { port: 11211, memory: '128Mi' }, rabbitmq: { port: 5672, memory: '384Mi' },
  nginx: { port: 80, memory: '128Mi' }, httpd: { port: 80, memory: '128Mi' },
  wordpress: { port: 80, memory: '384Mi' }, phpmyadmin: { port: 80, memory: '256Mi' }, adminer: { port: 8080, memory: '128Mi' },
};
const baseName = (image) => String(image).split('/').pop().split(':')[0].split('@')[0];

// Keys that cannot be deployed: better to say so than to deploy something different.
const FATAL = {
  env_file: 'Put the variables under "environment:" instead.',
  privileged: '', network_mode: '', devices: '', cap_add: '', secrets: '', configs: '', extends: '',
};
// Keys that are safe to ignore without telling anyone.
const SILENT = new Set([
  'build', 'image', 'environment', 'ports', 'expose', 'volumes', 'depends_on', 'restart', 'container_name',
  'networks', 'healthcheck', 'labels', 'logging', 'stdin_open', 'tty', 'platform', 'init', 'hostname',
  'links', 'deploy', 'pull_policy',
]);

function interpolate(value, warn) {
  return value.replace(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}/g, (match, name, op, fallback) => {
    if (match === '$$') return '$';
    if (op) return fallback;
    warn(`The variable ${name} has no default in the compose file, so it is empty.`);
    return '';
  });
}

function parseEnv(env, service, warn) {
  if (!env) return [];
  const entries = Array.isArray(env)
    ? env.map((e) => {
        const text = String(e);
        const i = text.indexOf('=');
        return i === -1 ? [text, undefined] : [text.slice(0, i), text.slice(i + 1)];
      })
    : Object.entries(env);
  const out = [];
  for (const [name, value] of entries) {
    if (value === undefined || value === null) {
      warn(`Skipped ${name} on "${service}": it has no value in the compose file.`);
      continue;
    }
    out.push({ name, value: interpolate(String(value), warn) });
  }
  return out;
}

function parsePort(entry, service) {
  if (typeof entry === 'number') return { container: entry };
  if (entry && typeof entry === 'object') {
    if ((entry.protocol || 'tcp') !== 'tcp') return null;
    if (!Number.isInteger(Number(entry.target))) throw new UserError(`Service "${service}" has a port Launchpad can't read.`);
    return { container: Number(entry.target) };
  }
  if (typeof entry === 'string') {
    const [spec, proto] = entry.split('/');
    if (proto && proto.toLowerCase() !== 'tcp') return null;
    const last = spec.split(':').at(-1);
    if (!/^\d+$/.test(last)) {
      throw new UserError(`Service "${service}" uses a port format Launchpad can't read (${entry}). Use a single port like "8080:80".`);
    }
    return { container: Number(last) };
  }
  throw new UserError(`Service "${service}" has a port Launchpad can't read.`);
}

const volumeName = (raw) => String(raw).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

function parseMounts(list, service) {
  const mounts = [];
  for (const v of list || []) {
    let source = null;
    let target;
    let readOnly = false;
    if (typeof v === 'string') {
      const parts = v.split(':');
      if (parts.length === 1) {
        target = parts[0];
      } else {
        source = parts[0];
        target = parts[1];
        readOnly = parts[2] === 'ro';
      }
    } else if (v && typeof v === 'object') {
      if (v.type === 'bind') source = v.source || '.';
      else source = v.type === 'tmpfs' ? null : v.source || null;
      target = v.target;
      readOnly = Boolean(v.read_only);
    }
    if (typeof target !== 'string' || !target.startsWith('/')) {
      throw new UserError(`Service "${service}" has a volume Launchpad can't read.`);
    }
    if (source && /^[./~]/.test(source)) {
      throw new UserError(
        `Service "${service}" mounts a folder from your computer (${source}). Use a named volume instead, for example "data:${target}".`
      );
    }
    const name = source ? volumeName(source) : null;
    if (source && !name) throw new UserError(`Service "${service}" has a volume with an unusable name (${source}).`);
    mounts.push({ source: name, target, readOnly });
  }
  return mounts;
}

function parseBuild(build, service) {
  if (!build) return null;
  const context = typeof build === 'string' ? build : build.context || '.';
  const dockerfile = typeof build === 'object' && build.dockerfile ? build.dockerfile : 'Dockerfile';
  if (/^(https?:|git@|github\.com)/.test(context)) {
    throw new UserError(`Service "${service}" builds from a web address. Put the code in the zip instead.`);
  }
  const dir = path.posix.normalize(context);
  if (dir.startsWith('..') || path.posix.isAbsolute(dir)) {
    throw new UserError(`Service "${service}" builds from outside the project folder.`);
  }
  return { context: dir, dockerfile: path.posix.normalize(path.posix.join(dir, dockerfile)) };
}

function exposedPorts(text) {
  const ports = [];
  for (const m of text.matchAll(/^\s*EXPOSE\s+(.+)$/gim)) {
    for (const token of m[1].split(/\s+/)) {
      const [port, proto] = token.split('/');
      if (/^\d+$/.test(port) && (!proto || proto.toLowerCase() === 'tcp')) ports.push(Number(port));
    }
  }
  return ports;
}

function chooseProbablePublic(models, warn) {
  const candidates = models.filter((m) => m.published.length > 0);
  if (candidates.length === 0) {
    throw new UserError(
      "No service publishes a port, so Launchpad can't tell which one is the website. " +
      'Add ports: ["8080:80"] to your web service.'
    );
  }
  if (candidates.length === 1) return candidates[0];
  const chosen = PREFERRED_PUBLIC.map((n) => candidates.find((c) => c.name === n)).find(Boolean) || candidates[0];
  warn(`Several services publish ports. Launchpad exposes "${chosen.name}" as the website.`);
  return chosen;
}

const toYaml = (docs) => docs.map((d) => stringify(d, { lineWidth: 0 })).join('---\n');

export function planCompose({ files, composeFile, name, dockerhubUsername, baseDomain }) {
  const file = files.find((f) => f.path === composeFile);
  let doc;
  try {
    doc = parse(file.data.toString('utf8'), { merge: true });
  } catch (err) {
    throw new UserError(`${composeFile} is not valid YAML: ${String(err.message).split('\n')[0]}`);
  }
  const defs = doc?.services;
  if (!defs || typeof defs !== 'object' || Object.keys(defs).length === 0) {
    throw new UserError(`${composeFile} has no services.`);
  }
  if (Object.keys(defs).length > MAX_SERVICES) {
    throw new UserError(`Too many services (limit ${MAX_SERVICES}).`);
  }

  const warnings = [];
  const warn = (message) => { if (!warnings.includes(message)) warnings.push(message); };

  const models = Object.entries(defs).map(([service, def]) => {
    if (!DNS_LABEL.test(service)) {
      throw new UserError(`Service name "${service}" must use lowercase letters, numbers and hyphens only. Rename it in ${composeFile}.`);
    }
    if (!def || typeof def !== 'object') throw new UserError(`Service "${service}" is empty.`);

    for (const key of Object.keys(def)) {
      if (key in FATAL) {
        throw new UserError(`Service "${service}" uses "${key}", which Launchpad can't deploy yet. ${FATAL[key]}`.trim());
      }
      if (!SILENT.has(key)) warn(`Ignored "${key}" on service "${service}".`);
    }

    const build = parseBuild(def.build, service);
    if (!build && !def.image) throw new UserError(`Service "${service}" has neither "build" nor "image".`);

    const published = (def.ports || []).map((p) => parsePort(p, service)).filter(Boolean);
    const ports = new Set(published.map((p) => p.container));
    for (const e of def.expose || []) if (/^\d+$/.test(String(e))) ports.add(Number(e));
    if (build) {
      const dockerfile = files.find((f) => f.path === build.dockerfile);
      if (!dockerfile) throw new UserError(`Service "${service}" needs ${build.dockerfile}, but it is not in the zip.`);
      for (const p of exposedPorts(dockerfile.data.toString('utf8'))) ports.add(p);
    }
    const known = KNOWN[baseName(def.image || '')];
    if (ports.size === 0 && known && !build) ports.add(known.port);

    const mounts = parseMounts(def.volumes, service);
    const env = parseEnv(def.environment, service, warn);
    // Postgres needs its data in a sub-folder when the volume root is not empty.
    if (!build && /^postgres(ql)?$/.test(baseName(def.image)) && !env.some((e) => e.name === 'PGDATA')
        && mounts.some((m) => m.source && m.target === '/var/lib/postgresql/data')) {
      env.push({ name: 'PGDATA', value: '/var/lib/postgresql/data/pgdata' });
    }

    return {
      name: service,
      build,
      image: build ? `${dockerhubUsername}/${name}-${service}:latest` : String(def.image),
      env,
      mounts,
      published,
      ports: [...ports].sort((a, b) => a - b),
      memory: (!build && known?.memory) || '384Mi',
    };
  });

  const site = chooseProbablePublic(models, warn);
  const sitePort = site.published[0].container;

  const manifests = [];
  const claims = new Set();

  for (const m of models) {
    if (m.ports.length === 0 && m !== site) {
      warn(`Launchpad can't tell which port "${m.name}" listens on, so other services can't reach it. Add expose: ["PORT"] to it.`);
    }
    const volumes = [];
    const volumeMounts = [];
    let anon = 0;
    for (const mount of m.mounts) {
      const volName = mount.source || `scratch-${++anon}`;
      if (!volumes.some((v) => v.name === volName)) {
        if (mount.source) {
          claims.add(mount.source);
          volumes.push({ name: volName, persistentVolumeClaim: { claimName: mount.source } });
        } else {
          volumes.push({ name: volName, emptyDir: {} });
        }
      }
      volumeMounts.push({ name: volName, mountPath: mount.target, ...(mount.readOnly ? { readOnly: true } : {}) });
    }
    const stateful = m.mounts.some((x) => x.source);

    const container = {
      name: 'main',
      image: m.image,
      ...(m.ports.length ? { ports: m.ports.map((p) => ({ containerPort: p })) } : {}),
      ...(m.env.length ? { env: m.env.map((e) => ({ name: e.name, value: e.value })) } : {}),
      ...(volumeMounts.length ? { volumeMounts } : {}),
      resources: { requests: { memory: '64Mi' }, limits: { memory: m.memory } },
    };
    const docs = [{
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: m.name },
      spec: {
        replicas: 1,
        ...(stateful ? { strategy: { type: 'Recreate' } } : {}),
        selector: { matchLabels: { app: m.name } },
        template: {
          metadata: { labels: { app: m.name } },
          spec: {
            // Keeps Kubernetes from injecting <SERVICE>_PORT variables that clash with the app's own.
            enableServiceLinks: false,
            containers: [container],
            ...(volumes.length ? { volumes } : {}),
          },
        },
      },
    }];
    if (m.ports.length) {
      docs.push({
        apiVersion: 'v1',
        kind: 'Service',
        metadata: { name: m.name },
        spec: {
          selector: { app: m.name },
          ports: m.ports.map((p) => ({ name: `p${p}`, port: p, targetPort: p })),
        },
      });
    }
    manifests.push({ path: `${m.name}.yaml`, text: toYaml(docs) });
  }

  if (claims.size) {
    manifests.push({
      path: 'volumes.yaml',
      text: toYaml([...claims].map((claim) => ({
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name: claim },
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '2Gi' } } },
      }))),
    });
  }

  manifests.push({
    path: 'ingress.yaml',
    text: toYaml([{
      apiVersion: 'networking.k8s.io/v1',
      kind: 'Ingress',
      metadata: { name: name },
      spec: {
        rules: [{
          host: `${name}.${baseDomain}`,
          http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: site.name, port: { number: sitePort } } } }] },
        }],
      },
    }]),
  });

  return {
    manifests,
    serviceNames: models.map((m) => m.name),
    buildServices: models.filter((m) => m.build).map((m) => m.name),
    publicService: site.name,
    publicPort: sitePort,
    warnings,
  };
}
