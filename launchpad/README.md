# Launchpad

Upload a project as a zip. Launchpad creates a GitHub repo for it, and the
pipeline tests it, builds it, publishes the image and deploys it on the cluster.
You get a link.

    zip upload -> new GitHub repo -> GitHub Actions (test, build, push image)
              -> manifests-repo updated -> ArgoCD deploys -> http://<name>.<BASE_DOMAIN>

Supported: Node (server with `npm start`, Vite, Create React App), Java (Maven),
Laravel, static sites (index.html), or any project that has its own Dockerfile.

## One-time setup

1. **GitHub token (classic).** GitHub -> Settings -> Developer settings ->
   Personal access tokens -> Tokens (classic). Scopes: `repo` and `workflow`.
   Launchpad uses it to create repos, set their secrets and update manifests-repo.
2. **Push this folder** to a new GitHub repo named exactly `launchpad`.
3. **Add 3 secrets to that repo** (same as for app-repo): `DOCKERHUB_USERNAME`,
   `DOCKERHUB_TOKEN`, `MANIFESTS_PAT`. The first push builds and publishes the image.
4. **manifests-repo:** add the `launchpad/` folder (from `manifests-repo-launchpad/`).
5. **On the server**, create the secret with the values Launchpad needs:

       kubectl create secret generic launchpad-secrets \
         --from-literal=ACCESS_CODE='choose-a-code' \
         --from-literal=GITHUB_TOKEN='ghp_...' \
         --from-literal=GITHUB_OWNER='your-github-username' \
         --from-literal=DOCKERHUB_USERNAME='your-dockerhub-username' \
         --from-literal=DOCKERHUB_TOKEN='your-dockerhub-token'

6. **Tell ArgoCD to deploy every site automatically.** Edit
   `bootstrap/sites-appset.yaml` (replace `YOUR_GITHUB_USER`), then on the server:

       kubectl apply -f sites-appset.yaml

7. **ArgoCD:** create an Application named `launchpad`, path `launchpad`,
   same repo and settings as for taskboard.
8. Open `http://launchpad.54.194.110.48.nip.io` and enter your access code.

If the server's address changes, update `BASE_DOMAIN` and the host in
`launchpad/app.yaml`.

## Run the tests

    cd backend && npm ci && npm test

## Good to know

- Each site gets its own namespace. Names that clash with existing things
  (taskboard, default, argocd, ...) are refused.
- The GitHub repos are private, but the Docker Hub images are public on a free
  Docker Hub account, and they contain the uploaded code.
- A new site appears after ArgoCD's next check (up to about 3 minutes per step).
- Deleting a site is not built in. To remove one: delete its folder under
  `sites/` in manifests-repo (ArgoCD removes it), then delete its GitHub repo.
