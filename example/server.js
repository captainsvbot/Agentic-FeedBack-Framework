/**
 * Example Express app using the Agentic Feedback Framework.
 *
 * Run:  npm run example:server
 * Then: curl http://localhost:3922/api/errors
 *       curl -X POST http://localhost:3922/api/notes -H 'content-type: application/json' -d '{}'
 *
 * The example models a generic "notes / articles" application — the kind
 * of resource that exists in nearly every product (notes, tasks, tickets,
 * posts, items, records). It demonstrates the same error patterns that
 * any API will trip over: required fields, slug conflicts, state
 * transitions, ownership, permissions, rate limits, batch limits, and
 * the introspection endpoint. No financial / trading / blockchain
 * terminology.
 *
 * Demonstrates:
 *   - sendError / sendOk for symmetric responses
 *   - jsonParseErrorHandler for bad-JSON requests
 *   - errorsEndpoint for agent introspection
 *   - enforceSchema middleware for body preflight validation
 *   - failWithFeedback (return-style) and makeErrorWithFeedback (throw-style)
 *   - Codes from every use case: generic, auth, identity, resource, bulk, content, external
 */

import express from 'express';
import {
  sendError, sendOk, jsonParseErrorHandler, errorsEndpoint, enforceSchema,
  strictJson, requireJsonContentType, requireJsonObject, requireMethod,
  notFoundHandler, errorEnvelope,
} from '../src/express-feedback.js';
import {
  validateCreateNote, validateUpdateNote, ensureSlugIsUnique,
  loadNoteOrThrow, deleteNoteOrThrow,
  validateStateTransition, validateCanPublish, validateParentExists,
  validateBatchSize, validateAmount, reportPartialBatchFailure,
  validateOwnership, validateNetwork, validateMessageTimestamp, validateSignature,
  validatePermissions, validatePayloadSize, validateApiVersion,
  validateIdentifierFormat, validateIdentifierLength,
  rateLimited, handleBroadcastFailure, handleUpstreamDown,
  validateResourceLock, validateIdempotencyKey, validateOperationInProgress,
} from '../src/validators.js';

// In-memory "database" for the example. Replace with your real storage.
const db = {
  notes: new Map(),
  nextId: 1,
  users: new Map([
    ['alice',   { id: 'alice',   role: 'admin' }],
    ['bob',     { id: 'bob',     role: 'editor' }],
    ['carol',   { id: 'carol',   role: 'viewer' }],
  ]),
  findById(id) { return this.notes.get(id); },
  findBySlug(slug) { for (const n of this.notes.values()) if (n.slug === slug) return n; return null; },
  findByType(type, id) {
    if (type === 'note') return this.notes.get(id);
    return null;
  },
  insert(note) { const id = String(this.nextId++); const stored = { id, state: 'draft', tags: [], ...note }; this.notes.set(id, stored); return stored; },
  update(id, patch) { const n = this.notes.get(id); if (!n) return null; Object.assign(n, patch); return n; },
  delete(id) { return this.notes.delete(id); },
  hasProcessedIdempotencyKey(k) { return this.idempotencyKeys.has(k); },
  markIdempotencyKey(k) { this.idempotencyKeys.add(k); },
  idempotencyKeys: new Set(),
};
globalThis.db = db;

// Pre-populate with a couple of notes.
db.insert({ slug: 'welcome', title: 'Welcome', body: 'Welcome to the notes app — this is a sample note.', tags: ['intro'], owner: 'alice', state: 'published' });
db.insert({ slug: 'draft-1', title: 'Draft', body: 'In progress...', tags: [], owner: 'bob', state: 'draft' });
db.insert({ slug: 'archived-1', title: 'Old', body: 'Archived content.', tags: ['old'], owner: 'alice', state: 'archived' });

// ----------------------------------------------------------------------------
// App
// ----------------------------------------------------------------------------

const app = express();

// Agent-input safety: catch bad request bodies before any route runs.
// 1. Parse JSON with a 100KB limit → rejects oversize bodies with PAYLOAD_TOO_LARGE.
// 2. requireJsonContentType → 415 if the agent forgets application/json.
// 3. requireJsonObject → 400 if the body is null, an array, or a primitive.
app.use(strictJson({ maxBytes: '100kb' }));
app.use(jsonParseErrorHandler);
app.use(requireJsonContentType);
app.use(requireJsonObject({ minFields: 0 }));

// Discovery: agents can hit this to learn the full error space and the
// actions they can take to recover.
app.get('/api/errors', errorsEndpoint({ docsBase: 'https://example.com/errors' }));

// ----------------------------------------------------------------------------
// Routes — auth (MISSING_AUTH / INVALID_KEY / FORBIDDEN / INSUFFICIENT_PERMISSIONS)
// ----------------------------------------------------------------------------

// Lightweight auth middleware — expects `Authorization: Bearer <key>`.
// If missing/invalid, returns the appropriate auth code.
function requireAuth(req, res, next) {
  const header = req.header('authorization') || '';
  if (!header) {
    return sendError(res, 401, 'MISSING_AUTH',
      'Authorization header required',
      { field: 'authorization', current: { provided: false } });
  }
  if (!header.startsWith('Bearer ')) {
    return sendError(res, 401, 'INVALID_KEY',
      'Authorization header must use the Bearer scheme',
      { field: 'authorization', current: { scheme: header.split(' ')[0] } });
  }
  const key = header.slice('Bearer '.length);
  if (key !== 'demo-good-key') {
    return sendError(res, 401, 'INVALID_KEY',
      'API key is invalid or expired',
      { current: { keyLength: key.length } });
  }
  next();
}

// Structured error envelope — replaces Express's default HTML/text 500
// with the framework's INTERNAL response so agents can recover.
app.use(errorEnvelope());

// Protected route — exercises MISSING_AUTH and INVALID_KEY.
app.get('/api/whoami', requireAuth, (req, res) => {
  sendOk(res, { authenticated: true });
});

// ----------------------------------------------------------------------------
// Routes — notes (CRUD with enforceSchema)
// ----------------------------------------------------------------------------

// List notes.
app.get('/api/notes', (req, res) => {
  sendOk(res, { notes: [...db.notes.values()] });
});

// Get one note.
app.get('/api/notes/:id', (req, res) => {
  const note = db.findById(req.params.id);
  if (!note) {
    return sendError(res, 404, 'NOT_FOUND', `note ${req.params.id} not found`, {
      resource: 'note',
      got: req.params.id,
    });
  }
  sendOk(res, { note });
});

// Create a note — uses enforceSchema for body preflight, then
// failWithFeedback-style validators for semantic checks.
app.post('/api/notes', enforceSchema({
  type: 'object',
  fields: {
    title:    { type: 'string', required: true, minLength: 1, maxLength: 200 },
    body:     { type: 'string', required: false, maxLength: 50_000 },
    slug:     { type: 'string', required: false, pattern: '^[a-z0-9-]+$' },
    parentId: { type: 'string', required: false },
    tags:     { type: 'array',  required: false, items: { type: 'string', minLength: 1, maxLength: 30 } },
  },
}), (req, res) => {
  // 1. enforceSchema already validated types, lengths, regex, item shapes.
  // 2. Semantic checks: required fields, format, uniqueness.
  const v = validateCreateNote(req.body);
  if (v && v.ok === false) {
    return sendError(res, 400, v.code, v.message, v.feedback_params);
  }
  // If a parentId is given, the parent must exist.
  if (req.body.parentId) {
    const p = validateParentExists(req.body.parentId, 'note');
    if (p && p.ok === false) {
      return sendError(res, 400, p.code, p.message, p.feedback_params);
    }
  }
  // Slug uniqueness — returns ALREADY_EXISTS with a suggestion to try {slug}-2.
  if (req.body.slug) {
    const u = ensureSlugIsUnique(req.body.slug);
    if (u && u.ok === false) {
      return sendError(res, 409, u.code, u.message, u.feedback_params);
    }
  }
  const note = db.insert(req.body);
  sendOk(res, { note }, 201);
});

// Update a note.
app.put('/api/notes/:id', enforceSchema({
  type: 'object',
  fields: {
    title: { type: 'string', required: false, minLength: 1, maxLength: 200 },
    body:  { type: 'string', required: false, maxLength: 50_000 },
    tags:  { type: 'array',  required: false, items: { type: 'string', minLength: 1, maxLength: 30 } },
  },
}), (req, res) => {
  const v = validateUpdateNote(req.params.id, req.body);
  if (v && v.ok === false) {
    return sendError(res, 400, v.code, v.message, v.feedback_params);
  }
  const note = db.update(req.params.id, req.body);
  if (!note) {
    return sendError(res, 404, 'NOT_FOUND', `note ${req.params.id} not found`, {
      resource: 'note', got: req.params.id,
    });
  }
  sendOk(res, { note });
});

// Delete — throw-style validator. Demonstrates STATE_CONFLICT on archived.
app.delete('/api/notes/:id', async (req, res) => {
  try {
    await deleteNoteOrThrow(req.params.id);
    sendOk(res, { deleted: req.params.id });
  } catch (err) {
    const status = err.code === 'NOT_FOUND' ? 404
                 : err.code === 'STATE_CONFLICT' ? 409
                 : 400;
    return sendError(res, status, err.code || 'INTERNAL', err.message,
      err.feedback?.current || {});
  }
});

// ----------------------------------------------------------------------------
// Routes — state transitions (publish / archive / unpublish)
// ----------------------------------------------------------------------------

// Transition a note to a new state. Demonstrates INVALID_STATE_TRANSITION
// and PUBLISH_BLOCKED.
app.post('/api/notes/:id/transition', enforceSchema({
  type: 'object',
  fields: {
    toState: { type: 'string', required: true, enum: ['draft', 'published', 'archived'] },
  },
}), async (req, res) => {
  try {
    const note = await loadNoteOrThrow(req.params.id);
    const t = validateStateTransition(note.state, req.body.toState);
    if (t && t.ok === false) {
      return sendError(res, 400, t.code, t.message, t.feedback_params);
    }
    // Special rule: publishing requires a non-trivial body + tags.
    if (req.body.toState === 'published') {
      const p = validateCanPublish(note);
      if (p && p.ok === false) {
        return sendError(res, 400, p.code, p.message, p.feedback_params);
      }
    }
    db.update(req.params.id, { state: req.body.toState });
    sendOk(res, { id: req.params.id, from: note.state, to: req.body.toState });
  } catch (err) {
    const status = err.code === 'NOT_FOUND' ? 404 : 400;
    return sendError(res, status, err.code || 'INTERNAL', err.message,
      err.feedback?.current || {});
  }
});

// ----------------------------------------------------------------------------
// Routes — comments (nested resource, demonstrates MISSING_PARENT)
// ----------------------------------------------------------------------------

// Add a comment to a note. Demonstrates MISSING_PARENT and rate limiting.
app.post('/api/notes/:id/comments', enforceSchema({
  type: 'object',
  fields: {
    text: { type: 'string', required: true, minLength: 1, maxLength: 1000 },
  },
}), (req, res) => {
  // Parent must exist.
  const p = validateParentExists(req.params.id, 'note');
  if (p && p.ok === false) {
    return sendError(res, 404, p.code, p.message, p.feedback_params);
  }
  // Simulated rate limit: every 3rd call is rate-limited.
  if (Math.random() < 0.3) {
    const rl = rateLimited('comment rate exceeded', 60);
    return sendError(res, 429, rl.code, rl.message, rl.feedback_params);
  }
  sendOk(res, { id: req.params.id, comment: req.body.text, status: 'pending' });
});

// ----------------------------------------------------------------------------
// Routes — batch (BATCH_TOO_LARGE / BATCH_EMPTY / PARTIAL_BATCH_FAILURE)
// ----------------------------------------------------------------------------

// Create many notes at once. Demonstrates batch validation.
app.post('/api/notes/batch', enforceSchema({
  type: 'object',
  fields: {
    items: { type: 'array', required: true, items: { type: 'object' } },
  },
}), (req, res) => {
  const b = validateBatchSize(req.body.items, 50);
  if (b && b.ok === false) {
    return sendError(res, 400, b.code, b.message, b.feedback_params);
  }
  const succeeded = [];
  const failed = [];
  for (const item of req.body.items) {
    if (!item.title) {
      failed.push({ id: '?', reason: 'missing title' });
      continue;
    }
    const v = validateCreateNote(item);
    if (v && v.ok === false) {
      failed.push({ id: '?', reason: v.message });
      continue;
    }
    succeeded.push(db.insert(item));
  }
  if (failed.length > 0 && succeeded.length > 0) {
    const r = reportPartialBatchFailure(succeeded, failed);
    return sendError(res, 207, r.code, r.message, r.feedback_params);
  }
  if (failed.length > 0) {
    return sendError(res, 400, 'INVALID_FIELD',
      `all ${failed.length} items failed validation`,
      { current: { failures: failed.map(f => f.reason) } });
  }
  sendOk(res, { created: succeeded });
});

// ----------------------------------------------------------------------------
// Routes — ownership / permissions / message verification
// ----------------------------------------------------------------------------

// Move a note to a new owner. Demonstrates WRONG_OWNER and INSUFFICIENT_PERMISSIONS.
app.post('/api/notes/:id/transfer', enforceSchema({
  type: 'object',
  fields: {
    newOwner:  { type: 'string', required: true },
    signedBy:  { type: 'string', required: true },
  },
}), (req, res) => {
  const note = db.findById(req.params.id);
  if (!note) {
    return sendError(res, 404, 'NOT_FOUND', `note ${req.params.id} not found`, {
      resource: 'note', got: req.params.id,
    });
  }
  // Only the current owner can transfer.
  const o = validateOwnership('note', note.owner, req.body.signedBy);
  if (o && o.ok === false) {
    return sendError(res, 403, o.code, o.message, o.feedback_params);
  }
  // New owner must be a known user.
  if (!db.users.has(req.body.newOwner)) {
    return sendError(res, 400, 'INVALID_FIELD', `unknown user ${req.body.newOwner}`, {
      field: 'newOwner', got: req.body.newOwner,
      current: { newOwner: req.body.newOwner },
    });
  }
  db.update(req.params.id, { owner: req.body.newOwner });
  sendOk(res, { id: req.params.id, newOwner: req.body.newOwner });
});

// Admin endpoint — demonstrates FORBIDDEN vs INSUFFICIENT_PERMISSIONS.
// FORBIDDEN: wrong identity class entirely.
// INSUFFICIENT_PERMISSIONS: right identity class, wrong role.
app.post('/api/admin/promote', enforceSchema({
  type: 'object',
  fields: {
    targetUser: { type: 'string', required: true },
    newRole:    { type: 'string', required: true, enum: ['viewer', 'editor', 'admin'] },
  },
}), (req, res) => {
  const identity = req.header('x-identity') || 'anonymous';
  const role = req.header('x-role') || 'viewer';
  if (identity === 'guest') {
    return sendError(res, 403, 'FORBIDDEN',
      'guest identity class cannot access admin endpoints',
      { resource: '/api/admin/promote', current: { identity } });
  }
  const p = validatePermissions(role, 'admin');
  if (p && p.ok === false) {
    return sendError(res, 403, p.code, p.message, p.feedback_params);
  }
  sendOk(res, { promoted: req.body.targetUser, to: req.body.newRole });
});

// Verify a signed message. Demonstrates STALE_MESSAGE and BAD_SIGNATURE.
app.post('/api/message/verify', enforceSchema({
  type: 'object',
  fields: {
    message:    { type: 'string', required: true, minLength: 1 },
    signature:  { type: 'string', required: true },
    signerAddr: { type: 'string', required: true },
  },
}), (req, res) => {
  const sent = Number(req.header('x-timestamp') || 0);
  const now = Date.now();
  const ts = validateMessageTimestamp(sent, now, 300);
  if (ts && ts.ok === false) {
    return sendError(res, 400, ts.code, ts.message, ts.feedback_params);
  }
  // Simulate signature check: always reject for the demo
  return sendError(res, 400, 'BAD_SIGNATURE', 'signature failed: demo always rejects', {
    reason: 'demo_reject', current: { reason: 'demo_reject' },
  });
});

// ----------------------------------------------------------------------------
// Routes — versioning + resource state
// ----------------------------------------------------------------------------

// Versioned API ping. Demonstrates UNSUPPORTED_VERSION.
app.get('/api/v1/ping', (req, res) => {
  const sent = req.header('x-api-version') || '';
  const v = validateApiVersion(sent, ['1.0', '1.1', '2.0']);
  if (v && v.ok === false) {
    return sendError(res, 400, v.code, v.message, v.feedback_params);
  }
  sendOk(res, { pong: true, version: sent });
});

// Lock / unlock a note. Demonstrates RESOURCE_LOCKED and OPERATION_IN_PROGRESS.
app.post('/api/notes/:id/lock', (req, res) => {
  const note = db.findById(req.params.id);
  if (!note) {
    return sendError(res, 404, 'NOT_FOUND', `note ${req.params.id} not found`, {
      resource: 'note', got: req.params.id,
    });
  }
  if (note.locked) {
    // There's already a lock — agent must wait or abort.
    const startedAt = note.lockedAt || Date.now();
    const op = validateOperationInProgress('note', req.params.id, startedAt, 30);
    return sendError(res, 409, op.code, op.message, op.feedback_params);
  }
  db.update(req.params.id, { locked: true, lockedAt: Date.now() });
  sendOk(res, { id: req.params.id, locked: true });
});

// ----------------------------------------------------------------------------
// Routes — demonstrating agent-to-server input validation
// ----------------------------------------------------------------------------

// Strict method allowlist — POST only. A GET to this route gets a structured
// INVALID_FIELD with suggestion.method = 'POST'. We use `app.all` so the
// method check fires for every method, not just the one Express matches.
app.all('/api/echo', requireMethod('POST'), enforceSchema({
  type: 'object',
  fields: {
    message: { type: 'string', required: true, minLength: 1, maxLength: 500 },
  },
}), (req, res) => {
  sendOk(res, { echoed: req.body.message });
});

// Search endpoint with strict method allowlist (GET only). app.all means
// POST to /api/search returns INVALID_FIELD with suggestion.method = 'GET'.
app.all('/api/search', requireMethod('GET'), (req, res) => {
  const q = (req.query.q || '').toString();
  if (!q) {
    return sendError(res, 400, 'MISSING_FIELD', 'query parameter `q` is required', {
      field: 'q', got: null, current: { q: null },
    });
  }
  sendOk(res, { query: q, results: [] });
});

// ----------------------------------------------------------------------------
// 404 fallback — last middleware. Returns structured NOT_FOUND with a hint
// pointing the agent at the discovery endpoint.
// ----------------------------------------------------------------------------
app.use(notFoundHandler({ discoveryPath: '/api/errors' }));

// ----------------------------------------------------------------------------
// Listen
// ----------------------------------------------------------------------------

const PORT = process.env.PORT || 3922;
app.listen(PORT, () => {
  console.log(`Agentic Feedback example server listening on http://localhost:${PORT}`);
  console.log(`Discovery:    curl http://localhost:${PORT}/api/errors`);
  console.log(`By use case:  curl 'http://localhost:${PORT}/api/errors?use_case=content'`);
  console.log(`By action:    curl 'http://localhost:${PORT}/api/errors?action=batch_smaller'`);
  console.log(`By code:      curl 'http://localhost:${PORT}/api/errors?code=INVALID_STATE_TRANSITION'`);
  console.log('');
  console.log(`Try:          curl -X POST http://localhost:${PORT}/api/notes -H 'content-type: application/json' -d '{}'`);
});
