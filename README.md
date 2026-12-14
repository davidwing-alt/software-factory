# Software factory

Turns a feature request (a GitHub issue) into a BMAD plan, a human-approved spec, a code change and a pull request ready for review. Everything runs in GitHub Actions; no merge happens without a person.

```
issue form ─► intake ─► triage ─► analysis ─► spec ─► [Gate 1: approve spec] ─► build
   ─► quality pass: QA agent ─► checks + AC conformance + dependency review ─► code review ∥ security review
        ├─ pass ─────────────────────────────────────────────► PR agent ─► PR ready for review [Gate 2]
        └─ blocking findings ─► fix pass (at most 2) ─► quality pass again ─► still failing: factory:blocked
```

Every stage updates a status comment and a `stage:<name>` label on the issue. Phases 1 and 2 are built; the console and the remaining guardrails (Phase 3) come next.

## How it fits together

| Piece | Where |
| --- | --- |
| Pipeline (reusable workflow) | `.github/workflows/pipeline.yml` |
| One quality pass / one fix pass | `.github/workflows/quality.yml`, `.github/workflows/fix.yml` |
| Quality rules: right-sized checks, AC conformance, pass/fix/blocked | `factory/scripts/lib/quality.mjs` |
| One agent run (reusable workflow) | `.github/workflows/run-agent.yml` |
| Agent prompts | `factory/agents/*.md` |
| Agent output schemas | `factory/schemas/*.schema.json` |
| Deterministic steps (intake, routing, gates, scope checks, PR body) | `factory/scripts/cli.mjs` |
| Hook that fences writes and shell commands, and logs every tool call | `factory/hooks/guard.mjs` |
| BMAD install and plan template | `factory/scripts/bmad-install.sh`, `factory/templates/` |
| Files a target repo adds | `templates/target/` |

### Guardrails

- Agents have **no write token**. Their changes leave the runner as a patch. A fresh job re-checks the patch (scope fence, protected paths, spec lock) and pushes it as the factory's GitHub App.
- The **guard hook** blocks writes outside each agent's allowed paths and any shell command not on the allowlist (no `git push`, `curl`, `gh`, redirects or subshells). Web tools are disabled.
- Every agent returns **schema-validated JSON**; anything else fails the run.
- **Gate 1** is a GitHub Environment (`factory-spec-approval`). The approved plan is hashed; if the plan changes after approval, the build is refused.
- **Quality gates** run before a person sees the PR:
  - Checks are right-sized from `qa_tiers` in `factory.yml`: a change to one view runs that view's smoke tests plus the feature's own tests; shared code runs the full suite.
  - Every acceptance criterion needs a test whose title carries `#<issue> AC-n:` (spec conformance).
  - GitHub's dependency review fails on vulnerable dependencies.
  - The code reviewer runs Claude Code's `code-review` skill and checks each acceptance criterion against the code. The security reviewer runs the `security-review` skill. Both are read-only and grade findings (P0–P3, high/medium/low) with a confidence score.
  - Blocking (sent to a fix pass): a failed check, a missing AC test, a P0/P1 finding at 80%+ confidence, an unimplemented AC, or a high security finding. Medium findings are listed in the PR body for you; low ones stay in the review comment. After two fix passes that still fail, the feature is labelled `factory:blocked`.
- **Gate 2** is the target repo's branch ruleset: the PR needs a code owner's approval and a green `check`.
- Models, turn limits and timeouts are pinned per agent. Model IDs live in repo variables, not in code.

## Onboard a target repo

1. Copy `templates/target/` into the repo: the caller workflow, the issue form and `.factory/factory.yml`. Edit `factory.yml` for the repo's commands, protected paths and approvers.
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

## The GitHub App

Create it at **Settings → Developer settings → GitHub Apps → New GitHub App**:

- Webhook: off.
- Repository permissions: Contents **read & write**, Issues **read & write**, Pull requests **read & write**, Metadata **read**.
- Install on: only the target repos.

Then generate a private key and note the client ID.

## Re-running from a stage

Run the target repo's **factory** workflow manually (Actions → factory → Run workflow) with the issue number and a `from_stage` of `triage`, `analysis`, `spec`, `build`, `qa` or `pr`. `qa` re-runs the quality passes on the branch as it is, for example after you push a fix by hand. Starting at `build` re-checks the plan and still pauses at Gate 1.

## Development

```bash
npm ci
npm test
```

Workflows are checked with actionlint in CI (`.github/workflows/self-test.yml`).
