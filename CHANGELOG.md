# Changelog

All notable changes to the Agentic Feedback Framework are documented
in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-07-27

### Added

- **Five new middlewares** (`src/express-feedback.js`) that catch the
  *agent-to-server* direction — what happens when an agent sends a
  malformed request, instead of the server telling the agent what went
  wrong:
  - `strictJson({ maxBytes })` — replacement for `express.json()`.
    Returns `PAYLOAD_TOO_LARGE` (with `suggestion.maxBytes`) for
    oversize bodies, instead of Express's raw 413.
  - `requireJsonContentType` — 415 `INVALID_FIELD` when the agent
    forgets `Content-Type: application/json`, with
    `suggestion: { 'Content-Type': 'application/json' }`.
  - `requireJsonObject({ minFields, requireBody, methods })` — catches
    `null`, array, primitive, or empty-object bodies. Returns
    `MISSING_FIELD` for missing body, `INVALID_FIELD` for non-object
    root. Skips body-less methods (GET/HEAD/DELETE).
  - `requireMethod(...allowed)` — 405 `INVALID_FIELD` with
    `suggestion.method` for wrong HTTP verbs. Use with `app.all(...)`
    so it fires for every method.
  - `notFoundHandler({ discoveryPath })` — 404 `NOT_FOUND` with
    `suggestion.discovery` pointing the agent at `/api/errors`.
  - `errorEnvelope()` — top-level error wrapper. Passes through
    thrown errors that already have a `feedback` envelope; otherwise
    returns `INTERNAL` with structured info.
- **New error codes** registered: `PAYLOAD_TOO_LARGE`,
  `INVALID_ADDRESS`, `IDENTIFIER_TAKEN`, `IDENTIFIER_TOO_LONG`,
  `INVALID_IDENTIFIER`, `MISSING_PARENT`, `MISSING_AUTH`,
  `FORBIDDEN`, `INSUFFICIENT_PERMISSIONS`, `WRONG_OWNER`,
  `WRONG_NETWORK`, `STALE_MESSAGE`, `BAD_SIGNATURE`,
  `USE_SIGNED_PROOF`, `BROADCAST_FAILED`, `UPSTREAM_UNAVAILABLE`,
  `RESOURCE_LOCKED`, `RESOURCE_EXPIRED`, `OPERATION_IN_PROGRESS`,
  `DUPLICATE_REQUEST`, `UNSUPPORTED_VERSION`, `BATCH_EMPTY`,
  `BATCH_TOO_LARGE`, `PARTIAL_BATCH_FAILURE`, `INVALID_AMOUNT`,
  `INVALID_STATE_TRANSITION`, `PUBLISH_BLOCKED`.
- **New actions** registered: `abort_or_retry`, `batch_smaller`,
  `pick_different_value` (now wired to `ALREADY_EXISTS` with
  computed suggestions).
- **New use case groups**: `auth`, `identity`, `bulk`, `content`,
  `external`, `versioning`.
- **`ALREADY_EXISTS` now ships a computed suggestion.** When the
  server has enough context (e.g. a slug conflict on a notes app),
  the response includes `suggestion.value` with the lowest unused
  numeric suffix (`welcome-2`, `welcome-3`, …) so agents can recover
  mechanically without an LLM call.
- **Example Python client (`example/agent_client.py`)** — full Python
  reference using only the standard library (`urllib`), with 18
  demos covering both server-error and agent-input cases.
- **README "Quickstart for AI agents"** — example-first, ~200-line
  section at the top of the README, designed to be the only thing
  an LLM agent needs to read. Reference Node + Python recovery loops
  inline.
- **Worked example** in the README demonstrating the
  `ALREADY_EXISTS → pick_different_value` round-trip end to end.

### Changed

- `package.json`:
  - Version bumped to `1.1.0`.
  - Added `repository` field pointing at the GitHub URL.
  - Fixed `exports["./validators"]` — was incorrectly pointing at
    `src/registry-selftest.js`; now correctly points at
    `src/validators.js`.
- `jsonParseErrorHandler` now also handles `entity.too.large`
  errors from `strictJson`, returning `PAYLOAD_TOO_LARGE` instead of
  a generic parser error.
- README test badge updated from `9/9` to `15/15`.

### Fixed

- `strictJson` no longer rejects `null` as a JSON root — it accepts
  it (with `strict: false`) and lets `requireJsonObject` catch it
  as a structured `INVALID_FIELD`.
- `requireJsonObject` correctly handles Express's empty-body case
  (`req.body === {}` for missing bodies), returning
  `MISSING_FIELD` instead of passing through silently.
- `requireJsonObject` no longer runs on body-less methods
  (GET/HEAD/DELETE), which produced spurious `MISSING_FIELD` errors.
- `requireMethod` now reliably fires for unmatched-method routes
  (was previously masked by Express's routing), thanks to the
  documented `app.all(...)` pattern.
- **Suggestion object now wires through middleware plumbing.** The
  `requireMethod`, `requireJsonContentType`, `notFoundHandler`, and
  `strictJson` middlewares used to pass their actionable hints via
  a per-call `suggestion: { ... }` override, but `buildFeedback()`
  silently overrode that with the registry template. Result: the
  middleware-emitted suggestions never reached the agent. The fix:
  middlewares now pass `suggestedMethod`, `suggestedContentType`,
  `discovery`, and `maxBytes` as top-level params, and the registry
  templates for `INVALID_FIELD`, `NOT_FOUND`, and `PAYLOAD_TOO_LARGE`
  were updated to reference those keys in their `suggestion_template`.
  Live-curl verification: T4→`Content-Type: application/json`,
  T5→`method: POST`, T6→`discovery: /api/errors`, T7→`method: GET`,
  T10→`maxBytes: 102400`. Agents can now auto-apply.
- **`ALREADY_EXISTS` ships a computed suggestion** — previously the
  `suggestion_template` was a literal `<pick-a-different-unused-value>`
  sentinel that never resolved. The validator `ensureSlugIsUnique`
  now walks the DB and returns the lowest unused numeric suffix
  (`welcome-2`, `welcome-3`, ...). Live verification: T1→`welcome-2`,
  T3→`welcome-3` after `welcome-2` was already taken.
- **`renderTemplateObject` no longer leaks literal `{name}`
  placeholders** into the suggestion object when a caller omits a
  key. The renderer now drops such keys from the rendered output so
  the agent never sees an unfilled placeholder it might try to
  "fix". This is what makes the framework safe for autonomous agents
  that mechanically merge `feedback.suggestion` into request bodies.
- **Python client `agent_client.py`** had an infinite recursion bug
  on empty bodies (Demo 1) — empty body → `fix_input_format` with
  empty suggestion → same empty body retried → loop forever. Fixed
  by adding a `MAX_DEPTH = 3` recursion cap and short-circuiting on
  `retryable: false`. Also: `introspect()` now reads the actual
  registry summary shape (`summary.total`, `by_action`, `by_use_case`)
  instead of the legacy `summary.total_codes` keys it was looking up.

## [1.0.0] - 2026-07-26

### Added

- Initial public release of the framework.
- Core protocol: structured `feedback` envelope attached to every
  failed response (`expected`, `current`, `suggestion`, `retryable`,
  `action`, `docs_url`).
- `FEEDBACK_REGISTRY` with 10 starter error codes (`MISSING_FIELD`,
  `INVALID_FIELD`, `RATE_LIMITED`, `INTERNAL`, `MISSING_AUTH`,
  `INVALID_KEY`, `FORBIDDEN`, `NOT_FOUND`, `ALREADY_EXISTS`,
  `STATE_CONFLICT`).
- `FEEDBACK_ACTIONS` controlled vocabulary (21 actions: `retry_with_*`,
  `wait_and_retry`, `recompute_quote`, `reauthenticate`,
  `pick_different_*`, `fund_account`, `fix_*`, `use_*`, `report_bug`,
  `contact_operator`, `no_action_possible`).
- `buildFeedback(code, params)` — render a feedback envelope from a
  code + dynamic params.
- `failWithFeedback(code, message, params)` — return-style validator
  helper.
- `makeErrorWithFeedback(code, message, params)` — throw-style
  validator helper.
- `renderTemplate(template, params)` — `{param}` placeholder renderer.
- `auditValidatorCodes(path)` — scan a validators file for
  `fail('CODE', ...)` strings and assert each is in the registry.
- `listCodes()` and `registrySummary()` — introspection helpers.
- Express adapter (`src/express-feedback.js`):
  - `sendError(res, status, code, error, params, opts)` — drop-in
    replacement for `res.status(s).json(...)`.
  - `sendOk(res, data, status)` — symmetric success helper.
  - `jsonParseErrorHandler` — middleware that turns bad-JSON
    requests into structured `INVALID_FIELD` responses.
  - `errorsEndpoint({ docsBase })` — `GET /api/errors` discovery
    endpoint.
- Registry self-test (`scripts/selftest.mjs`) — 9 assertions
  covering registry shape, template validity, docs URLs, and
  validator code coverage. Run with `npm test`.
- Example Express server (`example/server.js`) — complete, runnable
  CRUD app demonstrating the framework in use.
- Example Node agent client (`example/agent-client.js`) — `callApi`
  helper with handler map for every `action` value.
- Example Python agent client (`example/agent_client.py`) — same
  patterns in Python, for cross-language reference.
- Comprehensive README (`README.md`) — the canonical learning doc
  covering the why, the how, the action vocabulary, and FAQ.
- CONTRIBUTING.md — workflow for adding codes, actions, language
  bindings.
- LICENSE (MIT) — permissive open source license.
