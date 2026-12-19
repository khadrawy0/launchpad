import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';

const NAME_RULE = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;

// Where the deployment is, based on the pipeline run and the live check.
function stepStates(status) {
  const run = status?.pipeline;
  let pipeline = 'pending';
  if (run) {
    if (run.status !== 'completed') pipeline = 'active';
    else pipeline = run.conclusion === 'success' ? 'done' : 'failed';
  }
  let site = 'pending';
  if (status?.live) site = 'done';
  else if (pipeline === 'done') site = 'active';
  return ['done', pipeline, site];
}

const LABELS = [
  { done: 'Code uploaded to GitHub', active: 'Uploading code', pending: 'Uploading code', failed: '' },
  { done: 'Tests passed and image published', active: 'Testing and building the image', pending: 'Waiting for the pipeline to start', failed: 'The pipeline failed' },
  { done: 'Site is live', active: 'Deploying to the server (a few minutes)', pending: 'Waiting for the image', failed: '' },
];

export default function App() {
  const [code, setCode] = useState(() => sessionStorage.getItem('code') || '');
  const [name, setName] = useState('');
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [baseDomain, setBaseDomain] = useState('');
  const [deployment, setDeployment] = useState(null);
  const [status, setStatus] = useState(null);
  const [sites, setSites] = useState([]);

  useEffect(() => { api.config().then((c) => setBaseDomain(c.baseDomain)).catch(() => {}); }, []);

  const loadSites = useCallback(async () => {
    if (!code) return;
    try { setSites(await api.sites(code)); } catch { /* shown on deploy */ }
  }, [code]);
  // Load the list on first visit, after a deploy and when leaving the code field,
  // never on each keystroke (wrong codes are counted and eventually locked out).
  useEffect(() => { loadSites(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Follow the deployment until it is live or the pipeline fails.
  const steps = stepStates(status);
  const finished = steps[2] === 'done' || steps[1] === 'failed';
  useEffect(() => {
    if (!deployment || finished) return undefined;
    const tick = () => api.status(code, deployment.name).then(setStatus).catch(() => {});
    tick();
    const timer = setInterval(tick, 5000);
    return () => clearInterval(timer);
  }, [deployment, finished, code]);
  useEffect(() => { if (steps[2] === 'done') loadSites(); }, [steps[2]]); // eslint-disable-line react-hooks/exhaustive-deps

  const nameOk = NAME_RULE.test(name);

  async function submit(event) {
    event.preventDefault();
    setError('');
    setBusy(true);
    sessionStorage.setItem('code', code);
    try {
      const result = await api.deploy(code, name, file);
      setDeployment(result);
      setStatus(null);
      setName('');
      setFile(null);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <header>
        <h1>Launchpad</h1>
        <p>Upload your site as a zip. We test it, build it and give you a link.</p>
      </header>

      <div className="layout">
        <form className="card" onSubmit={submit}>
          <label>
            Access code
            <input type="password" value={code} onChange={(e) => setCode(e.target.value)} onBlur={loadSites} autoComplete="off" required />
          </label>

          <label>
            Site name
            <input
              value={name}
              onChange={(e) => setName(e.target.value.toLowerCase())}
              placeholder="my-portfolio"
              maxLength={30}
              required
              aria-describedby="name-hint"
            />
          </label>
          <p id="name-hint" className={`hint ${name && !nameOk ? 'bad' : ''}`}>
            {name && !nameOk
              ? 'Use 3 to 30 lowercase letters, numbers or hyphens, starting with a letter.'
              : `Your site will be at ${name || 'my-portfolio'}.${baseDomain || '…'}`}
          </p>

          <label>
            Project zip
            <input type="file" accept=".zip,application/zip" onChange={(e) => setFile(e.target.files[0] || null)} required />
          </label>
          <p className="hint">Node, Java (Maven), Laravel, a static site, a Dockerfile, or a docker-compose.yml with several services and a database. Up to 50 MB.</p>

          {error && <p className="error" role="alert">{error}</p>}
          <button className="primary" disabled={busy || !nameOk || !file || !code}>
            {busy ? 'Uploading…' : 'Deploy'}
          </button>
        </form>

        <section className="card" aria-live="polite">
          {!deployment ? (
            <>
              <h2>Your sites</h2>
              {sites.length === 0 && <p className="hint">Nothing deployed yet. Enter the access code to see your sites.</p>}
              <ul className="sites">
                {sites.map((s) => (
                  <li key={s.name}><a href={s.url} target="_blank" rel="noreferrer">{s.name}</a></li>
                ))}
              </ul>
            </>
          ) : (
            <>
              <h2>Deploying {deployment.name}</h2>
              <p className="hint">
                Detected: {deployment.type}
                {deployment.folder && ` (using the folder "${deployment.folder}/" from your zip)`}
                {' '}
                <a href={deployment.repo} target="_blank" rel="noreferrer">View on GitHub</a>
              </p>
              {deployment.services && (
                <p className="hint">Services: {deployment.services.join(', ')}</p>
              )}
              {deployment.warnings?.length > 0 && (
                <ul className="warnings" aria-label="Things to check">
                  {deployment.warnings.map((w) => <li key={w}>{w}</li>)}
                </ul>
              )}
              <ol className="steps">
                {steps.map((state, i) => (
                  <li key={i} className={state}>
                    <span className="mark" aria-hidden="true" />
                    {LABELS[i][state]}
                    {i === 1 && state === 'failed' && status?.pipeline?.url && (
                      <> <a href={status.pipeline.url} target="_blank" rel="noreferrer">See the log</a></>
                    )}
                  </li>
                ))}
              </ol>
              {steps[2] === 'done' && (
                <a className="open" href={deployment.url} target="_blank" rel="noreferrer">Open {deployment.url.replace('http://', '')}</a>
              )}
              <button type="button" className="link" onClick={() => { setDeployment(null); setStatus(null); }}>
                {finished ? 'Deploy another site' : 'Back to my sites'}
              </button>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
