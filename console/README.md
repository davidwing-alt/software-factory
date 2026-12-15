# Factory Console

A small web app for the software factory: an intake form, a live tracker, a detail panel per feature, retry from a stage and a spend view. It stores nothing of its own. It reads GitHub as the factory's GitHub App, and creates issues and restarts runs as the signed-in person, so GitHub shows who asked and the factory's allowlists apply to them.

| Page | What it shows |
| --- | --- |
| Tracker (`/`) | Every factory issue in the onboarded repos: a stage stepper, who it is waiting on, time in stage, spend, and links to the issue, spec, PR and latest run. Updates arrive live from the App's webhook (server-sent events); if that drops, the page polls every 30 seconds. |
| Detail panel | The status comment's history, the stage records on the feature branch (triage, analysis, build, quality with the AC→test map and findings) and a **Restart from a stage** form. |
| New feature (`/new`) | The six-field intake form. Creates the issue with the `factory` and `factory:submitted` labels, which starts the pipeline. |
| Spend (`/spend`) | Recorded model cost per month and per feature, against the budgets in each repo's `factory.yml`. |

Who may sign in comes from each repo's `.factory/factory.yml`: submitters, spec approvers and code owners. Only submitters see the form for a repo; submitters and spec approvers may restart runs.

## Configuration

| Variable | Value |
| --- | --- |
| `FACTORY_REPOS` | Onboarded repos, comma-separated (`owner/name`) |
| `PUBLIC_URL` | The console's address, e.g. `https://factory.example.com` |
| `GITHUB_APP_CLIENT_ID` | The factory App's client ID |
| `GITHUB_APP_CLIENT_SECRET` | A client secret generated on the App (secret) |
| `GITHUB_APP_PRIVATE_KEY` | The App's private key, PEM (secret) |
| `WEBHOOK_SECRET` | The App's webhook secret (secret) |
| `SESSION_SECRET` | A long random string for signing session cookies (secret) |
| `PORT` | Default 8080 |

## GitHub App changes

On the factory App (**Settings → Developer settings → GitHub Apps → Edit**):

- **Callback URL:** `<PUBLIC_URL>/auth/callback`. Tick **Expire user authorization tokens**.
- **Client secrets:** generate one.
- **Webhook:** active, URL `<PUBLIC_URL>/webhook`, with a secret.
- **Permissions:** add **Actions: Read and write** (restarting a run dispatches the factory workflow as the signed-in person).
- **Subscribe to events:** Issues, Issue comment, Pull request, Pull request review, Workflow run.

After changing permissions, accept them on the installation (GitHub emails the owner).

## AWS (ECS on Fargate)

`infra/console.cfn.yml` creates the image repository, the Fargate service behind an HTTPS load balancer, logs, one Secrets Manager secret and a deploy role that GitHub Actions assumes through OIDC. You need a domain name you can add a DNS record to, and an ACM certificate for it in the same region.

1. Create the stack with `DesiredCount` 0.
2. Fill in the four values in the `factory-console` secret.
3. Set the factory repo's variables `AWS_DEPLOY_ROLE_ARN` (stack output) and `AWS_REGION`.
4. Run the **console-deploy** workflow. It builds and pushes the image, then starts one task.
5. Point the domain's CNAME at the `LoadBalancerDns` output.

Each deploy registers a new task definition revision outside CloudFormation. A later stack update resets the image to the `ImageTag` parameter, so run the deploy workflow again after one.

## Run locally

```bash
FACTORY_REPOS=owner/app PUBLIC_URL=http://localhost:8080 GITHUB_APP_CLIENT_ID=… GITHUB_APP_CLIENT_SECRET=… \
GITHUB_APP_PRIVATE_KEY="$(cat app.pem)" WEBHOOK_SECRET=… SESSION_SECRET=… npm run console
```

Without a public URL, GitHub cannot deliver webhooks; the tracker still refreshes every 60 seconds.
