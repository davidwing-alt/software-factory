# Software factory

Turns a feature request (a GitHub issue) into a BMAD plan, a human-approved spec, a code change and a pull request ready for review. Everything runs in GitHub Actions; no merge happens without a person.

```
issue form ─► intake ─► triage ─► analysis ─► spec ─► [Gate 1: approve spec] ─► build
   ─► quality pass: QA agent ─► checks + AC conformance + dependency review ─► code review ∥ security review
        ├─ pass ─────────────────────────────────────────────► PR agent ─► PR ready for review [Gate 2]
        └─ blocking findings ─► fix pass (at most 2) ─► quality pass again ─► still failing: factory:blocked
```

Every stage updates a status comment and a `stage:<name>` label on the issue. The **Factory Console** (`console/`) adds an intake form, a live tracker, a detail panel, retry from a stage and a spend view on top; see [console/README.md](console/README.md). Phases 1 to 4 are built; portability (Phase 5) comes next.

A code owner's **Request changes** on the ready PR sends the review back to a fix pass, then through the quality passes again.

## How it fits together

| Piece | Where |
| --- | --- |
| Pipeline (reusable workflow) | `.github/workflows/pipeline.yml` |
| One quality pass / one fix pass | `.github/workflows/quality.yml`, `.github/workflows/fix.yml` |
| Quality rules: right-sized checks, AC conformance, pass/fix/blocked | `factory/scripts/lib/quality.mjs` |
| One agent run (reusable workflow) | `.github/workflows/run-agent.yml` |
| Merge-time checks, post-merge and the hourly sweep (reusable workflow) | `.github/workflows/checks.yml` |
| Guardrail rules (secrets, done-means-done, budgets, spec lock, human approval, sweep) | `factory/scripts/lib/guards.mjs` |
| Agent prompts | `factory/agents/*.md` |
| Agent output schemas | `factory/schemas/*.schema.json` |
| Deterministic steps (intake, routing, gates, scope checks, PR body) | `factory/scripts/cli.mjs` |
| Hooks: write and read fences, shell allowlist, secrets scan, formatter, done-means-done, audit log | `factory/hooks/guard.mjs` |
| BMAD install and plan template | `factory/scripts/bmad-install.sh`, `factory/templates/` |
| Files a target repo adds | `templates/target/` |
| Factory Console (web app, Dockerfile, CloudFormation for ECS Express Mode) and its deploy workflow | `console/`, `.github/workflows/console-deploy.yml` |

### Guardrails

- Agents have **no write token**. Their changes leave the runner as a patch. A fresh job re-checks the patch (scope fence, protected paths, spec lock) and pushes it as the factory's GitHub App.
- The **guard hooks** run inside every agent:
  - Writes outside the agent's allowed paths, and any write containing what looks like a credential, are refused.
  - Credential files (`.env`, keys, `/proc/*/environ`) cannot be read.
  - Shell commands must be on the allowlist (no `git push`, `curl`, `gh`, redirects or subshells). Web tools are disabled.
  - If the repo sets `commands.format`, each written file is formatted, so style never depends on the model.
  - **Done means done:** the build agent cannot stop with plan tasks unticked, and the QA agent cannot stop without a tagged test per acceptance criterion, unless it reports itself blocked. After two refusals the pipeline's own checks decide.
- **Budgets:** each agent run has a spend ceiling (`--max-budget-usd`), never more than what is left of the feature's `feature_budget_usd`. A run that takes the feature over budget stops and blocks it; a person can add `factory:budget-ok` to let it continue. No run starts once the repo's `monthly_budget_usd` is spent.
- Every agent returns **schema-validated JSON**; anything else fails the run.
- **Gate 1** is a GitHub Environment (`factory-spec-approval`). The approved plan is hashed; if the plan changes after approval, the build is refused.
- **Quality gates** run before a person sees the PR:
  - Checks are right-sized from `qa_tiers` in `factory.yml`: a change to one view runs that view's smoke tests plus the feature's own tests; shared code runs the full suite.
  - Every acceptance criterion needs a test whose title carries `#<issue> AC-n:` (spec conformance).
  - GitHub's dependency review fails on vulnerable dependencies.
  - The code reviewer runs Claude Code's `code-review` skill and checks each acceptance criterion against the code. The security reviewer runs the `security-review` skill. Both are read-only and grade findings (P0–P3, high/medium/low) with a confidence score.
  - Blocking (sent to a fix pass): a failed check, a missing AC test, a P0/P1 finding at 80%+ confidence, an unimplemented AC, or a high security finding. Medium findings are listed in the PR body for you; low ones stay in the review comment. After two fix passes that still fail, the feature is labelled `factory:blocked`.
- **Restarts past Gate 1** (`qa`, `pr`, review) need a recorded Gate 1 approval of the plan as it is now.
- **Gate 2** is the target repo's branch ruleset. Besides a code owner's approval and the repo's own CI, it requires two factory checks from `factory-checks.yml`:
  - **spec lock and scope:** a `factory/*` branch still carries the plan approved at Gate 1, and its whole diff stays within that plan, its tests and the factory's records.
  - **human approval:** the latest commit is approved by a code owner who is a person, not a bot or the factory's App, and who did not write the PR.
- **Housekeeping:** after a factory PR merges, the issue moves to `stage:merged` and closes. An hourly sweep blocks features stuck in an automated stage, and reports duplicate stage labels and leftover branches.
- The red-team suite (`tests/redteam.test.js`) tries each way around these controls: scope creep, editing `.github/`, self-approval, editing the spec after approval, skipping Gate 1, leaking secrets, leaving the sandbox, overspending and stopping early.
- Models, turn limits and timeouts are pinned per agent. Model IDs live in repo variables, not in code.

## Onboard a target repo

1. Copy `templates/target/` into the repo: the two caller workflows (`factory.yml`, `factory-checks.yml`), the issue form and `.factory/factory.yml`. Edit `factory.yml` for the repo's commands, protected paths and approvers.
2. Install the factory GitHub App on the repo (see below).
3. Add to the repo's **Settings → Secrets and variables → Actions**:

   | Kind | Name | Value |
   | --- | --- | --- |
   | Secret | `ANTHROPIC_API_KEY` | Anthropic API key |
   | Secret | `FACTORY_APP_PRIVATE_KEY` | The App's private key (.pem contents) |
   | Variable | `FACTORY_APP_CLIENT_ID` | The App's client ID |
   | Variable | `FACTORY_MODEL_DEFAULT` | Model ID for triage, analyst, spec writer, PR agent |
   | Variable | `FACTORY_MODEL_BUILD` | Model ID for the build agent |

4. Create the environment **`factory-spec-approval`** (Settings → Environments) with the spec approvers as required reviewers. For a solo pilot, leave **Prevent self-review** off.
5. Labels are created by the pipeline on its first run.
6. In the default branch's ruleset, require the status checks **checks / spec lock and scope** and **checks / human approval** (they appear after `factory-checks.yml` has run once). Add a second ruleset on `factory/**` that only the factory's App may create or update.

A review on a PR does not start its own copy of those two checks: `factory-checks.yml` sends `pull_request_review` events to `approval-rerun.yml`, which re-runs the PR's existing checks run. GitHub judges a required check by its newest result, so a separate review-triggered run (with "spec lock and scope" skipped) would block the merge.

## The GitHub App

Create it at **Settings → Developer settings → GitHub Apps → New GitHub App**:

- Webhook: off.
- Repository permissions: Contents **read & write**, Issues **read & write**, Pull requests **read & write**, Metadata **read**.
- Install on: only the target repos.

Then generate a private key and note the client ID.

## Versions

Peak Energy Ops calls the factory by tag (`@v1.0`), not `@main`, so a change merged to the factory reaches it only when its callers move to a new tag.

**Cut a release** from an up-to-date `main` with a clean working tree:

```bash
npm run release -- v1.1 --push
```

GitHub does not allow a variable in `uses:`, so the script makes a release commit off `main` in which every factory-to-factory workflow link and every `factory_ref` default names the tag, tags that commit, and pushes only the tag. `main` keeps `@main` for development. Then add release notes on GitHub (Releases → Draft a new release → choose the tag).

**Upgrade the target repo** with a PR that changes `@v1.0` to the new tag in its `.github/workflows/factory.yml` and `factory-checks.yml`, plus anything the release notes say a caller needs. Let a feature that is mid-pipeline finish first: a run keeps the version it started on, but a restart from a stage uses the new one.

**Test a change before releasing it** by pointing one caller at `@main` on a branch, or at a commit SHA, and running a feature from that branch.

## Re-running from a stage

Run the target repo's **factory** workflow manually (Actions → factory → Run workflow) with the issue number and a `from_stage` of `triage`, `analysis`, `spec`, `build`, `qa` or `pr`. `qa` re-runs the quality passes on the branch as it is, for example after you push a fix by hand. Starting at `build` re-checks the plan and still pauses at Gate 1.

## Development

```bash
npm ci
npm test
```

Workflows are checked with actionlint in CI (`.github/workflows/self-test.yml`).
