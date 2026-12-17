import { UserError } from './errors.js';
import { checkName } from './names.js';
import { readZip } from './zip.js';
import { detectProject } from './detect.js';
import { dockerignore, manifestYaml, workflowYaml } from './templates.js';

const text = (path, content) => ({ path, data: Buffer.from(content) });

export async function deploySite({ name, zipBuffer }, { config, gh, git }) {
  const nameError = checkName(name);
  if (nameError) throw new UserError(nameError);

  if (await gh.repoExists(name)) throw new UserError(`A repository named "${name}" already exists.`);
  const existing = await gh.listDir(config.manifestsRepo, 'sites');
  if (existing.some((entry) => entry.name === name)) throw new UserError(`A site named "${name}" already exists.`);

  const uploaded = readZip(zipBuffer);
  const project = detectProject(uploaded);

  // The site's code, minus any workflow of its own, plus what the pipeline needs.
  const files = uploaded.filter((f) => !f.path.startsWith('.github/workflows/'));
  const addIfMissing = (path, content) => {
    if (!files.some((f) => f.path === path)) files.push(text(path, content));
  };
  if (project.dockerfile) addIfMissing('Dockerfile', project.dockerfile);
  for (const extra of project.extraFiles ?? []) addIfMissing(extra.path, extra.text);
  addIfMissing('.dockerignore', dockerignore(project.ignore));
  files.push(text('.github/workflows/ci.yml', workflowYaml({
    name, port: project.port, manifestsRepo: config.manifestsRepo,
  })));

  const manifest = manifestYaml({
    name,
    port: project.port,
    dockerhubUsername: config.dockerhubUsername,
    baseDomain: config.baseDomain,
    memoryLimit: project.memoryLimit,
  });

  const repoUrl = (repo) => `https://github.com/${config.githubOwner}/${repo}.git`;

  await gh.createRepo(name, `Deployed with Launchpad (${project.type})`);
  try {
    await gh.setSecret(name, 'DOCKERHUB_USERNAME', config.dockerhubUsername);
    await gh.setSecret(name, 'DOCKERHUB_TOKEN', config.dockerhubToken);
    await gh.setSecret(name, 'MANIFESTS_PAT', config.githubToken);

    // The manifests go in first: the pipeline's last step edits this file.
    await git.commitToRepo({
      remote: repoUrl(config.manifestsRepo),
      token: config.githubToken,
      files: [text(`sites/${name}/app.yaml`, manifest)],
      message: `Add site ${name}`,
    });

    // Pushing the code is what starts the pipeline.
    await git.pushFiles({
      remote: repoUrl(name),
      token: config.githubToken,
      files,
      message: 'Initial upload from Launchpad',
    });
  } catch (err) {
    throw new Error(
      `Deployment failed after creating the repository "${name}": ${err.message} ` +
      'Delete that repository on GitHub, then try again.'
    );
  }

  return {
    name,
    type: project.type,
    port: project.port,
    repo: `https://github.com/${config.githubOwner}/${name}`,
    url: `http://${name}.${config.baseDomain}`,
  };
}
