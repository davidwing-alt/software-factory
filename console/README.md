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
| `PUBLIC_URL` | Optional. The console's address; when unset it comes from each request, which suits the AWS-provided address |
| `GITHUB_APP_CLIENT_ID` | The factory App's client ID |
| `GITHUB_APP_CLIENT_SECRET` | A client secret generated on the App (secret) |
| `GITHUB_APP_PRIVATE_KEY` | The App's private key, PEM (secret) |
| `WEBHOOK_SECRET` | The App's webhook secret (secret) |
| `SESSION_SECRET` | A long random string for signing session cookies (secret) |
| `PORT` | Default 8080 |

## AWS (ECS Express Mode)

`infra/console.cfn.yml` runs the console on **Amazon ECS Express Mode**: one Fargate task behind an HTTPS load balancer that ECS creates and manages, at an AWS-provided address like `https://factory-console-xxxx.ecs.eu-west-1.on.aws`. No domain or certificate is needed. The stack also creates the image repository, logs, one Secrets Manager secret, and a deploy role that GitHub Actions assumes through OIDC.

The address is fixed for the life of the service. If the service is ever deleted and recreated, update the two URLs on the GitHub App.

Setup, in order:

1. **Create the stack** (CloudFormation → Create stack → upload `infra/console.cfn.yml`) with **ImageTag empty**. This creates everything except the service. Set `CreateGitHubOidcProvider` to `false` if the account already has `token.actions.githubusercontent.com` under IAM → Identity providers.
2. **Fill in the secret** `factory-console` in Secrets Manager: `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (the whole .pem), `WEBHOOK_SECRET` and `SESSION_SECRET` (any long random strings you choose).
3. **On the factory repo**, add the Actions variables `AWS_DEPLOY_ROLE_ARN` (stack output `DeployRoleArn`) and `AWS_REGION`.
4. **Run the console-deploy workflow.** It tests, builds and pushes the image, then reports the tag, because the service does not exist yet.
5. **Update the stack** with `ImageTag` set to that tag. This creates the service; the `ConsoleUrl` output is its address.
6. **Change the GitHub App** (below) using that address.

From then on, every push to `main` that touches the console deploys it. A deploy changes the running image outside CloudFormation, so if you update the stack later, set `ImageTag` to the latest tag.

## GitHub App changes

On the factory App (**Settings → Developer settings → GitHub Apps → Edit**), with `<URL>` the console's address:

- **Callback URL:** `<URL>/auth/callback`. Tick **Expire user authorization tokens**.
- **Client secrets:** generate one, and put it in the secret as `GITHUB_APP_CLIENT_SECRET`.
- **Webhook:** active, URL `<URL>/webhook`, secret the same as `WEBHOOK_SECRET`.
- **Permissions:** add **Actions: Read and write** (restarting a run dispatches the factory workflow as the signed-in person).
- **Subscribe to events:** Issues, Issue comment, Pull request, Pull request review, Workflow run.

After changing permissions, accept them on the installation (GitHub emails the owner).

## Run locally

```bash
FACTORY_REPOS=owner/app GITHUB_APP_CLIENT_ID=… GITHUB_APP_CLIENT_SECRET=… \
GITHUB_APP_PRIVATE_KEY="$(cat app.pem)" WEBHOOK_SECRET=… SESSION_SECRET=… npm run console
```

Locally, GitHub cannot deliver webhooks; the tracker still refreshes every 60 seconds.
