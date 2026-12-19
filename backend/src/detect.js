import { UserError } from './errors.js';
import { COMPOSE_FILES } from './compose.js';

const SPA_NGINX = `server {
  listen 80;
  root /usr/share/nginx/html;
  index index.html;
  location / { try_files $uri /index.html; }
}
`;

function staticBuild(outDir, hasLock) {
  return {
    type: 'node-static',
    port: 80,
    memoryLimit: '128Mi',
    ignore: [],
    extraFiles: [{ path: 'nginx.conf', text: SPA_NGINX }],
    dockerfile: `FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN ${hasLock ? 'npm ci' : 'npm install'}
COPY . .
RUN npm run build

FROM nginx:alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/${outDir} /usr/share/nginx/html
EXPOSE 80
`,
  };
}

function nodeServer(hasLock) {
  return {
    type: 'node',
    port: 3000,
    memoryLimit: '384Mi',
    ignore: [],
    dockerfile: `FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000
COPY package*.json ./
RUN ${hasLock ? 'npm ci --omit=dev' : 'npm install --omit=dev'}
COPY . .
EXPOSE 3000
CMD ["npm", "start"]
`,
  };
}

const JAVA = {
  type: 'java',
  port: 8080,
  memoryLimit: '768Mi',
  ignore: ['target'],
  dockerfile: `FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /app
COPY . .
RUN mvn -q -DskipTests package \\
 && cp "$(ls target/*.jar | grep -v original | head -1)" app.jar

FROM eclipse-temurin:21-jre
WORKDIR /app
ENV SERVER_PORT=8080 PORT=8080
COPY --from=build /app/app.jar app.jar
EXPOSE 8080
CMD ["java", "-Xmx400m", "-jar", "app.jar"]
`,
};

const LARAVEL = {
  type: 'laravel',
  port: 80,
  memoryLimit: '384Mi',
  ignore: ['vendor'],
  dockerfile: `FROM composer:2 AS vendor
WORKDIR /app
COPY composer.json composer.lock* ./
RUN composer install --no-dev --no-interaction --no-scripts --prefer-dist --ignore-platform-reqs

FROM php:8.3-apache
RUN docker-php-ext-install pdo pdo_mysql && a2enmod rewrite
ENV APACHE_DOCUMENT_ROOT=/var/www/html/public
RUN sed -ri -e 's!/var/www/html!\${APACHE_DOCUMENT_ROOT}!g' /etc/apache2/sites-available/*.conf /etc/apache2/apache2.conf /etc/apache2/conf-available/*.conf
WORKDIR /var/www/html
COPY . .
COPY --from=vendor /app/vendor ./vendor
RUN mkdir -p storage bootstrap/cache && chown -R www-data:www-data storage bootstrap/cache
EXPOSE 80
`,
};

const STATIC = {
  type: 'static',
  port: 80,
  memoryLimit: '128Mi',
  ignore: [],
  dockerfile: `FROM nginx:alpine
COPY . /usr/share/nginx/html
EXPOSE 80
`,
};

function parseJson(file, label) {
  try {
    return JSON.parse(file.data.toString('utf8'));
  } catch {
    throw new UserError(`${label} is not valid JSON.`);
  }
}

export function detectProject(files) {
  const get = (path) => files.find((f) => f.path === path);

  // A compose file means several services (for example frontend, backend, database).
  const composeFile = COMPOSE_FILES.find((n) => get(n));
  if (composeFile) {
    return { type: 'compose', composeFile, port: null, memoryLimit: null, ignore: [], dockerfile: null };
  }

  const dockerfile = get('Dockerfile');
  if (dockerfile) {
    const match = dockerfile.data.toString('utf8').match(/^\s*EXPOSE\s+(\d+)/im);
    return { type: 'docker', port: match ? Number(match[1]) : 80, memoryLimit: '384Mi', ignore: [], dockerfile: null };
  }

  const composer = get('composer.json');
  if (composer) {
    if (parseJson(composer, 'composer.json').require?.['laravel/framework']) return LARAVEL;
    throw new UserError('PHP projects are supported only when they use Laravel.');
  }

  if (get('pom.xml')) return JAVA;
  if (get('build.gradle') || get('build.gradle.kts')) {
    throw new UserError('Gradle projects are not supported yet. Use Maven (pom.xml) or add your own Dockerfile.');
  }

  const pkgFile = get('package.json');
  if (pkgFile) {
    const pkg = parseJson(pkgFile, 'package.json');
    const scripts = pkg.scripts || {};
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const hasLock = Boolean(get('package-lock.json'));
    if (deps['react-scripts'] && scripts.build) return staticBuild('build', hasLock);
    if (deps.vite && scripts.build && !scripts.start) return staticBuild('dist', hasLock);
    if (scripts.start) return nodeServer(hasLock);
    throw new UserError('This Node project needs a "start" script in package.json (or a Vite / Create React App build).');
  }

  if (get('index.html')) return STATIC;

  throw new UserError(describeUnknown(files));
}

const MARKERS = [...COMPOSE_FILES, 'Dockerfile', 'composer.json', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'package.json', 'index.html'];

// Tell the person what the zip contained, so the mistake is easy to spot.
function describeUnknown(files) {
  const top = [...new Set(files.map((f) => {
    const [first, ...rest] = f.path.split('/');
    return rest.length ? `${first}/` : first;
  }))];
  const shown = top.slice(0, 8).join(', ') + (top.length > 8 ? ', ...' : '');
  const hints = [];
  if (files.some((f) => /\.html?$/i.test(f.path)) && !files.some((f) => f.path === 'index.html')) {
    hints.push('Rename your main page to index.html.');
  }
  if (files.some((f) => f.path.endsWith('.py'))) hints.push('Python projects need their own Dockerfile.');
  if (files.some((f) => f.path.endsWith('.php'))) {
    hints.push('Plain PHP projects need their own Dockerfile (Laravel is detected from composer.json).');
  }
  return [
    `Couldn't recognise this project. The zip contains: ${shown}.`,
    'Expected index.html, package.json, pom.xml, composer.json (Laravel), docker-compose.yml or a Dockerfile in the main folder.',
    ...hints,
  ].join(' ');
}

// Folders (up to two levels down) that contain a project marker file.
// When a folder has a compose file, the folders inside it are part of that project.
function candidateFolders(files) {
  const found = new Map(); // folder -> has a compose file
  for (const f of files) {
    const parts = f.path.split('/');
    const file = parts.at(-1);
    if (parts.length >= 2 && parts.length <= 3 && MARKERS.includes(file)) {
      const dir = parts.slice(0, -1).join('/');
      found.set(dir, found.get(dir) || COMPOSE_FILES.includes(file));
    }
  }
  const composeDirs = [...found].filter(([, hasCompose]) => hasCompose).map(([dir]) => dir);
  return [...found.keys()]
    .filter((dir) => !composeDirs.some((c) => c !== dir && dir.startsWith(`${c}/`)))
    .sort();
}

// Like detectProject, but also finds a project that sits inside a sub-folder.
export function prepareProject(files) {
  if (files.some((f) => MARKERS.includes(f.path))) {
    return { project: detectProject(files), files, folder: '' };
  }
  const folders = candidateFolders(files);
  if (folders.length > 1) {
    throw new UserError(
      `Found several projects in this zip (${folders.join(', ')}). Zip only the one you want to deploy.`
    );
  }
  if (folders.length === 1) {
    const prefix = `${folders[0]}/`;
    const inner = files
      .filter((f) => f.path.startsWith(prefix))
      .map((f) => ({ ...f, path: f.path.slice(prefix.length) }));
    return { project: detectProject(inner), files: inner, folder: folders[0] };
  }
  return { project: detectProject(files), files, folder: '' }; // throws the helpful error
}
