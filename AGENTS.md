# Space Tabs: working rules

For anyone changing this repository, human or agent. These rules exist because
most regressions here were written and fixed on the same day, in the same file:
`sidepanel.js` orchestrates everything, no unit test executes it, and the suites
that can catch a wiring mistake were not being run.

## Verification gates

| Gate | Command | Cost | When |
|---|---|---|---|
| Syntax and undefined references | `npm run check` | ~3 s | before every commit |
| Unit tests | `npm test` | ~5 s | before every commit |
| Fast real-browser scenarios | `npm run e2e:flat-tags:extension` | ~12 s | before every push that touches `sidepanel.js`, `background.js`, or `src/shared/` |
| Full smoke | `npm run e2e:smoke` | minutes | before anything lands on `main` |
| Restart and update lab | `npm run e2e:restart` | ~15 s | before anything lands on `main` |

- `npm test` only executes `src/shared/` and `background.js`. Green unit tests say
  nothing about `sidepanel.js` wiring, and the checks in `tests/manifest.test.js`
  are text matches on its source.
- `E2E_FLAT_TAGS_ONLY` runs a subset and returns early. It never stands in for
  the full smoke.
- The full smoke is one linear script: the first failed wait aborts everything
  after it. Read the name of the record that failed before assuming later
  scenarios ran.
- Run one e2e suite at a time per machine. They drive a real Chrome and drift
  under load.
- New panel behaviour gets a scenario module in `scripts/e2e-*.mjs`, called from
  `runFlatTagScenarios` (see `scripts/e2e-tidy-rules.mjs`), not more lines in the
  linear smoke.

## Commits

- One concern per commit. A second unrelated change is a second commit.
- Keep product code and edits to test expectations in separate commits. If a test
  was wrong, fix it in its own commit and say why it was wrong.
- A fix commit's body states four things: the symptom, the root cause, the commit
  that introduced it, and the test that fails without the fix.
- Fix bugs test-first: add the scenario that reproduces the failure, watch it
  fail, then fix.

## Branches and merges

- Keep branches under a day. Rebase onto the latest `main`, run the gates, then
  fast-forward.
- A merge commit needs `e2e:smoke` and `e2e:restart` run on the merge result
  itself. Both parents passing says nothing about the merge: `9701ac8` broke Add
  Space and the restart lab while both of its parents were green.
- Do not merge hand-written `sidepanel.js` changes from a branch based on an
  older file without re-running the gates.
- When both sides changed the same e2e scenario, the merged script can carry
  one side's steps and the other side's expectations (`9701ac8` did). Resolve
  each against the merged product; the unit tests say which behaviour is
  intended.

## Deploying

- Deploy to `~/Downloads/space-tabs` only from `main`, one person at a time, and
  only after the fast gates pass. Never deploy a build that fails a suite for a
  reason other than the known failures below.
- `rsync` must exclude `config.local.js`.

## Known failures

Delete an entry as soon as it is fixed.

None.
