# Contributing

Thanks for your interest in the Agentic Feedback Framework. This
document walks through the workflows for the most common kinds of
contribution: adding new error codes, adding new actions, porting the
framework to a new language, or fixing a bug.

## Code of conduct

Be excellent to each other. This is a community framework; the
maintainers reserve the right to close issues / reject PRs that are
unproductive.

## How to file an issue

Before opening an issue, check:

1. Is this already covered in the [README](README.md)? The FAQ section
   answers the most common questions.
2. Is the bug reproducible with the example server? If yes, include
   the exact `curl` command.
3. Is the bug in the framework, or in your application? The framework
   is ~500 lines of code; if the issue is in a downstream consumer,
   it's probably a documentation gap, not a framework bug.

For bug reports, include:
- Framework version (`npm list agentic-feedback-framework` or check
  the `version` field in `package.json`)
- Node version (`node --version`)
- The full error response body
- The expected vs actual behavior

For feature requests, describe:
- The use case (what kind of API are you building?)
- Why the existing framework can't express it
- A sketch of what the new behavior would look like (a new action? a
  new envelope field? a new registry entry shape?)

## How to add a new error code

This is the most common kind of contribution. See the "Adding new
error codes" section in the README for the full workflow. Short
version:

1. Decide the `action` (from `FEEDBACK_ACTIONS`; propose a new one
   in an issue if none fit).
2. Decide `retryable: true` or `false`.
3. Write `expected_template` (use `{param}` placeholders).
4. Write `suggestion_template` (or `null` if no auto-fix).
5. Set `docs_url`.
6. Add the entry to `FEEDBACK_REGISTRY` in `src/agentic-feedback.js`.
7. Use the new code in `src/validators.js` (so the selftest catches
   if the registry entry is removed).
8. Run `npm test`. All 9 tests must pass.
9. Document the code in your PR description (what does it mean,
   when does it fire, what's the expected recovery).

## How to add a new action

**Adding a new action is a breaking change** for all agents that
consume the framework. The agent's `actionHandlers` map must grow
to include the new value, or it will throw `unknown feedback action`
on every error of that type.

Process:

1. Open a GitHub issue explaining the new class of recovery.
   Include:
   - The new action name (e.g. `retry_with_chaos_test`)
   - The use case (what kind of error requires this?)
   - Why none of the existing actions fit
   - The expected agent-side behavior
2. Wait for maintainer feedback. Adding actions is a deliberate
   process; we want to make sure the vocabulary stays small.
3. Once approved, add the action to `FEEDBACK_ACTIONS` in
   `src/agentic-feedback.js`.
4. Add a handler stub to `example/agent-client.js` and
   `example/agent_client.py`.
5. Add at least one registry entry that uses the new action.
6. Run `npm test`. All 9 tests must pass.
7. Bump the major version in `package.json` (because the action
   vocabulary is a public contract).

## How to port the framework to a new language

The protocol is the wire format; the framework is the reference
implementation. To port:

1. Implement the registry (a map of code → {action, retryable,
   expected_template, suggestion_template, docs_url}).
2. Implement the template renderer ({param} → value lookup,
   recursive object rendering).
3. Implement `buildFeedback(code, params)`.
4. Write an example client (a `callApi` function with a map of
   `action` → handler).
5. Add a test suite that mirrors `scripts/selftest.mjs`.

The reference implementation is ~500 lines of code. Most of that
is the registry; the protocol logic is ~50 lines.

Submit a PR with:
- The new language's `src/` and `example/` directories
- A test suite (the 9 selftest checks translated to the new language)
- An update to the README "Language support" section

## How to fix a bug

1. Open an issue (or comment on an existing one) describing the bug.
2. Fork the repo and write a failing test in `scripts/selftest.mjs`
   (or, if the bug is in the example, in `example/server.js`).
3. Fix the bug.
4. Confirm `npm test` now passes.
5. Submit a PR with the test + the fix.

## How to update documentation

Docs PRs are welcome and fast-tracked. If the README is unclear,
the example is wrong, or the FAQ is missing a question you had,
open a PR.

## Versioning

The framework follows [semver](https://semver.org/):

- **MAJOR** when an action is added/removed, the envelope shape
  changes, or the semantics of `retryable` change
- **MINOR** when a registry entry is added, a new helper is added,
  or a new language binding is added
- **PATCH** for bug fixes, documentation, and tests

## Release process

Maintainers cut a release by:
1. Updating `CHANGELOG.md` with the changes
2. Bumping `package.json` version
3. Tagging the commit (`v1.2.3`)
4. Publishing to npm (if applicable)

The release commit is then pushed to `main` and the GitHub release
is created automatically.

## License

By contributing, you agree that your contributions will be licensed
under the MIT License. See [LICENSE](LICENSE).
