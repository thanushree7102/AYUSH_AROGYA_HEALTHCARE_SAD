# Docker + CI/CD for the Siddha app

## Files
| File | What it does |
|---|---|
| `Dockerfile` | Builds the frontend and runs all 8 services in one container (port 5000 inside) |
| `.dockerignore` | Keeps `.env`, keys, `node_modules`, databases out of the image |
| `docker-compose.yml` | Runs the container with your `.env`, on host port **5100** |
| `.github/workflows/ci.yml` | On every push: install, syntax check, build frontend, build Docker image. Never touches AWS |
| `.github/workflows/deploy.yml` | Manual only ("Run workflow" + type `DEPLOY`). SSHes to EC2, backs up, pulls, builds, restarts pm2 |

## Run locally / on the server with Docker
```bash
docker compose up -d --build
curl http://127.0.0.1:5100/v1/health
docker compose logs -f
```
Port 5100 is used so it never clashes with the pm2 app on 5000.

## Switch production from pm2 to Docker (optional, later)
```bash
pm2 stop siddha && pm2 save
# in docker-compose.yml change "127.0.0.1:5100:5000" to "127.0.0.1:5000:5000"
docker compose up -d --build
```
nginx keeps working unchanged (it forwards to 127.0.0.1:5000).
Rollback: `docker compose down && pm2 start siddha`.

## Secrets for the Deploy workflow
GitHub repo → Settings → Secrets and variables → Actions:
- `EC2_HOST` = server IP
- `EC2_USER` = `ubuntu`
- `EC2_SSH_KEY` = full contents of `siddha.pem`

Port 22 in the EC2 Security Group must allow GitHub Actions (0.0.0.0/0), or the deploy can't connect.
