---
title: 'Filter the Customers list to PSR customers'
type: feature
ticket: '1'
created: '2026-12-14'
status: ready-for-dev
baseline_revision: '0d8c142436a35a275f128ac3eb0cbe83434e290a'
route: full
route_source: pinned
risk: low
review: ''
review_source: ''
lenses_ran: []
review_loop_iteration: 0
followup_review_recommended: false
context: ['CLAUDE.md']
warnings: []
deferred: []
---

<intent-contract>

## Intent

**Problem:** Operators cannot quickly find customers on the Priority Services Register in the Customers list.

**Approach:** Add a "PSR" filter chip to the existing Customers filter row that shows only accounts with at least one PSR need.

## Boundaries & Constraints

**Always:** Reuse the existing FILTERS mechanism and chip styling. Keep the default filter "All".

**Never:** Change the simulation or how PSR needs are assigned.

## I/O & Edge-Case Matrix

| ID | Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----|----------|--------------|---------------------------|----------------|
| IO-1 | PSR filter chosen | Accounts with and without PSR needs | Only accounts with PSR needs are listed | No error expected |
| IO-2 | No PSR accounts match the search | Search text matches no PSR account | The empty-list message shows | No error expected |

</intent-contract>

## Code Map

- `src/views/customers.js` -- Customers view: FILTERS list and match() filter logic
- `tests/smoke/customers-psr.spec.js` -- new smoke test for the PSR filter

## Tasks & Acceptance

**Execution:**
- [ ] `src/views/customers.js` -- add ["psr", "PSR"] to FILTERS and a psr branch in match() -- reuses the existing filter row
- [ ] `tests/smoke/customers-psr.spec.js` -- smoke test choosing the PSR chip -- proves AC-1 and AC-2

**Acceptance Criteria:**
- AC-1: WHEN the operator selects the PSR filter, the system shall list only customers with at least one PSR need.
- AC-2: WHEN the PSR filter is selected and then All is selected, the system shall list every customer again.

## Implementation Notes

## Plan Change Log

## Review Triage Log

## Verification

**Commands:**
- `npm run lint` -- expected: lint ok
- `npm test` -- expected: all unit tests pass
- `npx playwright test --grep "@smoke view customers |PSR"` -- expected: passes after both builds
