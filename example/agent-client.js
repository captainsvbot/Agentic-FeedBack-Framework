/**
 * Example agent client (Node.js) — parses feedback and retries automatically.
 *
 * This is the client side of the framework: a small fetch wrapper that
 * inspects the `feedback` envelope on every error response and dispatches
 * to a handler based on the `action` value. Each handler knows how to
 * apply the server's `suggestion` and retry.
 *
 * Run with the example server:
 *   node example/server.js        # in one terminal
 *   node example/agent-client.js   # in another
 *
 * The handler map below covers every action in FEEDBACK_ACTIONS. Add new
 * handlers as the framework adds new actions (see the README for the list).
 */

import {
  buildFeedback, getCodesForAction, groupCodesByUseCase, listCodes,
  FEEDBACK_ACTIONS,
} from '../src/agentic-feedback.js';

const BASE = process.env.BASE_URL || 'http://localhost:3922';

// ---------------------------------------------------------------------------
// Action handlers — one per action in FEEDBACK_ACTIONS
// ---------------------------------------------------------------------------

const actionHandlers = {
  // "Just retry with the server's suggestion"
  [FEEDBACK_ACTIONS.RETRY_WITH_SUGGESTION]: (req, fb) =>
    retryWith(req, fb.suggestion || {}),

  [FEEDBACK_ACTIONS.WAIT_AND_RETRY]: async (req, fb) => {
    const delay = (fb.suggestion && fb.suggestion.retry_after_s) ||
                  (fb.current && fb.current.retry_after_s) || 30;
    console.log(`  [agent] wait_and_retry: sleeping ${delay}s before retry`);
    await new Promise(r => setTimeout(r, Math.min(delay * 1000, 5000)));  // cap at 5s for demo
    return retryWith(req, {});
  },

  [FEEDBACK_ACTIONS.REAUTHENTICATE]: (req, fb) => {
    // The agent needs new credentials. Out of scope for this client —
    // surface the docs URL so a human can take over.
    throw new UnrecoverableError(
      `agent must reauthenticate — see ${fb.docs_url}`,
    );
  },

  [FEEDBACK_ACTIONS.PICK_DIFFERENT_VALUE]: (req, fb) => {
    // The server has already told us what value to try in the suggestion.
    // If the suggestion is a string, just retry with it as the slug.
    if (fb.suggestion && typeof fb.suggestion === 'object') {
      const replacement = fb.suggestion.suggestion || fb.suggestion.value;
      if (replacement) {
        const fieldName = fb.suggestion.field || 'slug';
        return retryWith(req, { [fieldName]: replacement });
      }
    }
    throw new UnrecoverableError(
      'agent must ask its LLM to pick a different value (handle, name, identifier)',
    );
  },

  [FEEDBACK_ACTIONS.USE_DIFFERENT_FIELD]: (req, fb) =>
    retryWith(req, fb.suggestion || {}),

  [FEEDBACK_ACTIONS.FIX_INPUT_FORMAT]: (req, fb) =>
    retryWith(req, fb.suggestion || {}),

  [FEEDBACK_ACTIONS.FIX_ADDRESS_FORMAT]: (req, fb) =>
    retryWith(req, fb.suggestion || {}),

  [FEEDBACK_ACTIONS.BATCH_SMALLER]: (req, fb) => {
    // The server told us the max batch size in suggestion.batchSize.
    const max = (fb.suggestion && fb.suggestion.batchSize) || 50;
    if (req.body && Array.isArray(req.body.items)) {
      // Take the first `max` items. (In a real client, you'd chunk and
      // send multiple smaller batches.)
      return retryWith(req, { items: req.body.items.slice(0, Number(max)) });
    }
    return retryWith(req, {});
  },

  [FEEDBACK_ACTIONS.WAIT_FOR_USER_ACTION]: (req, fb) => {
    throw new UnrecoverableError(
      `a human must take action before retry — see ${fb.docs_url}`,
    );
  },

  [FEEDBACK_ACTIONS.PROVIDE_MISSING_CONTEXT]: (req, fb) => {
    throw new UnrecoverableError(
      `agent must supply missing context (a parent resource ID, etc.) — ${fb.expected}`,
    );
  },

  [FEEDBACK_ACTIONS.ABORT_OR_RETRY]: async (req, fb) => {
    // The server has an in-progress operation. The suggestion tells us
    // whether to wait (with retry_after_s) or abort. For this client we
    // just wait and retry.
    const delay = (fb.suggestion && fb.suggestion.retry_after_s) || 30;
    console.log(`  [agent] abort_or_retry: waiting ${delay}s for in-progress op`);
    await new Promise(r => setTimeout(r, Math.min(delay * 1000, 5000)));
    return retryWith(req, {});
  },

  // "Give up"
  [FEEDBACK_ACTIONS.REPORT_BUG]: (req, fb) => {
    throw new UnrecoverableError(`server-side bug: ${fb.expected} (${fb.docs_url})`);
  },

  [FEEDBACK_ACTIONS.CONTACT_OPERATOR]: (req, fb) => {
    throw new UnrecoverableError(`operator action required: ${fb.expected} (${fb.docs_url})`);
  },

  [FEEDBACK_ACTIONS.NO_ACTION_POSSIBLE]: (req, fb) => {
    throw new UnrecoverableError(`${fb.expected} (${fb.docs_url})`);
  },
};

function pick(fb, key) {
  return (fb.suggestion && fb.suggestion[key]) ||
         (fb.current && fb.current[key]);
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

class UnrecoverableError extends Error {
  constructor(message) { super(message); this.name = 'UnrecoverableError'; }
}

// ---------------------------------------------------------------------------
// Core
// ---------------------------------------------------------------------------

/**
 * Send a request and automatically apply the framework's suggested recovery.
 * Returns the successful response body, or throws UnrecoverableError.
 *
 * @param {string} method - HTTP method
 * @param {string} path - path relative to BASE
 * @param {object} [body] - request body
 * @param {object} [opts] - { headers, maxAttempts }
 * @returns {Promise<object>} the response body
 */
export async function callApi(method, path, body = null, opts = {}) {
  const headers = opts.headers || {};
  const maxAttempts = opts.maxAttempts || 1;
  const req = { method, path, body };

  const status = await _rawCall(req, headers);
  if (status.ok) return status.body;

  // Server returned an error with a feedback envelope.
  const fb = status.body.feedback;
  if (!fb) {
    throw new Error(`${method} ${path} -> ${status.code}: ${JSON.stringify(status.body)}`);
  }
  if (!fb.retryable) {
    throw new UnrecoverableError(
      `${status.body.code}: ${fb.expected} (${fb.docs_url})`,
    );
  }
  const handler = actionHandlers[fb.action];
  if (!handler) {
    throw new UnrecoverableError(
      `unknown feedback action: ${fb.action} (code=${status.body.code})`,
    );
  }
  console.log(`  [agent] ${status.body.code} (${fb.action}) — ${fb.expected}`);
  return handler(req, fb);
}

async function _rawCall(req, headers = {}) {
  const init = { method: req.method, headers: { 'content-type': 'application/json', ...headers } };
  if (req.body != null) init.body = JSON.stringify(req.body);
  const resp = await fetch(`${BASE}${req.path}`, init);
  const text = await resp.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text }; }
  return { ok: resp.ok, code: resp.status, body };
}

async function retryWith(req, patch) {
  const newBody = { ...(req.body || {}), ...patch };
  const newReq = { ...req, body: newBody };
  const status = await _rawCall(newReq);
  if (status.ok) return status.body;
  // If the retry itself failed, surface that as UnrecoverableError
  // (the agent shouldn't auto-retry twice without re-evaluating).
  const fb = status.body.feedback;
  if (fb) {
    throw new UnrecoverableError(
      `retry failed: ${status.body.code}: ${fb.expected} (${fb.docs_url})`,
    );
  }
  throw new Error(`retry failed: ${status.code} ${JSON.stringify(status.body)}`);
}

// ---------------------------------------------------------------------------
// Demo
// ---------------------------------------------------------------------------

async function main() {
  console.log('--- Demo 0: introspect the registry ---');
  const groups = groupCodesByUseCase();
  console.log(`  ${listCodes().length} codes total, ${Object.keys(groups).length} use-case groups: ${Object.keys(groups).join(', ')}`);
  console.log(`  codes for action "batch_smaller": ${getCodesForAction('batch_smaller').join(', ')}`);

  console.log('\n--- Demo 1: missing field via enforceSchema (unrecoverable) ---');
  try {
    await callApi('POST', '/api/notes', {});
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 2: wrong-format slug (regex violation, unrecoverable) ---');
  try {
    await callApi('POST', '/api/notes', { title: 'Test', slug: 'Has Spaces!' });
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 3: duplicate slug (ALREADY_EXISTS) — agent auto-applies suggestion ---');
  try {
    const result = await callApi('POST', '/api/notes',
      { title: 'Welcome Again', slug: 'welcome' });
    console.log(`  success: ${JSON.stringify(result).slice(0, 150)}`);
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 4: invalid state transition (INVALID_STATE_TRANSITION, unrecoverable) ---');
  try {
    // Note 3 is archived; can't go to draft.
    await callApi('POST', '/api/notes/3/transition', { toState: 'draft' });
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 5: publish blocked (PUBLISH_BLOCKED, unrecoverable) ---');
  try {
    // Note 2 has no tags.
    await callApi('POST', '/api/notes/2/transition', { toState: 'published' });
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 6: missing parent (MISSING_PARENT) ---');
  try {
    await callApi('POST', '/api/notes/9999/comments', { text: 'hi' });
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 7: batch too large (BATCH_TOO_LARGE) — agent auto-shrinks ---');
  try {
    const items = Array.from({ length: 200 }, (_, i) => ({ title: `Note ${i}` }));
    const result = await callApi('POST', '/api/notes/batch', { items });
    console.log(`  success: ${JSON.stringify(result).slice(0, 200)}`);
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 8: not found (NOT_FOUND, unrecoverable) ---');
  try {
    await callApi('GET', '/api/notes/99999');
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 9: MISSING_AUTH (reauth, unrecoverable) ---');
  try {
    await callApi('GET', '/api/whoami');
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 10: auth with the right key ---');
  try {
    const result = await callApi('GET', '/api/whoami', null, {
      headers: { authorization: 'Bearer demo-good-key' },
    });
    console.log(`  success: ${JSON.stringify(result)}`);
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 11: wrong owner (WRONG_OWNER, unrecoverable) ---');
  try {
    // Note 1 is owned by 'alice'. Sign as 'bob' — should be rejected.
    await callApi('POST', '/api/notes/1/transfer', { newOwner: 'carol', signedBy: 'bob' });
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }

  console.log('\n--- Demo 12: discovery of unknown code (UNKNOWN_ERROR_CODE) ---');
  try {
    await callApi('GET', '/api/errors?code=NONEXISTENT');
  } catch (e) {
    console.log(`  ${e.constructor.name}: ${e.message}`);
  }
}

// Run if invoked directly (works for both ESM and direct node invocation)
if (import.meta.url.endsWith(process.argv[1]?.replace(/\\/g, '/') ?? '') ||
    process.argv[1]?.endsWith('agent-client.js')) {
  main().catch(e => { console.error('FATAL:', e); process.exit(1); });
}
