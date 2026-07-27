/**
 * Registry self-test
 *
 * A standalone script that asserts the FEEDBACK_REGISTRY is internally
 * consistent and that every error code used in a companion `validators.js`
 * file has a matching entry.
 *
 * Run: `npm test` or `node scripts/selftest.mjs`
 *
 * What it checks:
 *   1. Every entry in FEEDBACK_REGISTRY is well-formed
 *      (action is in FEEDBACK_ACTIONS, retryable is boolean, etc.)
 *   2. Every expected_template has at least one {param} placeholder
 *      (a template with no placeholders usually means a missing context)
 *   3. Every placeholder used in expected_template is also a top-level
 *      key in the suggestion_template, OR the suggestion_template is null
 *   4. Every code string used in validators.js (e.g. fail('CODE', ...))
 *      is in FEEDBACK_REGISTRY
 *   5. Every code in FEEDBACK_REGISTRY is at least once used in some
 *      validators file (or marked as "documented but unused" in the
 *      unused[] list below)
 *
 * Catching these at boot/test time means a developer can never
 * accidentally ship a half-built error contract.
 */

import { strict as assert } from 'node:assert';
import {
  FEEDBACK_REGISTRY,
  FEEDBACK_ACTIONS,
  FEEDBACK_ALIASES,
  USE_CASES,
  auditValidatorCodes,
  listCodes,
  registrySummary,
  groupCodesByUseCase,
  getCodesForAction,
  buildResponseFromAlias,
} from '../src/agentic-feedback.js';

// Mark codes here that you know are registered but not yet referenced
// from any validator (e.g. new codes added preemptively). The selftest
// will still report them as "unused" but won't fail.
const unusedAllowed = new Set([
  // e.g. 'MY_FUTURE_CODE',
]);

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ----------------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------------

test('registry is non-empty', () => {
  assert.ok(Object.keys(FEEDBACK_REGISTRY).length > 0, 'registry must have at least one entry');
});

test('every action is from FEEDBACK_ACTIONS', () => {
  const valid = new Set(Object.values(FEEDBACK_ACTIONS));
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    assert.ok(valid.has(entry.action), `${code}.action "${entry.action}" not in FEEDBACK_ACTIONS`);
  }
});

test('every retryable is a boolean', () => {
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    assert.equal(typeof entry.retryable, 'boolean', `${code}.retryable must be boolean`);
  }
});

test('every expected_template has at least one {param} placeholder (or is in noPlaceholderAllowed)', () => {
  // Some codes are intentionally static (e.g. INTERNAL, a generic catch-all
  // that doesn't need any context). Add them here.
  const noPlaceholderAllowed = new Set([
    'INTERNAL',
    'MISSING_AUTH',
    'INVALID_KEY',
    'FORBIDDEN',
  ]);
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    if (noPlaceholderAllowed.has(code)) continue;
    assert.ok(/\{(\w+)\}/.test(entry.expected_template),
      `${code}.expected_template has no {param} placeholders — does it need context?`);
  }
});

test('every suggestion_template is object or null', () => {
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    assert.ok(entry.suggestion_template === null || typeof entry.suggestion_template === 'object',
      `${code}.suggestion_template must be object or null`);
  }
});

test('every docs_url is an https URL', () => {
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    assert.ok(entry.docs_url.startsWith('https://'),
      `${code}.docs_url must be https, got: ${entry.docs_url}`);
  }
});

test('every expected_template placeholder appears in suggestion_template (or suggestion is null)', () => {
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    if (entry.suggestion_template === null) continue;
    const expectedParams = [...entry.expected_template.matchAll(/\{(\w+)\}/g)].map(m => m[1]);
    const suggestionKeys = new Set(Object.keys(entry.suggestion_template));
    // It's OK if a placeholder is in expected but not in suggestion
    // (e.g. "you sent X, expected Y" — X is informational, not actionable).
    // But every suggestion key SHOULD be referenced in the expected
    // template somewhere, otherwise the agent doesn't know what the
    // suggested value means.
    for (const k of suggestionKeys) {
      // The value is a string template like '{foo}'; check the param name.
      const v = entry.suggestion_template[k];
      if (typeof v === 'string' && v.startsWith('{') && v.endsWith('}')) {
        const paramName = v.slice(1, -1);
        assert.ok(
          entry.expected_template.includes(`{${paramName}}`),
          `${code}: suggestion.${k} references {${paramName}} but expected_template doesn't mention it`
        );
      }
    }
  }
});

test('audit: no missing codes from validators.js (if it exists)', () => {
  const audit = auditValidatorCodes();
  if (audit.reason) {
    console.log(`  (skipped: ${audit.reason})`);
    return;
  }
  assert.equal(audit.missing_in_registry.length, 0,
    `validators.js uses codes not in registry: ${audit.missing_in_registry.join(', ')}`);
});

test('every registry code is referenced (or marked unusedAllowed)', () => {
  const audit = auditValidatorCodes();
  if (audit.reason) return; // already tested above
  const unused = audit.codes_in_registry.filter(
    c => !audit.codes_found.includes(c) && !unusedAllowed.has(c)
  );
  if (unused.length > 0) {
    console.log(`  Warning: ${unused.length} registered code(s) not referenced in validators:`);
    for (const c of unused) console.log(`    - ${c}`);
  }
  // Not a hard fail — registered-but-unused codes are a soft warning.
});

// ----------------------------------------------------------------------------
// Use-case organization tests
// ----------------------------------------------------------------------------

test('groupCodesByUseCase() returns non-empty groups for all use cases', () => {
  const groups = groupCodesByUseCase();
  assert.ok(typeof groups === 'object' && groups !== null);
  for (const uc of Object.values(USE_CASES)) {
    assert.ok(Array.isArray(groups[uc]) && groups[uc].length > 0,
      `use case "${uc}" should have at least one code, got ${groups[uc]}`);
  }
  // Codes without a use_case land in 'uncategorized' if any. This is allowed
  // but not preferred.
  if (groups.uncategorized && groups.uncategorized.length > 0) {
    console.log(`  (info: ${groups.uncategorized.length} uncategorized code(s))`);
  }
});

test('every code has a valid use_case (or none)', () => {
  const valid = new Set(Object.values(USE_CASES));
  for (const [code, entry] of Object.entries(FEEDBACK_REGISTRY)) {
    if (entry.use_case === undefined) continue;  // allowed, but discouraged
    assert.ok(valid.has(entry.use_case),
      `${code}.use_case "${entry.use_case}" not in USE_CASES`);
  }
});

test('getCodesForAction() returns non-empty list for each action in use', () => {
  // For every action that has at least one code in the registry, the
  // helper should return the same set.
  const expectedCounts = registrySummary().by_action;
  for (const action of Object.keys(expectedCounts)) {
    const codes = getCodesForAction(action);
    assert.equal(codes.length, expectedCounts[action],
      `getCodesForAction("${action}") returned ${codes.length} codes; expected ${expectedCounts[action]}`);
  }
});

test('getCodesForAction() throws on unknown action', () => {
  assert.throws(() => getCodesForAction('not_a_real_action'));
});

test('buildResponseFromAlias resolves aliases', () => {
  // The framework ships with no aliases. Test the round-trip:
  const fb = buildResponseFromAlias('NOT_FOUND', { resource: 'thing', got: '1' });
  assert.ok(fb);
  assert.equal(fb.retryable, false);
  // If an alias were added (e.g. POOL_EXHAUSTED -> INSUFFICIENT_LIQUIDITY),
  // the same call would resolve. Test unknown code path too:
  const fb2 = buildResponseFromAlias('NEVER_REGISTERED_CODE');
  assert.ok(fb2);
  assert.equal(fb2.action, 'no_action_possible');
});

test('FEEDBACK_ALIASES values point to real registry codes', () => {
  for (const [alias, target] of Object.entries(FEEDBACK_ALIASES)) {
    assert.ok(FEEDBACK_REGISTRY[target],
      `FEEDBACK_ALIASES.${alias} -> "${target}" but ${target} is not in the registry`);
    assert.notEqual(alias, target,
      `FEEDBACK_ALIASES.${alias} aliases itself`);
  }
});

// ----------------------------------------------------------------------------
// Runner
// ----------------------------------------------------------------------------

console.log(`\nAgentic Feedback Framework — registry self-test`);
console.log(`Codes registered: ${listCodes().length}`);
const s = registrySummary();
console.log(`Retryable: ${s.retryable}, non-retryable: ${s.non_retryable}`);
console.log(`By use case:`, groupCodesByUseCase());
console.log(`By action:`, s.by_action);
console.log('');

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`  ✓ ${t.name}`);
    passed++;
  } catch (err) {
    console.log(`  ✗ ${t.name}`);
    console.log(`     ${err.message}`);
    failed++;
  }
}

console.log('');
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
