// The factory's stages, in order. Each is one stage:* label on the issue; only the workflow moves them.
export const STAGES = [
  { id: "submitted", label: "stage:submitted", name: "Submitted", who: "Factory" },
  { id: "triage", label: "stage:triage", name: "Triage", who: "Triage agent" },
  { id: "needs-info", label: "stage:needs-info", name: "Needs info", who: "Submitter" },
  { id: "analysis", label: "stage:analysis", name: "Codebase analysis", who: "Codebase Analyst" },
  { id: "spec", label: "stage:spec", name: "Spec", who: "Spec Writer" },
  { id: "spec-review", label: "stage:spec-review", name: "Spec review (Gate 1)", who: "Spec approver" },
  { id: "build", label: "stage:build", name: "Build", who: "Build agent" },
  { id: "qa", label: "stage:qa", name: "QA", who: "QA agent" },
  { id: "review", label: "stage:review", name: "Code and security review", who: "Reviewers" },
  { id: "fixing", label: "stage:fixing", name: "Fixing", who: "Build agent" },
  { id: "pr-ready", label: "stage:pr-ready", name: "PR ready (Gate 2)", who: "PR reviewer" },
  { id: "merged", label: "stage:merged", name: "Merged", who: "—" },
  { id: "rejected", label: "stage:rejected", name: "Rejected", who: "—" },
];

export const FLAG_LABELS = [
  { label: "factory", color: "5a76ff", description: "Handled by the software factory" },
  { label: "factory:submitted", color: "aae2e5", description: "Submitted to the software factory" },
  { label: "factory:blocked", color: "d73a4a", description: "Factory stopped; the reason is in the status comment" },
  { label: "factory:budget-ok", color: "fbca04", description: "A person allowed this feature to go over its budget" },
];

export const stageLabel = id => {
  const s = STAGES.find(x => x.id === id);
  if (!s) throw new Error(`Unknown stage: ${id}`);
  return s.label;
};

// Stages a run can start from (workflow_dispatch from_stage). Gate 1 always runs before build; qa and pr need a
// recorded Gate 1 approval. "review" is not offered by hand: a code owner's "Request changes" on the PR starts it.
// Indexes are used by pipeline.yml (start == N), so new entry points go at the end.
export const ENTRY_POINTS = ["triage", "analysis", "spec", "build", "pr", "qa", "review"];
