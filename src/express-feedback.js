/**
 * Express adapter for the Agentic Feedback Framework.
 *
 * Drop-in helpers that wrap the framework's `buildFeedback()` and apply
 * the envelope to every error response. Pair with Express's body-parser
 * to turn bad-JSON into a structured INVALID_FIELD response instead of
 * Express's default HTML 400.
 *
 *   import express from 'express';
 *   import { sendError, sendOk, jsonParseErrorHandler, errorsEndpoint } from 'agentic-feedback-framework/express';
 *
 *   const app = express();
 *   app.use(express.json({ limit: '100kb' }));
 *   app.use(jsonParseErrorHandler);   // turns bad JSON into INVALID_FIELD
 *   app.get('/api/errors', errorsEndpoint({ docsBase: 'https://your-api.com/errors' }));
 *
 *   app.get('/api/things/:id', (req, res) => {
 *     const thing = db.find(req.params.id);
 *     if (!thing) return sendError(res, 404, 'NOT_FOUND', 'No such thing', { resource: 'thing', got: req.params.id });
 *     sendOk(res, thing);
 *   });
 *
 *   app.post('/api/things', (req, res) => {
 *     const v = validate(req.body);
 *     if (v) return sendError(res, 400, v.code, v.message, v.params);
 *     db.insert(req.body);
 *     sendOk(res, db.find(req.body.id));
 *   });
 */

import express from 'express';
import {
  buildFeedback, FEEDBACK_REGISTRY, listCodes, registrySummary,
  groupCodesByUseCase, USE_CASES, getCodesForAction,
} from './agentic-feedback.js';

// ----------------------------------------------------------------------------
// sendError — drop-in replacement for `res.status(s).json({...})`
// ----------------------------------------------------------------------------
//
// Returns a structured error envelope with the `feedback` object attached.
// If the request has `?feedback=none` in the query, the envelope is
// suppressed for backward compatibility with non-agent clients.

export function sendError(res, status, code, error, params = {}, opts = {}) {
  const wantFeedback = !opts.skipFeedback;
  // Allow query-param opt-out for legacy non-agent clients.
  if (opts.req && opts.req.query && opts.req.query.feedback === 'none') {
    return res.status(status).json({ ok: false, error, code });
  }
  const body = { ok: false, error, code };
  if (wantFeedback) {
    body.feedback = buildFeedback(code, params);
  }
  return res.status(status).json(body);
}

// ----------------------------------------------------------------------------
// sendOk — symmetric success response
// ----------------------------------------------------------------------------
//
// `ok: true` is the convention used throughout the framework. Keeping
// every response shaped the same way (success has `ok: true`, error has
// `ok: false` + `feedback`) makes the agent's parser simpler.

export function sendOk(res, data, status = 200) {
  return res.status(status).json({ ok: true, ...data });
}

// ----------------------------------------------------------------------------
// jsonParseErrorHandler — Express error middleware
// ----------------------------------------------------------------------------
//
// Express's body-parser raises a SyntaxError with type=entity.parse.failed
// when the request body isn't valid JSON. Without this middleware the
// client gets a HTML 400 page (or, in newer Express versions, a generic
// "Bad Request" string). With it, the agent gets a structured INVALID_FIELD
// response with the parse-error reason attached.

export function jsonParseErrorHandler(err, req, res, next) {
  // Bad JSON: e.g. `{...` with missing closing brace, trailing commas, etc.
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return sendError(res, 400, 'INVALID_FIELD', 'request body is not valid JSON', {
      field: 'body',
      reason: err.message,
      current: { body_preview: req.body ? String(req.body).slice(0, 200) : '<empty>' },
    });
  }
  // Oversize body: body-parser throws an error with .type === 'entity.too.large'.
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'request body exceeds the size limit', {
      field: 'body',
      reason: err.message,
      got: Number(err.length) || null,
      size: Number(err.length) || null,
      max: Number(err.limit) || null,
      maxBytes: err.limit || null,
      current: { length: err.length, limit: err.limit },
    });
  }
  next(err);
}

// ----------------------------------------------------------------------------
// errorsEndpoint — `GET /api/errors` discovery endpoint
// ----------------------------------------------------------------------------
//
// Exposes the registry to agents so they can introspect the error space
// at runtime. Two modes:
//
//   GET /api/errors                    -> full registry (codes + actions + counts)
//   GET /api/errors?code=SLIPPAGE_     -> single code's full feedback envelope
//                                          (rendered with empty params so
//                                           agents can see the shape)
//
// Pass `docsBase` so the docs_url in the registry can be rewritten at
// runtime to point at your actual documentation site.

export function errorsEndpoint({ docsBase = 'https://your-api.com/errors' } = {}) {
  return (req, res) => {
    if (req.query.code) {
      const code = String(req.query.code);
      const entry = FEEDBACK_REGISTRY[code];
      if (!entry) {
        return sendError(res, 404, 'UNKNOWN_ERROR_CODE',
          `error code ${code} is not in the registry`,
          { code, current: { code } }, { req });
      }
      return sendOk(res, {
        code,
        feedback: buildFeedback(code, {}),
        template_params: extractTemplateParams(entry.expected_template, entry.suggestion_template),
      });
    }
    if (req.query.use_case) {
      const groups = groupCodesByUseCase();
      const uc = String(req.query.use_case);
      const codes = groups[uc];
      if (!codes) {
        return sendError(res, 404, 'UNKNOWN_USE_CASE',
          `use case "${uc}" is not registered. Known: ${Object.keys(groups).join(', ')}`,
          { useCase: uc, current: { useCase: uc } }, { req });
      }
      return sendOk(res, {
        use_case: uc,
        description: USE_CASE_DESCRIPTIONS[uc] || null,
        count: codes.length,
        codes,
      });
    }
    if (req.query.action) {
      const action = String(req.query.action);
      try {
        const codes = getCodesForAction(action);
        return sendOk(res, { action, count: codes.length, codes });
      } catch (err) {
        return sendError(res, 404, 'UNKNOWN_ACTION',
          err.message,
          { action, current: { action } }, { req });
      }
    }
    return sendOk(res, {
      docs_base: docsBase,
      summary: registrySummary(),
      codes: listCodes(),
      by_use_case: groupCodesByUseCase(),
    });
  };
}

const USE_CASE_DESCRIPTIONS = Object.freeze({
  generic:        'Validation, lookup, and conflict errors that apply to any API.',
  auth:           'Authentication and authorization (missing/invalid credentials, insufficient permissions).',
  trading:        'Financial operations: amount bounds, slippage, liquidity, stale quotes.',
  identity:       'User identity: signed messages, ownership verification, network checks.',
  resource:       'Stateful resource management: locks, expiration, duplicate requests.',
  external:       'External service / network / broadcast failures.',
  infrastructure: 'Infrastructure-level: rate limits, payload size, API version mismatch.',
});

// ----------------------------------------------------------------------------
// enforceSchema — request-body preflight middleware
// ----------------------------------------------------------------------------
//
// Validates `req.body` (or any field — pass a path like "body.user.email")
// against a simple schema. Emits structured MISSING_FIELD / INVALID_FIELD
// responses on failure. Replaces 90% of the boilerplate `if (!body.x)`
// checks inside route handlers.
//
// Schema format (deliberately small — not a full JSON Schema):
//
//   enforceSchema({
//     type: 'object',                              // 'object' | 'string' | 'number' | 'boolean' | 'array'
//     fields: {                                     // only when type === 'object'
//       name:    { type: 'string', required: true,  minLength: 1, maxLength: 100 },
//       color:   { type: 'string', required: false, enum: ['red', 'green', 'blue'] },
//       amount:  { type: 'number', required: true,  min: 0, max: 1_000_000 },
//       tags:    { type: 'array',  required: false, items: { type: 'string' } },
//     },
//   })
//
//   // Path-based — validate a nested field:
//   enforceSchema({ ... }, { path: 'body.user.email' })
//
// Supported per-field constraints:
//   - type     : 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object'
//   - required : boolean, default false
//   - minLength/maxLength : string/array length bounds
//   - min/max   : number bounds
//   - enum      : array of allowed values
//   - pattern   : regex (strings only)
//   - items     : nested schema (arrays)
//
// On the first failure, sends a structured response and does NOT call
// next(). The handler below the middleware only runs on success.

export function enforceSchema(schema, opts = {}) {
  const path = opts.path || 'body';
  return (req, res, next) => {
    const value = readPath(req, path);
    const result = validateAgainstSchema(value, schema, path);
    if (result) {
      return sendError(res, 400, result.code, result.message, result.params);
    }
    next();
  };
}

function readPath(obj, path) {
  // Path is dotted, e.g. "body.user.email"
  if (!path) return obj;
  const parts = path.split('.');
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function validateAgainstSchema(value, schema, path) {
  if (!schema || typeof schema !== 'object') return null;

  // If the field is absent and not required, skip all checks for it.
  if (value === undefined) {
    if (schema.required) {
      return {
        code: 'MISSING_FIELD',
        message: `${path} is required`,
        params: { field: path, got: value, current: { value } },
      };
    }
    return null;
  }

  // 1. Type check (only when value is present)
  if (schema.type) {
    const gotType = jsTypeOf(value);
    const declaredType = schema.type;
    if (!typeMatches(gotType, declaredType)) {
      return {
        code: 'INVALID_FIELD',
        message: `${path} must be of type ${declaredType}; got ${gotType}`,
        params: {
          field: path,
          reason: `type mismatch (expected ${declaredType})`,
          got: value,
          current: { value, type: gotType },
        },
      };
    }
  }

  // 2. Required check (handled above; absent+required → MISSING_FIELD)
  // 3. If value is absent (null) and not required, skip remaining checks.
  if (value === null && !schema.required) return null;

  // 4. String constraints
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) {
      return {
        code: 'INVALID_FIELD',
        message: `${path} must be at least ${schema.minLength} characters (got ${value.length})`,
        params: {
          field: path, reason: 'too short',
          got: value, length: value.length,
          current: { value, length: value.length },
        },
      };
    }
    if (schema.maxLength != null && value.length > schema.maxLength) {
      return {
        code: 'INVALID_FIELD',
        message: `${path} must be at most ${schema.maxLength} characters (got ${value.length})`,
        params: {
          field: path, reason: 'too long',
          got: value, length: value.length,
          current: { value, length: value.length, maxLength: schema.maxLength },
        },
      };
    }
    if (schema.pattern) {
      // pattern can be a RegExp or a string (compiled to RegExp)
      const re = schema.pattern instanceof RegExp
        ? schema.pattern
        : new RegExp(schema.pattern);
      if (!re.test(value)) {
        return {
          code: 'INVALID_FIELD',
          message: `${path} does not match required pattern ${re.source}`,
          params: {
            field: path, reason: 'pattern mismatch',
            got: value,
            pattern: re.source,
            current: { value, pattern: re.source },
          },
        };
      }
    }
  }

  // 5. Number constraints
  if (typeof value === 'number') {
    if (schema.min != null && value < schema.min) {
      return {
        code: 'INVALID_FIELD',
        message: `${path} must be >= ${schema.min} (got ${value})`,
        params: {
          field: path, reason: 'below minimum',
          got: value, min: schema.min,
          current: { value, min: schema.min },
        },
      };
    }
    if (schema.max != null && value > schema.max) {
      return {
        code: 'INVALID_FIELD',
        message: `${path} must be <= ${schema.max} (got ${value})`,
        params: {
          field: path, reason: 'above maximum',
          got: value, max: schema.max,
          current: { value, max: schema.max },
        },
      };
    }
  }

  // 6. Enum
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return {
      code: 'INVALID_FIELD',
      message: `${path} must be one of: ${schema.enum.join(', ')} (got ${JSON.stringify(value)})`,
      params: {
        field: path, reason: 'value not in enum',
        got: value, allowed: schema.enum,
        current: { value, allowed: schema.enum },
      },
    };
  }

  // 7. Array item validation
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const r = validateAgainstSchema(value[i], schema.items, `${path}[${i}]`);
      if (r) return r;
    }
  }

  // 8. Object field validation
  if (schema.type === 'object' && schema.fields && typeof value === 'object') {
    for (const [fieldName, fieldSchema] of Object.entries(schema.fields)) {
      const r = validateAgainstSchema(value[fieldName], fieldSchema, `${path}.${fieldName}`);
      if (r) return r;
    }
  }

  return null;
}

function jsTypeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  return typeof v;
}

function typeMatches(got, declared) {
  if (declared === 'integer') return got === 'integer' || got === 'number';
  if (declared === 'number')  return got === 'number' || got === 'integer';
  return got === declared;
}

// ----------------------------------------------------------------------------
// Internal helpers
// ----------------------------------------------------------------------------

function extractTemplateParams(...templates) {
  const params = new Set();
  const re = /\{(\w+)\}/g;
  for (const tpl of templates) {
    if (typeof tpl !== 'string') continue;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(tpl)) !== null) params.add(m[1]);
  }
  return [...params].sort();
}

// ----------------------------------------------------------------------------
// Agent-input validation — catching bad requests from agents
// ----------------------------------------------------------------------------
//
// These middlewares handle the agent-to-server direction. They return the
// same feedback envelope so the agent can recover on the very next request.
//
// Common scenarios:
//   - agent sends `{"text": "..."}` when API wants `{title, body}` →  INVALID_FIELD
//   - agent sends `[1, 2, 3]` as a top-level body →                          INVALID_FIELD
//   - agent sends `text/plain` to a JSON endpoint →                          INVALID_FIELD
//   - agent sends POST to a GET-only route →                                 INVALID_FIELD (with suggestion.method)
//   - agent sends a 6MB body to a 100KB limit →                              PAYLOAD_TOO_LARGE

/**
 * Stricter version of `jsonParseErrorHandler`. Returns INVALID_FIELD
 * for non-object roots (arrays, primitives, null), and PAYLOAD_TOO_LARGE
 * for bodies over `maxBytes`. Replaces Express's `express.json()` body parser.
 */
export function strictJson({ maxBytes = '100kb' } = {}) {
  // strict:false (default) lets the parser accept null/array/primitive roots
  // so we can return *structured* INVALID_FIELD instead of a parser error.
  // The requireJsonObject middleware (mounted after this) then converts
  // non-object roots into structured feedback.
  return express.json({ limit: maxBytes, strict: false });
}

/**
 * Reject requests that don't have a JSON content-type. Returns INVALID_FIELD
 * so the agent can fix its headers and retry.
 */
export function requireJsonContentType(req, res, next) {
  const ct = (req.headers['content-type'] || '').toLowerCase();
  // GET/HEAD/DELETE usually have no body; skip the check.
  if (['GET', 'HEAD', 'DELETE'].includes(req.method)) return next();
  if (!ct.includes('application/json')) {
    return sendError(res, 415, 'INVALID_FIELD',
      'Content-Type must be application/json',
      {
        field: 'content-type',
        got: ct || null,
        reason: 'Content-Type header must include application/json',
        suggestedContentType: 'application/json',
        current: { contentType: ct || null },
      },
    );
  }
  next();
}

/**
 * Reject empty / non-object JSON bodies. Returns INVALID_FIELD for
 * `null`, arrays-as-root, primitives, and `{}` when `minFields` is set.
 */
export function requireJsonObject({ minFields = 0, requireBody = true, methods = ['POST', 'PUT', 'PATCH'] } = {}) {
  return (req, res, next) => {
    // Skip body validation for methods that don't typically carry a body.
    if (!methods.includes(req.method.toUpperCase())) return next();
    // express.json() sets req.body = {} for an empty body, so we check
    // for that case too. Without this, an agent that forgets the body
    // (or sends a stray Content-Type: application/json header) gets a
    // confusing "title is required" from enforceSchema instead of a
    // clear "body is required" from us.
    const isEmpty =
      req.body === undefined ||
      req.body === null ||
      (typeof req.body === 'object' && !Array.isArray(req.body) && Object.keys(req.body).length === 0);
    if (isEmpty) {
      if (requireBody) {
        return sendError(res, 400, 'MISSING_FIELD',
          'request body is required; expected a JSON object',
          { field: 'body', got: null, current: { body: null } },
        );
      }
      return next();
    }
    if (Array.isArray(req.body)) {
      return sendError(res, 400, 'INVALID_FIELD',
        `request body must be a JSON object, got array (length ${req.body.length})`,
        { field: 'body', got: 'array', reason: 'body must be a JSON object, not an array',
          current: { type: 'array', length: req.body.length } },
      );
    }
    if (typeof req.body !== 'object') {
      return sendError(res, 400, 'INVALID_FIELD',
        `request body must be a JSON object, got ${typeof req.body}`,
        { field: 'body', got: typeof req.body, reason: `body must be a JSON object, not ${typeof req.body}`,
          current: { type: typeof req.body } },
      );
    }
    const keys = Object.keys(req.body);
    if (minFields > 0 && keys.length < minFields) {
      return sendError(res, 400, 'INVALID_FIELD',
        `request body must have at least ${minFields} field(s); got ${keys.length}`,
        { field: 'body', got: keys.length, min: minFields, current: { fieldCount: keys.length, min: minFields } },
      );
    }
    next();
  };
}

/**
 * Method allowlist. If the agent uses the wrong HTTP method, return
 * INVALID_FIELD with a suggestion of which methods *are* allowed.
 */
export function requireMethod(...allowed) {
  const set = new Set(allowed.map(m => m.toUpperCase()));
  return (req, res, next) => {
    if (set.has(req.method)) return next();
    const allowedArr = [...set];
    return sendError(res, 405, 'INVALID_FIELD',
      `method ${req.method} not allowed; expected one of: ${allowedArr.join(', ')}`,
      {
        field: 'method',
        got: req.method,
        reason: `method must be one of: ${allowedArr.join(', ')}`,
        suggestedMethod: allowedArr[0],
        current: { method: req.method, allowed: allowedArr },
      },
    );
  };
}

/**
 * 404 fallback that returns a structured NOT_FOUND with the request's
 * full path, method, and a hint pointing the agent at the discovery endpoint.
 */
export function notFoundHandler({ discoveryPath = '/api/errors' } = {}) {
  return (req, res) => {
    sendError(res, 404, 'NOT_FOUND',
      `no route matches ${req.method} ${req.path}`,
      {
        resource: 'route',
        got: `${req.method} ${req.path}`,
        discovery: discoveryPath,
        current: { method: req.method, path: req.path },
      },
    );
  };
}

/**
 * Top-level error handler. Wrap with `app.use(errorEnvelope())` last.
 * Catches anything that escapes the route handlers and returns INTERNAL.
 */
export function errorEnvelope() {
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);
    // If the err already has a feedback envelope, prefer it.
    if (err && err.code && err.feedback) {
      return sendError(res, err.status || 500, err.code, err.message, err.feedback, err.opts || {});
    }
    sendError(res, 500, 'INTERNAL',
      'an internal error occurred; check server logs',
      { current: { errorName: err.name || 'Error' } },
    );
  };
}

export default {
  sendError,
  sendOk,
  jsonParseErrorHandler,
  errorsEndpoint,
  enforceSchema,
  strictJson,
  requireJsonContentType,
  requireJsonObject,
  requireMethod,
  notFoundHandler,
  errorEnvelope,
};
