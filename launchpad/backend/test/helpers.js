import AdmZip from 'adm-zip';

export function makeZip(files) {
  const zip = new AdmZip();
  for (const [path, content] of Object.entries(files)) zip.addFile(path, Buffer.from(content));
  return zip.toBuffer();
}

export const config = {
  port: 0,
  accessCode: 'secret-code',
  githubToken: 'ghp_testtoken',
  githubOwner: 'alice',
  manifestsRepo: 'manifests-repo',
  dockerhubUsername: 'alicedh',
  dockerhubToken: 'dh-token',
  baseDomain: '1.2.3.4.nip.io',
  siteCheckUrl: 'http://{name}.{name}.svc.cluster.local/',
};
