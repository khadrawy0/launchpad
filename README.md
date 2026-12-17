# Launchpad

Upload a project as a zip. Launchpad creates a GitHub repo for it, and the
pipeline tests it, builds it, publishes the image and deploys it on the cluster.
You get a link.

    zip upload -> new GitHub repo -> GitHub Actions (test, build, push image)
              -> manifests-repo updated -> ArgoCD deploys -> http://<name>.<BASE_DOMAIN>

Supported: Node (server with `npm start`, Vite, Create React App), Java (Maven),
Laravel, static sites (index.html), or any project that has its own Dockerfile.

## Where things run

- **Hosting server** (k3s + ArgoCD): runs the uploaded sites.
- **Launchpad server** (a separate small EC2 with Docker): runs only this app.
  It talks to GitHub and Docker Hub over the internet and never touches the cluster.

## One-time setup

1. **GitHub token (classic).** GitHub -> Settings -> Developer settings ->
   Personal access tokens -> Tokens (classic). Scopes: `repo` and `workflow`.
2. **Push this folder** to a new GitHub repo named exactly `launchpad`, and add
   two secrets to it: `DOCKERHUB_USERNAME`, `DOCKERHUB_TOKEN`. The first push
   builds the image and publishes it to Docker Hub as `<you>/launchpad:latest`.
3. **On the hosting server (k3s)**, tell ArgoCD to deploy every site automatically.
   Replace `YOUR_GITHUB_USER` in `bootstrap/sites-appset.yaml` and apply it once:

       kubectl apply -f sites-appset.yaml

4. **Create the Launchpad server:** a small EC2 instance (t3.small), Ubuntu 24.04,
   with its own Elastic IP. Security group: SSH (22) from your IP, HTTP (80) from anywhere.
5. **Install Docker** on it:

       curl -fsSL https://get.docker.com | sudo sh
       sudo usermod -aG docker ubuntu

   Log out and back in.
6. **Copy the `deploy/` folder** to the server (for example to `~/launchpad`),
   then:

       cd ~/launchpad
       cp launchpad.env.example launchpad.env
       chmod 600 launchpad.env
       nano launchpad.env          # fill in every value
       nano docker-compose.yml     # replace YOUR_DOCKERHUB_USER
       docker compose up -d

7. Open `http://<launchpad-server-ip>` and enter your access code.

To update Launchpad after a new push to the repo:

    cd ~/launchpad && docker compose pull && docker compose up -d

If the hosting server's address changes, update `BASE_DOMAIN` in `launchpad.env`
and restart (`docker compose up -d`).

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
