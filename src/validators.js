/**
 * Example validators using failWithFeedback() and makeErrorWithFeedback()
 *
 * This file is scanned by `scripts/selftest.mjs` for any error code string
 * passed to a `fail()` or `makeError()` call, and the selftest asserts
 * that each code is registered in FEEDBACK_REGISTRY.
 *
 * In a real application, you would have one of these per resource
 * module (validators/notes.js, validators/users.js, etc.) and configure
 * the selftest to scan all of them.
 *
 * These validators demonstrate a small "notes/articles" application —
 * the kind of resource that exists in nearly every product. The same
 * patterns apply to tasks, tickets, posts, items, records, etc.
 */

import { failWithFeedback, makeErrorWithFeedback } from './agentic-feedback.js';

// ----------------------------------------------------------------------------
// Return-style validator: returns a {ok:false} value on failure.
// Use this when the calling code already has a `return value;` pattern.
// ----------------------------------------------------------------------------

export function validateCreateNote(body) {
  if (!body || typeof body !== 'object') {
    return failWithFeedback('MISSING_FIELD', 'request body required', {
      field: 'body',
      got: body === null ? 'null' : typeof body,
      current: { body: body === null ? null : Object.keys(body || {}) },
    });
  }
  if (!body.title || typeof body.title !== 'string') {
    return failWithFeedback('MISSING_FIELD', 'title is required', {
      field: 'title',
      got: body.title,
      current: { title: body.title },
    });
  }
  if (body.title.length > 200) {
    return failWithFeedback('INVALID_FIELD', 'title must be 200 chars or fewer', {
      field: 'title',
      reason: 'exceeds max length',
      got: body.title,
      current: { title: body.title, length: body.title.length },
    });
  }
  if (body.body && typeof body.body !== 'string') {
    return failWithFeedback('INVALID_FIELD', 'body must be a string', {
      field: 'body',
      reason: 'wrong type',
      got: typeof body.body,
      current: { body: typeof body.body },
    });
  }
  if (body.parentId && typeof body.parentId !== 'string') {
    return failWithFeedback('INVALID_FIELD', 'parentId must be a string', {
      field: 'parentId', got: body.parentId,
      current: { parentId: body.parentId },
    });
  }
  return { ok: true };
}

export function validateUpdateNote(id, body) {
  if (!id || typeof id !== 'string' || id.length < 1) {
    return failWithFeedback('MISSING_FIELD', 'id is required', {
      field: 'id', got: id,
    });
  }
  // Reuse the create-note validator (any field-validation rules apply)
  const v = validateCreateNote(body);
  if (v.ok === false) return v;
  return { ok: true, id, body };
}

// ----------------------------------------------------------------------------
// Throw-style validator: throws a tagged Error.
// Use this when the calling code is wrapped in try/catch.
// ----------------------------------------------------------------------------

export async function loadNoteOrThrow(id) {
  if (!id) {
    throw makeErrorWithFeedback('MISSING_FIELD', 'id is required', {
      field: 'id', got: id,
    });
  }
  const note = await db.findById(id);
  if (!note) {
    throw makeErrorWithFeedback('NOT_FOUND', `note ${id} not found`, {
      resource: 'note', got: id,
    });
  }
  return note;
}

export async function deleteNoteOrThrow(id) {
  const note = await loadNoteOrThrow(id);
  if (note.state === 'archived') {
    throw makeErrorWithFeedback('STATE_CONFLICT',
      `cannot delete archived note ${id}; it is permanently kept for history`,
      {
        resource: 'note',
        currentState: 'archived',
        requiredState: 'draft or published',
        got: id,
      });
  }
  return db.deleteById(id);
}

// ----------------------------------------------------------------------------
// Slug uniqueness validator — uses ALREADY_EXISTS with a computed suggestion.
// The framework's `suggestion` field tells the agent what value to try next.
// ----------------------------------------------------------------------------

export function ensureSlugIsUnique(slug) {
  const existing = db.findBySlug(slug);
  if (existing) {
    // Compute the lowest unused numeric suffix so the suggestion is
    // actually safe to use (welcome-2 might also be taken).
    let n = 2;
    let candidate = `${slug}-${n}`;
    while (db.findBySlug(candidate)) {
      n += 1;
      candidate = `${slug}-${n}`;
    }
    return failWithFeedback('ALREADY_EXISTS',
      `a note with slug "${slug}" already exists; try "${candidate}"`,
      {
        resource: 'note',
        got: slug,
        // Pass computed value + field as top-level params so the
        // ALREADY_EXISTS suggestion_template renders them. The
        // framework's buildFeedback() renders `suggestion` from the
        // registry template, not from a per-call override.
        value: candidate,
        field: 'slug',
      });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// State transition validator (content / document pattern).
// Allowed transitions: draft -> published, published -> archived,
// published -> draft (unpublish). No other transitions allowed.
// ----------------------------------------------------------------------------

export function validateStateTransition(currentState, targetState) {
  const allowed = {
    draft:     ['published'],
    published: ['archived', 'draft'],
    archived:  [],
  };
  const allowedStates = allowed[currentState] || [];
  if (!allowedStates.includes(targetState)) {
    return failWithFeedback('INVALID_STATE_TRANSITION',
      `cannot transition from ${currentState} to ${targetState}`,
      {
        resource: 'note',
        fromState: currentState,
        toState: targetState,
        allowedStates: allowedStates.join(', ') || '(none — terminal state)',
        current: { from: currentState, to: targetState, allowed: allowedStates },
      });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Publish-blocked validator — used when a note has missing required fields
// for publication (e.g. body, tags).
// ----------------------------------------------------------------------------

export function validateCanPublish(note) {
  if (!note.body || note.body.length < 10) {
    return failWithFeedback('PUBLISH_BLOCKED',
      `cannot publish note ${note.id}: body must be at least 10 characters`,
      {
        resource: 'note', resourceId: note.id,
        requirement: 'body.length >= 10',
        current: { bodyLength: (note.body || '').length, required: 10 },
      });
  }
  if (!note.tags || note.tags.length === 0) {
    return failWithFeedback('PUBLISH_BLOCKED',
      `cannot publish note ${note.id}: at least one tag is required`,
      {
        resource: 'note', resourceId: note.id,
        requirement: 'tags.length >= 1',
        current: { tagCount: (note.tags || []).length },
      });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Parent / child resource validator (e.g. a comment must reference a note).
// ----------------------------------------------------------------------------

export function validateParentExists(parentId, parentType) {
  if (!parentId) {
    return failWithFeedback('MISSING_PARENT',
      `${parentType} reference is required`,
      {
        field: 'parentId',
        parentType,
        got: parentId,
        current: { parentId },
      });
  }
  const parent = db.findByType(parentType, parentId);
  if (!parent) {
    return failWithFeedback('MISSING_PARENT',
      `${parentType} ${parentId} not found`,
      {
        field: 'parentId',
        parentType,
        got: parentId,
        current: { parentType, parentId },
      });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Batch / list operations.
// ----------------------------------------------------------------------------

export function validateBatchSize(items, maxBatchSize) {
  if (!Array.isArray(items)) {
    return failWithFeedback('INVALID_FIELD', 'batch must be an array', {
      field: 'items', got: typeof items, current: { type: typeof items },
    });
  }
  if (items.length === 0) {
    return failWithFeedback('BATCH_EMPTY', 'batch must contain at least 1 item', {
      field: 'items', got: 0, current: { length: 0 },
    });
  }
  if (items.length > maxBatchSize) {
    return failWithFeedback('BATCH_TOO_LARGE',
      `batch of ${items.length} exceeds max of ${maxBatchSize}`,
      {
        got: items.length,
        maxBatchSize,
        current: { length: items.length, max: maxBatchSize },
      });
  }
  return { ok: true };
}

export function validateAmount(field, value, { min = 0, max = Infinity } = {}) {
  if (typeof value !== 'number' || Number.isNaN(value)) {
    return failWithFeedback('INVALID_AMOUNT',
      `${field} must be a number`,
      { field, got: value, current: { value, type: typeof value } });
  }
  if (value < min) {
    return failWithFeedback('INVALID_AMOUNT',
      `${field} ${value} is below minimum ${min}`,
      { field, got: value, min, current: { value, min } });
  }
  if (value > max) {
    return failWithFeedback('INVALID_AMOUNT',
      `${field} ${value} exceeds maximum ${max}`,
      { field, got: value, max, current: { value, max } });
  }
  return { ok: true };
}

export function reportPartialBatchFailure(succeeded, failed) {
  return failWithFeedback('PARTIAL_BATCH_FAILURE',
    `${succeeded.length} of ${succeeded.length + failed.length} items succeeded`,
    {
      succeededCount: succeeded.length,
      failedCount: failed.length,
      totalCount: succeeded.length + failed.length,
      failures: failed.map(f => f.reason).join('; '),
      current: { succeeded, failed: failed.map(f => f.id) },
    });
}

// ----------------------------------------------------------------------------
// Identity / signed message / network validators.
// ----------------------------------------------------------------------------

export function validateOwnership(resource, actualOwner, signer) {
  if (actualOwner !== signer) {
    return failWithFeedback('WRONG_OWNER', `${resource} owned by ${actualOwner}, signed by ${signer}`, {
      resource, actualOwner, signer,
      current: { resource, actualOwner, signer },
    });
  }
  return { ok: true };
}

export function validateNetwork(address, detected, expected) {
  if (detected !== expected) {
    return failWithFeedback('WRONG_NETWORK', `address ${address} is on ${detected}, expected ${expected}`, {
      got: address, detected, expected,
      current: { address, detected, expected },
    });
  }
  return { ok: true };
}

export function validateMessageTimestamp(sent, now, windowSeconds) {
  if (Math.abs(now - sent) > windowSeconds) {
    return failWithFeedback('STALE_MESSAGE', `signed message outside ${windowSeconds}s window`, {
      sent, now, windowSeconds,
      current: { sent, now, windowSeconds },
    });
  }
  return { ok: true };
}

export function validateSignature(reason) {
  return failWithFeedback('BAD_SIGNATURE', `signature failed: ${reason}`, {
    reason,
    current: { reason },
  });
}

export function requireSignedProof(field) {
  return failWithFeedback('USE_SIGNED_PROOF', `signed proof required for ${field}`, {
    field, current: { field },
  });
}

// ----------------------------------------------------------------------------
// External / infrastructure failure helpers.
// ----------------------------------------------------------------------------

export function handleBroadcastFailure(network, reason, retryAfterS) {
  return failWithFeedback('BROADCAST_FAILED', `publish to ${network} failed: ${reason}`, {
    network, reason, retry_after_s: retryAfterS,
    current: { network, reason },
  });
}

export function handleUpstreamDown(service, reason, retryAfterS) {
  return failWithFeedback('UPSTREAM_UNAVAILABLE', `${service} unavailable: ${reason}`, {
    service, reason, retry_after_s: retryAfterS,
    current: { service, reason },
  });
}

// ----------------------------------------------------------------------------
// Resource state / concurrency helpers.
// ----------------------------------------------------------------------------

export function validateResourceLock(resource, resourceId, retryAfterS) {
  return failWithFeedback('RESOURCE_LOCKED', `${resource} ${resourceId} is locked`, {
    resource, resourceId, retry_after_s: retryAfterS,
    current: { resource, resourceId },
  });
}

export function validateOperationInProgress(resource, resourceId, startedAt, retryAfterS) {
  return failWithFeedback('OPERATION_IN_PROGRESS',
    `an operation on ${resource} ${resourceId} is in progress`,
    {
      resource, resourceId, startedAt, retry_after_s: retryAfterS,
      current: { resource, resourceId, startedAt },
    });
}

export function validateResourceFreshness(resource, expiredAt, now) {
  if (now > expiredAt) {
    return failWithFeedback('RESOURCE_EXPIRED', `${resource} expired at ${expiredAt}`, {
      resource, expiredAt, now,
      current: { resource, expiredAt, now },
    });
  }
  return { ok: true };
}

export function validateIdempotencyKey(idempotencyKey) {
  if (db.hasProcessedIdempotencyKey(idempotencyKey)) {
    return failWithFeedback('DUPLICATE_REQUEST', `idempotency key ${idempotencyKey} already processed`, {
      idempotencyKey, current: { idempotencyKey },
    });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Generic format / address / identifier validators.
// ----------------------------------------------------------------------------

export function validateAddressFormat(field, value, chain) {
  return failWithFeedback('INVALID_ADDRESS', `${field} is malformed for ${chain}`, {
    field, chain, got: value, current: { value, chain },
  });
}

export function validateIdentifierFormat(field, value, reason) {
  return failWithFeedback('INVALID_IDENTIFIER', `${field} has invalid format: ${reason}`, {
    field, reason, got: value, current: { value, reason },
  });
}

export function validateIdentifierTaken(field, value) {
  return failWithFeedback('IDENTIFIER_TAKEN', `${field} "${value}" is taken`, {
    field, got: value, current: { value },
  });
}

export function validateIdentifierLength(field, value, maxLength) {
  if (value.length > maxLength) {
    return failWithFeedback('IDENTIFIER_TOO_LONG', `${field} too long`, {
      field, length: value.length, maxLength,
      current: { value, length: value.length, maxLength },
    });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Auth / permission validators.
// ----------------------------------------------------------------------------

export function validatePermissions(actualRole, requiredRole) {
  if (actualRole !== requiredRole) {
    return failWithFeedback('INSUFFICIENT_PERMISSIONS', `role ${actualRole} insufficient`, {
      actualRole, requiredRole,
      current: { actualRole, requiredRole },
    });
  }
  return { ok: true };
}

// ----------------------------------------------------------------------------
// Infrastructure / payload / version helpers.
// ----------------------------------------------------------------------------

export function validatePayloadSize(size, max) {
  if (size > max) {
    return failWithFeedback('PAYLOAD_TOO_LARGE', `body of ${size} bytes exceeds ${max}`, {
      size, max, current: { size, max },
    });
  }
  return { ok: true };
}

export function validateApiVersion(sent, supported) {
  if (!supported.includes(sent)) {
    return failWithFeedback('UNSUPPORTED_VERSION', `version ${sent} not supported`, {
      sent, supported,
      current: { sent, supported },
    });
  }
  return { ok: true };
}

export function rateLimited(reason, retryAfterS) {
  return failWithFeedback('RATE_LIMITED', `rate-limited: ${reason}`, {
    reason, retry_after_s: retryAfterS,
    current: { reason },
  });
}
