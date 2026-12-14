#!/usr/bin/env bash
# Installs BMAD into the runner's copy of the target repo, headless and pinned. Nothing it writes is committed:
# the patch excludes .claude/, _bmad/, _bmad-output/ and skills-lock.json.
set -euo pipefail
version="${BMAD_VERSION:-7.2.1}"
npx -y "bmad-method@${version}" install -m "method#v${version}" -t claude-code -y --no-telemetry > "${RUNNER_TEMP}/bmad-install.log" 2>&1 \
  || { cat "${RUNNER_TEMP}/bmad-install.log"; exit 1; }
answers="${RUNNER_TEMP}/bmad-answers.toml"
printf '[modules.core-tools]\n"design_system" = ""\n\n[modules.method]\n"repo_topology" = "monorepo"\n' > "$answers"
uv run -q --no-cache .claude/skills/bmad/scripts/setup.py --project-root "$PWD" --skill "$PWD/.claude/skills/bmad" --module-answers "$answers" > "${RUNNER_TEMP}/bmad-setup.json"
test -f _bmad/scripts/render_skill.py
uv run -q --no-cache _bmad/scripts/render_skill.py --project-root "$PWD" --skill "$PWD/.claude/skills/bmad-build-auto" --require-version 2 > /dev/null
echo "BMAD ${version} installed and bmad-build-auto renders"
