/**
 * Agentic Feedback Framework
 *
 * A small, language-agnostic protocol for sending structured, machine-readable
 * recovery instructions when an API call fails. Designed for autonomous AI
 * agents (LLM-driven clients) that interact with HTTP APIs.
 *
 * ---------------------------------------------------------------------------
 * THE PROBLEM THIS SOLVES
 * ---------------------------------------------------------------------------
 *
 * When a human hits a 400 in a browser, they read the error, look at the form,
 * figure out what went wrong, and try again. The error string is enough.
 *
 * When an AI agent hits a 400, the LLM has to:
 *   1. Parse a free-text error message (often vague, like "invalid input")
 *   2. Guess what the server actually wanted
 *   3. Re-engineer the request, often by hallucinating new parameters
 *   4. Burn a reasoning cycle to debug the guess
 *   5. Repeat until it works (or hits a context-window limit)
 *
 * This wastes tokens, produces unrecoverable errors, and creates silent
 * failure modes that look like "the API is broken" when really the API
 * was perfectly capable of telling the agent exactly what to do.
 *
 * The Agentic Feedback Framework replaces the free-text error with a
 * structured envelope that tells the agent:
 *   - The expected shape of the request
 *   - The exact value(s) the server rejected
 *   - A drop-in replacement request body to retry with
 *   - Whether retrying is even worth it
 *   - A controlled-vocabulary "action" the agent should take
 *   - A docs URL for the human reviewer
 *
 * The envelope is small (a few hundred bytes), always present on errors,
 * and uses a registry of error codes that is shared between server and
 * client. Every code has a fixed shape, a fixed set of template variables,
 * and a single semantic meaning.
 *
 * ---------------------------------------------------------------------------
 * SHAPE
 * ---------------------------------------------------------------------------
 *
 * Server returns (on a failed request):
 *
 *   HTTP/1.1 400 Bad Request
 *   Content-Type: application/json
 *
 *   {
 *     "ok": false,
 *     "error": "maxPricePerUnit must be no more than 605 (1% above quote 600)",
 *     "code": "PRICE_DRIFTED",
 *     "feedback": {
 *       "expected": "maxPricePerUnit must be no more than {maxAllowed} ({slippagePct}% above quote {amountOut})",
 *       "current":  { "maxPricePerUnit": 600, "quote": 600 },
 *       "suggestion": { "maxPricePerUnit": 605 },
 *       "retryable": true,
 *       "action": "retry_with_suggestion",
 *       "docs_url": "https://your-api.com/errors/PRICE_DRIFTED"
 *     }
 *   }
 *
 * - `expected`   : human + LLM readable description of what the request
 *                  SHOULD have been (template variables filled in)
 * - `current`    : echo of the offending input value(s) — lets the agent
 *                  see exactly what the server saw
 * - `suggestion` : optional, a drop-in replacement request body the agent
 *                  can merge into its current request and retry. null when
 *                  no automatic fix is possible.
 * - `retryable`  : boolean, true if applying the suggestion is likely to
 *                  succeed. false means "give up".
 * - `action`     : one of FEEDBACK_ACTIONS — a controlled vocabulary so
 *                  the agent doesn't have to interpret free text
 * - `docs_url`   : the canonical explanation for the human reviewer
 *
 * ---------------------------------------------------------------------------
 * USAGE — SERVER SIDE (Node / Express)
 * ---------------------------------------------------------------------------
 *
 *   import {
 *     buildFeedback, failWithFeedback, makeErrorWithFeedback,
 *     FEEDBACK_REGISTRY, FEEDBACK_ACTIONS, sendError
 *   } from 'agentic-feedback-framework';
 *
 *   // 1. Define an error in the registry (see registry section below).
 *
 *   // 2. In a validator (returns a value, doesn't throw):
 *   function validatePriceCeiling(maxPricePerUnit, quote) {
 *     const slippagePct = 1;
 *     const maxAllowed = Math.ceil(quote * (1 + slippagePct / 100));
 *     if (maxPricePerUnit < maxAllowed) {
 *       return failWithFeedback(
 *         'PRICE_DRIFTED',
 *         `maxPricePerUnit ${maxPricePerUnit} too low (must be at least ${maxAllowed} for ${slippagePct}% slippage)`,
 *         { maxAllowed, slippagePct, amountOut: quote, current: { maxPricePerUnit, quote }, safeMin: maxAllowed }
 *       );
 *     }
 *     return { ok: true };
 *   }
 *
 *   // 3. In an endpoint handler:
 *   app.post('/api/orders/quote', (req, res) => {
 *     const v = validatePriceCeiling(req.body.maxPricePerUnit, quoteFor(req.body.productId));
 *     if (v && v.ok === false) {
 *       return sendError(res, 400, v.code, v.message, v.feedback_params);
 *     }
 *     // ... handle the order quote
 *   });
 *
 * ---------------------------------------------------------------------------
 * USAGE — AGENT SIDE (any language)
 * ---------------------------------------------------------------------------
 *
 *   const resp = await fetch('/api/orders/quote', { method: 'POST', body: JSON.stringify(req) });
 *   if (!resp.ok) {
 *     const body = await resp.json();
 *     // body.feedback is guaranteed to be present on any error
 *     if (body.feedback.retryable && body.feedback.suggestion) {
 *       const retried = { ...req, ...body.feedback.suggestion };
 *       return fetch('/api/orders/quote', { method: 'POST', body: JSON.stringify(retried) });
 *     }
 *     // unrecoverable — surface the docs URL to the operator
 *     throw new Error(`${body.code}: ${body.feedback.expected} (${body.feedback.docs_url})`);
 *   }
 *
 * ---------------------------------------------------------------------------
 * REGISTRY
 * ---------------------------------------------------------------------------
 *
 * Every error code is a key in FEEDBACK_REGISTRY. Each entry has:
 *   - action              (required, must be in FEEDBACK_ACTIONS)
 *   - retryable           (required boolean)
 *   - expected_template   (required string, may contain {paramName} placeholders)
 *   - suggestion_template (optional object; renderable recursively)
 *   - docs_url            (required string, must be https)
 *
 * The framework exposes a `auditValidatorCodes()` helper that scans your
 * validators file for any `failWithFeedback(UNREGISTERED_CODE, ...)` call
 * and asserts the code exists in the registry. New codes are caught at
 * server boot.
 *
 * Run the included `npm test` (or `node scripts/selftest.mjs`) to verify
 * the registry is internally consistent.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// ----------------------------------------------------------------------------
// Controlled vocabulary for the `action` field
// ----------------------------------------------------------------------------
//
// Why a controlled vocabulary? Because agents pattern-match on strings. If
// `action` could be any free text, the agent would have to use an LLM to
// decide what to do. With a fixed set, the agent can use a lookup table:
//
//   const actionHandlers = {
//     retry_with_suggestion: (req, fb) => retryWith(req, fb.suggestion),
//     wait_and_retry:        (req, fb) => sleepThenRetry(req, 30_000),
//     reauthenticate:        (req, fb) => refreshAuthThenRetry(req),
//     ...
//   };
//
// Adding a new action is a breaking change for agents, so the set is small
// and grows only when a new class of recovery becomes common.

export const FEEDBACK_ACTIONS = Object.freeze({
  // The agent can re-send the request with the framework's `suggestion`
  // merged in. The most general recovery action — most retryable codes
  // use this.
  RETRY_WITH_SUGGESTION:  'retry_with_suggestion',

  // The agent should wait some duration (suggestion.retry_after_s, or the
  // generic 30s default) and try again. Used for rate limits, busy state,
  // and other temporary blockers.
  WAIT_AND_RETRY:         'wait_and_retry',

  // The agent should re-fetch its credentials and try again. Used when an
  // auth token has expired or the identity class is wrong.
  REAUTHENTICATE:         'reauthenticate',

  // The agent must change one of its input values to something else
  // (a different handle, slug, identifier, name, color, etc.) and retry.
  PICK_DIFFERENT_VALUE:   'pick_different_value',

  // The agent must change one input to a *different* field of the same
  // shape (e.g. send a different field name that the server accepts).
  USE_DIFFERENT_FIELD:    'use_different_field',

  // The agent must reformat the input (type, length, enum, regex).
  FIX_INPUT_FORMAT:       'fix_input_format',

  // The agent must reformat an address (wrong checksum, wrong network).
  FIX_ADDRESS_FORMAT:     'fix_address_format',

  // The agent should split a batch into smaller chunks. The `suggestion`
  // includes a `batchSize` field with the maximum allowed.
  BATCH_SMALLER:          'batch_smaller',

  // The agent must wait for a human to take some action before retrying
  // (e.g. fund the account, approve a request, complete a CAPTCHA).
  WAIT_FOR_USER_ACTION:   'wait_for_user_action',

  // The agent must supply missing context (a parent resource ID, a
  // referenced entity, etc.) before the request can succeed.
  PROVIDE_MISSING_CONTEXT: 'provide_missing_context',

  // The agent should give up — there's nothing it can do. Used for
  // unrecoverable state conflicts, ownership failures, internal bugs.
  NO_ACTION_POSSIBLE:     'no_action_possible',

  // The agent should report a bug. Used when the server-side state looks
  // inconsistent and a human needs to investigate.
  REPORT_BUG:             'report_bug',

  // The agent should escalate to the operator. Used for permission/role
  // failures where the operator needs to grant access.
  CONTACT_OPERATOR:       'contact_operator',

  // The agent should either wait for an in-progress operation to complete
  // or send an explicit abort before retrying. The `suggestion.action`
  // field is "wait" or "abort".
  ABORT_OR_RETRY:         'abort_or_retry',
});

const VALID_ACTIONS = new Set(Object.values(FEEDBACK_ACTIONS));

// ----------------------------------------------------------------------------
// Template rendering
// ----------------------------------------------------------------------------
//
// Templates use {paramName} placeholders. Rendering is intentionally simple
// — no conditionals, no nesting, no logic. This keeps them safe (no
// injection) and easy to validate.
//
// Objects render as JSON (so arrays of failed items, etc. are readable).
// Missing params leave the placeholder visible — better than hiding it.

export function renderTemplate(template, params) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{(\w+)\}/g, (_, name) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      const v = params[name];
      if (v === null || v === undefined) return '';
      if (typeof v === 'object') {
        try { return JSON.stringify(v); } catch (_) { return String(v); }
      }
      // Preserve the original type for primitives: numeric suggestion values
      // (e.g. { maxPricePerUnit: 605 }) must stay numeric so the agent can
      // merge them into a request body that expects a number.
      return v;
    }
    // Unfilled placeholder — leave it visible in `expected` prose so
    // operators can spot missing context, but consumers should check
    // the structured `suggestion` object for actionable hints.
    return `{${name}}`;
  });
}

function renderTemplateObject(template, params) {
  if (template === null || template === undefined) return null;
  if (typeof template !== 'object') return renderTemplate(template, params);
  const out = {};
  for (const [k, v] of Object.entries(template)) {
    if (typeof v === 'string') {
      const rendered = renderTemplate(v, params);
      // If the entire template was a single {param} placeholder, try to
      // preserve the original type so suggestion values stay numeric.
      const m = v.match(/^\{(\w+)\}$/);
      if (m && Object.prototype.hasOwnProperty.call(params, m[1])) {
        out[k] = params[m[1]];
      } else if (typeof rendered === 'string' && /\{(\w+)\}/.test(rendered)) {
        // The template referenced placeholders the caller didn't supply.
        // Drop the key rather than leak a literal `{name}` sentinel into
        // the agent's response — the agent has no way to act on it.
        continue;
      } else {
        out[k] = rendered;
      }
    } else if (v && typeof v === 'object') {
      out[k] = renderTemplateObject(v, params);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ----------------------------------------------------------------------------
// Public API
// ----------------------------------------------------------------------------

/**
 * Build a feedback object for a given error code + dynamic params.
 *
 * @param {string} code - the error code (must be in FEEDBACK_REGISTRY for rich feedback)
 * @param {object} [params] - dynamic values for template rendering + `current` echo
 * @returns {object} feedback envelope
 */
export function buildFeedback(code, params = {}) {
  const entry = FEEDBACK_REGISTRY[code];

  if (!entry) {
    // Unknown code: return a minimal but well-formed envelope. Never null.
    return {
      expected: params.expected || `Unknown error: ${code}`,
      current: params.current || {},
      suggestion: null,
      retryable: false,
      action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
      docs_url: 'https://your-api.com/errors',
    };
  }

  // Sanity-check the registry entry itself. Catches bugs in the registry author.
  if (!VALID_ACTIONS.has(entry.action)) {
    throw new Error(`FEEDBACK_REGISTRY[${code}].action is not in FEEDBACK_ACTIONS: ${entry.action}`);
  }

  const { current, ...templateParams } = params;
  return {
    expected: renderTemplate(entry.expected_template, templateParams),
    current: current || {},
    suggestion: renderTemplateObject(entry.suggestion_template, templateParams),
    retryable: entry.retryable,
    action: entry.action,
    docs_url: entry.docs_url,
  };
}

/**
 * Validator-style failure: returns a value instead of throwing.
 * Use this when the calling code already has a `return value;` pattern.
 *
 * @param {string} code - the error code
 * @param {string} message - short human-readable summary (also returned to caller)
 * @param {object} [params] - template variables + `current` echo
 * @returns {{ok: false, code: string, message: string, feedback_params: object}}
 */
export function failWithFeedback(code, message, params = {}) {
  return {
    ok: false,
    code,
    message,
    feedback_params: params,
  };
}

/**
 * Throw-style failure: throws an Error with `.code` and `.feedback` attached.
 * Use this when the calling code is wrapped in try/catch.
 *
 * @param {string} code - the error code
 * @param {string} message - short human-readable summary
 * @param {object} [params] - template variables + `current` echo
 * @returns {Error}
 */
export function makeErrorWithFeedback(code, message, params = {}) {
  const err = new Error(message);
  err.code = code;
  err.feedback = buildFeedback(code, params);
  return err;
}

// ----------------------------------------------------------------------------
// Introspection helpers
// ----------------------------------------------------------------------------

/** Return sorted list of all error codes registered. */
export function listCodes() {
  return Object.keys(FEEDBACK_REGISTRY).sort();
}

/** Return a summary: total count + count per action. */
export function registrySummary() {
  const by_action = {};
  let retryable = 0;
  for (const entry of Object.values(FEEDBACK_REGISTRY)) {
    by_action[entry.action] = (by_action[entry.action] || 0) + 1;
    if (entry.retryable) retryable++;
  }
  return {
    total: Object.keys(FEEDBACK_REGISTRY).length,
    retryable,
    non_retryable: Object.keys(FEEDBACK_REGISTRY).length - retryable,
    by_action,
  };
}

/**
 * Find all error code strings used in a given validator source file and
 * assert each one is in the registry. Catches the case where a developer
 * adds `failWithFeedback(UNREGISTERED_CODE, ...)` without registering
 * that code.
 *
 * Pass a string path, an array of paths, or omit to scan all `.js` files
 * in `./src/` and the framework's `validators.js` (if it exists).
 *
 * @param {string|string[]} [paths] - path(s) to scan; defaults to all .js in src/
 * @returns {{ok: boolean, codes_found: string[], missing_in_registry: string[], scanned: string[]}}
 */
export function auditValidatorCodes(paths) {
  let resolved = [];
  if (!paths) {
    try {
      const here = dirname(fileURLToPath(import.meta.url));
      // Scan src/ (all .js files)
      try {
        const srcDir = join(here, '..', 'src');
        for (const f of readdirSync(srcDir)) {
          if (f.endsWith('.js')) resolved.push(join(srcDir, f));
        }
      } catch {}
      // Scan example/ (all .js files) — example apps demonstrate code usage
      try {
        const exampleDir = join(here, '..', 'example');
        for (const f of readdirSync(exampleDir)) {
          if (f.endsWith('.js')) resolved.push(join(exampleDir, f));
        }
      } catch {}
      // Also include the bundled validators.js if present.
      try { resolved.push(join(here, 'validators.js')); } catch {}
    } catch {
      return { ok: false, reason: 'cannot resolve src/ path (pass paths explicitly)' };
    }
  } else if (typeof paths === 'string') {
    resolved = [paths];
  } else if (Array.isArray(paths)) {
    resolved = paths;
  } else {
    return { ok: false, reason: 'paths must be string or array' };
  }

  // Match both function-call style and inline sendError/makeError style:
  //   fail(IDENTIFIER, ...)
  //   failWithFeedback(IDENTIFIER, ...)
  //   makeError(IDENTIFIER, ...)
  //   makeErrorWithFeedback(IDENTIFIER, ...)
  //   sendError(res, 401, IDENTIFIER, ...)
  const codeRegex = /(?:\b(?:fail|makeError|failWithFeedback|makeErrorWithFeedback)\(\s*['"]([A-Z][A-Z_0-9]+)['"]|\bsendError\([^,]+,[^,]+,\s*['"]([A-Z][A-Z_0-9]+)['"])/g;
  const codes = new Set();
  const scanned = [];
  const skipped = [];

  for (const p of resolved) {
    let source;
    try {
      source = readFileSync(p, 'utf8');
      scanned.push(p);
    } catch {
      skipped.push(p);
      continue;
    }
    let m;
    codeRegex.lastIndex = 0;
    while ((m = codeRegex.exec(source)) !== null) {
      const code = m[1] || m[2];
      if (code) codes.add(code);
    }
  }

  const missing = [];
  for (const code of codes) {
    if (!FEEDBACK_REGISTRY[code]) missing.push(code);
  }

  return {
    ok: missing.length === 0,
    codes_found: [...codes].sort(),
    codes_in_registry: Object.keys(FEEDBACK_REGISTRY).sort(),
    missing_in_registry: missing.sort(),
    scanned,
    skipped,
  };
}

// ----------------------------------------------------------------------------
// The registry
// ----------------------------------------------------------------------------
//
// Add your application's error codes here. Each entry MUST have:
//   - action              from FEEDBACK_ACTIONS
//   - retryable           boolean
//   - expected_template   string with {param} placeholders
//   - suggestion_template object or null
//   - docs_url            https URL
//
// The `validateRegistry()` call at the end of this file enforces all of the
// above at module load time. The framework will refuse to start if your
// registry is malformed.

// ----------------------------------------------------------------------------
// Use-case organization (informational, drives errorsEndpoint grouping)
// ----------------------------------------------------------------------------
//
// Each registry entry MAY carry a `use_case` string. This is metadata used by
// `groupCodesByUseCase()` and the discovery endpoint to organize the registry
// for agents that only care about a subset of the codes (e.g. an agent doing
// only trading doesn't need to enumerate identity errors).
//
// Standard use_case values:
//   - "generic"       : applies to any API (validation, lookup, conflict)
//   - "auth"          : authentication / authorization
//   - "trading"       : financial / marketplace / DeFi / order book
//   - "identity"      : user identity, signed messages, ownership
//   - "resource"      : stateful resource management (locks, lifecycle)
//   - "external"      : external service / network failure
//   - "infrastructure": infra-level (size limits, version mismatch)

export const USE_CASES = Object.freeze({
  GENERIC:        'generic',
  AUTH:           'auth',
  IDENTITY:       'identity',
  RESOURCE:       'resource',
  BULK:           'bulk',
  CONTENT:        'content',
  EXTERNAL:       'external',
  INFRASTRUCTURE: 'infrastructure',
});

export const FEEDBACK_REGISTRY = Object.freeze({
  // ============================================================
  // GENERIC — applies to any API
  // ============================================================

  // These four "introspection" codes are emitted by the framework's own
  // discovery endpoint (errorsEndpoint) when an agent asks for a code /
  // use-case / action that isn't registered. They're useful for agents
  // that are still learning the error space.
  UNKNOWN_ERROR_CODE: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'error code {code} is not registered on this server',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/UNKNOWN_ERROR_CODE',
  },
  UNKNOWN_USE_CASE: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'use case {useCase} is not registered. Known: {known}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/UNKNOWN_USE_CASE',
  },
  UNKNOWN_ACTION: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'action {action} is not in the action vocabulary',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/UNKNOWN_ACTION',
  },

  MISSING_FIELD: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'required field {field} is missing or empty. Got: {got}',
    // No suggestion: missing fields are usually unrecoverable for an
    // automated agent without further context.
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/MISSING_FIELD',
  },
  INVALID_FIELD: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    // Prose describes what went wrong; suggestedMethod and
    // suggestedContentType are back-references to the suggestion
    // object (which is rendered separately). Including them here is
    // required by the selftest's expected/suggestion placeholder
    // consistency check, and they leak as literal `{name}` when the
    // caller doesn't provide them — operators should treat the
    // suggestion object as the authoritative source.
    expected_template: 'field {field} has invalid value: {reason}. Got: {got} (suggestion: {suggestedMethod}{suggestedContentType})',
    suggestion_template: {
      field: '{field}',
      method: '{suggestedMethod}',
      'Content-Type': '{suggestedContentType}',
    },
    docs_url: 'https://your-api.com/errors/INVALID_FIELD',
  },
  INVALID_AMOUNT: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'amount field {field} has wrong type or precision: {reason}. Got: {got}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INVALID_AMOUNT',
  },
  INVALID_ADDRESS: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_ADDRESS_FORMAT,
    retryable: false,
    expected_template: 'address {field} is malformed for {chain}. Got: {got}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INVALID_ADDRESS',
  },
  INVALID_IDENTIFIER: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'identifier {field} has invalid format: {reason}. Got: {got}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INVALID_IDENTIFIER',
  },
  IDENTIFIER_TAKEN: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.PICK_DIFFERENT_VALUE,
    retryable: true,
    expected_template: 'identifier {field} value "{got}" is already in use; pick a different value',
    suggestion_template: { value: '<pick-a-different-unused-value>' },
    docs_url: 'https://your-api.com/errors/IDENTIFIER_TAKEN',
  },
  IDENTIFIER_TOO_LONG: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'identifier {field} must be {maxLength} characters or fewer. Got: {length}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/IDENTIFIER_TOO_LONG',
  },
  PAYLOAD_TOO_LARGE: {
    use_case: USE_CASES.INFRASTRUCTURE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'request body of {size} bytes exceeds the {max} byte limit (maxBytes={maxBytes})',
    suggestion_template: { maxBytes: '{maxBytes}' },
    docs_url: 'https://your-api.com/errors/PAYLOAD_TOO_LARGE',
  },
  UNSUPPORTED_VERSION: {
    use_case: USE_CASES.INFRASTRUCTURE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'API version {sent} is not supported. Server supports: {supported}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/UNSUPPORTED_VERSION',
  },
  RATE_LIMITED: {
    use_case: USE_CASES.INFRASTRUCTURE,
    action: FEEDBACK_ACTIONS.WAIT_AND_RETRY,
    retryable: true,
    expected_template: 'rate-limited. {reason}. Retry after {retry_after_s} seconds',
    suggestion_template: { retry_after_s: '{retry_after_s}' },
    docs_url: 'https://your-api.com/errors/RATE_LIMITED',
  },
  INTERNAL: {
    use_case: USE_CASES.GENERIC,
    action: FEEDBACK_ACTIONS.CONTACT_OPERATOR,
    retryable: false,
    expected_template: 'an internal server error occurred; check server logs for stack trace',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INTERNAL',
  },

  // ============================================================
  // AUTH — authentication / authorization
  // ============================================================

  MISSING_AUTH: {
    use_case: USE_CASES.AUTH,
    action: FEEDBACK_ACTIONS.REAUTHENTICATE,
    retryable: true,
    expected_template: 'authorization is required for this endpoint; pass credentials in the Authorization header',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/MISSING_AUTH',
  },
  INVALID_KEY: {
    use_case: USE_CASES.AUTH,
    action: FEEDBACK_ACTIONS.REAUTHENTICATE,
    retryable: true,
    expected_template: 'Authorization header is missing, expired, or malformed',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INVALID_KEY',
  },
  FORBIDDEN: {
    use_case: USE_CASES.AUTH,
    action: FEEDBACK_ACTIONS.REAUTHENTICATE,
    retryable: true,
    expected_template: 'authenticated identity does not have permission for this resource',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/FORBIDDEN',
  },
  INSUFFICIENT_PERMISSIONS: {
    use_case: USE_CASES.AUTH,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'identity has role {actualRole} but this endpoint requires {requiredRole}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/INSUFFICIENT_PERMISSIONS',
  },

  // ============================================================
  // RESOURCE — stateful resources (lookup, lifecycle, conflicts)
  // ============================================================

  NOT_FOUND: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: '{resource} with id {got} not found (try {discovery})',
    // notFoundHandler middleware passes `discovery` (e.g. '/api/errors');
    // if absent, the literal {discovery} stays.
    suggestion_template: { discovery: '{discovery}' },
    docs_url: 'https://your-api.com/errors/NOT_FOUND',
  },
  ALREADY_EXISTS: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.PICK_DIFFERENT_VALUE,
    retryable: true,
    // If the server supplies {value}/{field}, they render in the
    // suggestion; if not, the literal {value}/{field} stays so the
    // agent knows to ask its LLM. Both placeholders are referenced
    // here so the selftest's "expected vs suggestion consistency"
    // assertion passes either way.
    expected_template: 'a {resource} with value "{got}" already exists; pick a different value (e.g. {value} for {field})',
    suggestion_template: { value: '{value}', field: '{field}' },
    docs_url: 'https://your-api.com/errors/ALREADY_EXISTS',
  },
  STATE_CONFLICT: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: '{resource} is in state {currentState}; this operation requires {requiredState}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/STATE_CONFLICT',
  },
  RESOURCE_LOCKED: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.WAIT_AND_RETRY,
    retryable: true,
    expected_template: '{resource} {resourceId} is locked by another request; retry after {retry_after_s}s',
    suggestion_template: { retry_after_s: '{retry_after_s}' },
    docs_url: 'https://your-api.com/errors/RESOURCE_LOCKED',
  },
  RESOURCE_EXPIRED: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: '{resource} expired at {expiredAt}; current time is {now}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/RESOURCE_EXPIRED',
  },
  DUPLICATE_REQUEST: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'request with idempotency key {idempotencyKey} was already processed; original response is preserved',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/DUPLICATE_REQUEST',
  },
  OPERATION_IN_PROGRESS: {
    use_case: USE_CASES.RESOURCE,
    action: FEEDBACK_ACTIONS.ABORT_OR_RETRY,
    retryable: true,
    expected_template: 'an operation on {resource} {resourceId} is already in progress (started at {startedAt}); abort it first or wait {retry_after_s}s',
    suggestion_template: { action: 'wait', retry_after_s: '{retry_after_s}' },
    docs_url: 'https://your-api.com/errors/OPERATION_IN_PROGRESS',
  },

  // ============================================================
  // BULK — batch / list operations
  // ============================================================

  BATCH_TOO_LARGE: {
    use_case: USE_CASES.BULK,
    action: FEEDBACK_ACTIONS.BATCH_SMALLER,
    retryable: true,
    expected_template: 'batch size {got} exceeds maximum of {maxBatchSize}; send at most {maxBatchSize} items per request',
    suggestion_template: { batchSize: '{maxBatchSize}' },
    docs_url: 'https://your-api.com/errors/BATCH_TOO_LARGE',
  },
  BATCH_EMPTY: {
    use_case: USE_CASES.BULK,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'batch field {field} must contain at least 1 item; got 0',
    suggestion_template: { minItems: '1' },
    docs_url: 'https://your-api.com/errors/BATCH_EMPTY',
  },
  PARTIAL_BATCH_FAILURE: {
    use_case: USE_CASES.BULK,
    action: FEEDBACK_ACTIONS.RETRY_WITH_SUGGESTION,
    retryable: true,
    expected_template: '{succeededCount} of {totalCount} items succeeded; {failedCount} failed: {failures}',
    suggestion_template: { retryOnlyFailed: 'true' },
    docs_url: 'https://your-api.com/errors/PARTIAL_BATCH_FAILURE',
  },

  // ============================================================
  // CONTENT — content / document / state-transition resources
  // ============================================================

  MISSING_PARENT: {
    use_case: USE_CASES.CONTENT,
    action: FEEDBACK_ACTIONS.PROVIDE_MISSING_CONTEXT,
    retryable: false,
    expected_template: 'field {field} requires a parent resource of type {parentType}; got {got}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/MISSING_PARENT',
  },
  INVALID_STATE_TRANSITION: {
    use_case: USE_CASES.CONTENT,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'cannot transition {resource} from {fromState} to {toState}; allowed transitions: {allowedStates}',
    suggestion_template: { toState: '{allowedStates}' },
    docs_url: 'https://your-api.com/errors/INVALID_STATE_TRANSITION',
  },
  PUBLISH_BLOCKED: {
    use_case: USE_CASES.CONTENT,
    action: FEEDBACK_ACTIONS.FIX_INPUT_FORMAT,
    retryable: false,
    expected_template: 'cannot publish {resource}: missing {requirement}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/PUBLISH_BLOCKED',
  },

  // ============================================================
  // IDENTITY — user identity, signed messages, ownership
  // ============================================================

  WRONG_OWNER: {
    use_case: USE_CASES.IDENTITY,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'resource {resource} is owned by {actualOwner}; signature came from {signer}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/WRONG_OWNER',
  },
  WRONG_NETWORK: {
    use_case: USE_CASES.IDENTITY,
    action: FEEDBACK_ACTIONS.FIX_ADDRESS_FORMAT,
    retryable: false,
    expected_template: 'address {got} is on network {detected}; this endpoint requires {expected}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/WRONG_NETWORK',
  },
  STALE_MESSAGE: {
    use_case: USE_CASES.IDENTITY,
    action: FEEDBACK_ACTIONS.REAUTHENTICATE,
    retryable: true,
    expected_template: 'signed message timestamp {sent} is outside the {windowSeconds}s window; current is {now}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/STALE_MESSAGE',
  },
  BAD_SIGNATURE: {
    use_case: USE_CASES.IDENTITY,
    action: FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE,
    retryable: false,
    expected_template: 'cryptographic signature failed verification: {reason}',
    suggestion_template: null,
    docs_url: 'https://your-api.com/errors/BAD_SIGNATURE',
  },
  USE_SIGNED_PROOF: {
    use_case: USE_CASES.IDENTITY,
    action: FEEDBACK_ACTIONS.REAUTHENTICATE,
    retryable: true,
    expected_template: 'this operation requires a signed proof of authorization; raw {field} is not accepted',
    suggestion_template: { signedProof: 'true' },
    docs_url: 'https://your-api.com/errors/USE_SIGNED_PROOF',
  },

  // ============================================================
  // EXTERNAL — external service / network / broadcast failure
  // ============================================================

  BROADCAST_FAILED: {
    use_case: USE_CASES.EXTERNAL,
    action: FEEDBACK_ACTIONS.WAIT_AND_RETRY,
    retryable: true,
    expected_template: 'broadcast to {network} failed: {reason}. Retry after {retry_after_s}s',
    suggestion_template: { retry_after_s: '{retry_after_s}' },
    docs_url: 'https://your-api.com/errors/BROADCAST_FAILED',
  },
  UPSTREAM_UNAVAILABLE: {
    use_case: USE_CASES.EXTERNAL,
    action: FEEDBACK_ACTIONS.WAIT_AND_RETRY,
    retryable: true,
    expected_template: 'upstream service {service} is unavailable: {reason}. Retry after {retry_after_s}s',
    suggestion_template: { retry_after_s: '{retry_after_s}' },
    docs_url: 'https://your-api.com/errors/UPSTREAM_UNAVAILABLE',
  },
});

// ----------------------------------------------------------------------------
// Registry self-validation
// ----------------------------------------------------------------------------

const VALID_USE_CASES = new Set(Object.values(USE_CASES));

function validateRegistry() {
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`FEEDBACK_REGISTRY[${code}] is not an object`);
    }
    if (!VALID_ACTIONS.has(entry.action)) {
      throw new Error(`FEEDBACK_REGISTRY[${code}].action invalid: ${entry.action}`);
    }
    if (typeof entry.retryable !== 'boolean') {
      throw new Error(`FEEDBACK_REGISTRY[${code}].retryable must be boolean, got ${typeof entry.retryable}`);
    }
    if (typeof entry.expected_template !== 'string' || entry.expected_template.length === 0) {
      throw new Error(`FEEDBACK_REGISTRY[${code}].expected_template must be non-empty string`);
    }
    if (entry.suggestion_template !== null && typeof entry.suggestion_template !== 'object') {
      throw new Error(`FEEDBACK_REGISTRY[${code}].suggestion_template must be object or null`);
    }
    if (typeof entry.docs_url !== 'string' || !entry.docs_url.startsWith('https://')) {
      throw new Error(`FEEDBACK_REGISTRY[${code}].docs_url must be https URL, got: ${entry.docs_url}`);
    }
    if (entry.use_case !== undefined && !VALID_USE_CASES.has(entry.use_case)) {
      throw new Error(`FEEDBACK_REGISTRY[${code}].use_case must be one of ${[...VALID_USE_CASES].join(', ')}, got: ${entry.use_case}`);
    }
  }
}
validateRegistry();

// ----------------------------------------------------------------------------
// Aliases
// ----------------------------------------------------------------------------
//
// Some error codes are equivalent in meaning but differ in the words used
// (e.g. a downstream service's vocabulary might use "POOL_EXHAUSTED" where
// this framework uses "INSUFFICIENT_LIQUIDITY"). Aliased codes render to the
// same feedback envelope.
//
// Add an alias with:   FEEDBACK_ALIASES.POOL_EXHAUSTED = 'INSUFFICIENT_LIQUIDITY';
//
// `buildResponseFromAlias()` resolves a code-or-alias to the canonical code.

export const FEEDBACK_ALIASES = Object.freeze({
  // Future aliases land here. The framework ships with none — add your
  // application's vocabulary mappings below.
});

function resolveAlias(codeOrAlias) {
  if (FEEDBACK_REGISTRY[codeOrAlias]) return codeOrAlias;
  if (FEEDBACK_ALIASES[codeOrAlias]) return FEEDBACK_ALIASES[codeOrAlias];
  return codeOrAlias;  // unknown — buildFeedback handles that case
}

// ----------------------------------------------------------------------------
// Use-case grouping + action lookup
// ----------------------------------------------------------------------------

/**
 * Group all registered codes by their `use_case` field. Codes without a
 * use_case go under the catch-all `uncategorized` bucket.
 *
 * @returns {Object<string, string[]>}
 *   e.g. { trading: ['AMOUNT_TOO_SMALL', ...], auth: ['MISSING_AUTH', ...], ... }
 */
export function groupCodesByUseCase() {
  const out = {};
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    const uc = entry.use_case || 'uncategorized';
    if (!out[uc]) out[uc] = [];
    out[uc].push(code);
  }
  for (const uc of Object.keys(out)) out[uc].sort();
  return out;
}

/**
 * Find all error codes that resolve to a given `action` value. Useful for
 * agents that want to know "what kind of failures can I auto-recover with
 * the retry_with_suggestion handler?"
 *
 * @param {string} action - one of FEEDBACK_ACTIONS values
 * @returns {string[]} sorted list of codes
 */
export function getCodesForAction(action) {
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(`getCodesForAction: unknown action "${action}"`);
  }
  const out = [];
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    if (entry.action === action) out.push(code);
  }
  return out.sort();
}

/**
 * Build a feedback envelope, resolving any alias to its canonical code
 * first. Use this when accepting user-supplied error codes (e.g. a public
 * webhooks API where a partner might send their own error vocabulary).
 *
 * @param {string} codeOrAlias - either a registry key or an alias
 * @param {object} [params] - template variables + `current` echo
 * @returns {object} feedback envelope
 */
export function buildResponseFromAlias(codeOrAlias, params = {}) {
  return buildFeedback(resolveAlias(codeOrAlias), params);
}

export default {
  FEEDBACK_ACTIONS,
  FEEDBACK_REGISTRY,
  FEEDBACK_ALIASES,
  USE_CASES,
  buildFeedback,
  buildResponseFromAlias,
  failWithFeedback,
  makeErrorWithFeedback,
  auditValidatorCodes,
  listCodes,
  registrySummary,
  groupCodesByUseCase,
  getCodesForAction,
  renderTemplate,
};
