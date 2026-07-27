#!/usr/bin/env python3
"""
Example agent client (Python) — parses feedback and retries automatically.

This is the client side of the framework: a small HTTP wrapper that
inspects the `feedback` envelope on every failed response and tries to
recover. It demonstrates the pattern an agent loop should follow when
interacting with any API that speaks the framework.

Run:
  1. Start the example server in another terminal:
         npm run example:server
  2. Run this client:
         python example/agent_client.py

The client covers the same 12 demos as the Node version (`agent-client.js`).
The Python standard library (`urllib`) is used so there are no extra
dependencies — drop in `requests` or `httpx` if your agent already uses them.
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional, Tuple

BASE = "http://localhost:3922"


# ---------------------------------------------------------------------------
# HTTP helper
# ---------------------------------------------------------------------------

class UnrecoverableError(Exception):
    """The agent cannot recover from this error on its own."""


def call(method: str, path: str, body: Optional[dict] = None,
         headers: Optional[dict] = None, raw: Optional[bytes] = None
         ) -> Tuple[int, dict]:
    """Send an HTTP request and return (status_code, parsed_json)."""
    url = f"{BASE}{path}"
    hdrs = {"content-type": "application/json"}
    if headers:
        hdrs.update(headers)
    if raw is not None:
        data = raw
    elif body is not None:
        data = json.dumps(body).encode()
    else:
        data = None
    req = urllib.request.Request(url, data=data, method=method, headers=hdrs)
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        text = e.read().decode()
        try:
            return e.code, json.loads(text)
        except Exception:
            return e.code, {"ok": False, "error": text, "code": "INTERNAL"}


# ---------------------------------------------------------------------------
# Recovery action handlers — one per action in the framework
# ---------------------------------------------------------------------------


def call_with_recovery(method: str, path: str, body: Optional[dict] = None,
                       headers: Optional[dict] = None, _depth: int = 0) -> dict:
    """
    Send a request; if the response is a framework error, look up the
    suggested action in the action table and try to recover.

    Raises UnrecoverableError if the action is one the agent can't
    execute on its own (e.g. reauthenticate, wait_for_user_action).
    Returns the successful response body.
    """
    MAX_DEPTH = 3  # Hard cap: prevents infinite loops when the suggestion
                   # is empty or doesn't actually advance the request.

    code, resp = call(method, path, body, headers=headers)
    if code < 400:
        return resp

    fb = resp.get("feedback") or {}
    action = fb.get("action")
    retryable = fb.get("retryable", False)
    print(f"  [agent] {resp.get('code')} ({action}) — {resp.get('error', '')[:80]}")

    # Respect the framework's retryable flag. If the server says
    # "don't retry", surface immediately rather than burn tokens.
    if retryable is False:
        raise UnrecoverableError(
            f"{resp.get('code')}: {fb.get('expected')} ({fb.get('docs_url')})"
        )

    # Bail if we're recursing too deep — protects against handlers that
    # merge an empty suggestion and re-issue the same request.
    if _depth >= MAX_DEPTH:
        raise UnrecoverableError(
            f"recovery exceeded {MAX_DEPTH} attempts on {action}: "
            f"{fb.get('expected')} ({fb.get('docs_url')})"
        )

    sug = fb.get("suggestion") or {}

    if action == "retry_with_suggestion":
        if not sug:
            raise UnrecoverableError(f"retry_with_suggestion but suggestion empty ({fb.get('docs_url')})")
        merged = (body or {}).copy()
        merged.update(sug)
        return call_with_recovery(method, path, merged, headers=headers, _depth=_depth + 1)

    if action == "wait_and_retry":
        delay = sug.get("retry_after_s") or 30
        delay = min(delay, 5)  # cap for the demo
        print(f"  [agent] wait_and_retry: sleeping {delay}s")
        time.sleep(delay)
        return call_with_recovery(method, path, body, headers=headers, _depth=_depth + 1)

    if action == "abort_or_retry":
        delay = sug.get("retry_after_s") or 30
        delay = min(delay, 5)
        print(f"  [agent] abort_or_retry: waiting {delay}s for in-progress op")
        time.sleep(delay)
        return call_with_recovery(method, path, body, headers=headers, _depth=_depth + 1)

    if action == "pick_different_value":
        # The server's suggestion should contain a replacement.
        replacement = sug.get("value")
        if replacement:
            field_name = sug.get("field") or "slug"
            merged = (body or {}).copy()
            merged[field_name] = replacement
            return call_with_recovery(method, path, merged, headers=headers, _depth=_depth + 1)
        raise UnrecoverableError("agent must ask its LLM to pick a different value")

    if action == "batch_smaller":
        max_n = sug.get("batchSize") or 50
        items = (body or {}).get("items") or []
        merged = (body or {}).copy()
        merged["items"] = items[: int(max_n)]
        return call_with_recovery(method, path, merged, headers=headers, _depth=_depth + 1)

    if action == "reauthenticate":
        raise UnrecoverableError(f"agent must reauthenticate — see {fb.get('docs_url')}")

    if action == "wait_for_user_action":
        raise UnrecoverableError(f"a human must take action — see {fb.get('docs_url')}")

    if action == "provide_missing_context":
        raise UnrecoverableError(f"agent must supply missing context — {fb.get('expected')}")

    if action in ("fix_input_format", "fix_address_format", "use_different_field"):
        if not sug:
            raise UnrecoverableError(
                f"{action} but suggestion empty — {fb.get('expected')} ({fb.get('docs_url')})"
            )
        merged = (body or {}).copy()
        merged.update(sug)
        return call_with_recovery(method, path, merged, headers=headers, _depth=_depth + 1)

    # Unrecoverable: report_bug, contact_operator, no_action_possible, anything unknown.
    raise UnrecoverableError(f"{fb.get('expected')} ({fb.get('docs_url')})")


# ---------------------------------------------------------------------------
# Introspection — discover the framework before talking to it
# ---------------------------------------------------------------------------

def introspect():
    """Read the registry once and return a summary."""
    code, body = call("GET", "/api/errors", body=None)
    summary = body.get("summary", {})
    by_action = summary.get("by_action", {})
    by_use_case = body.get("by_use_case", {})
    total_codes = summary.get("total", "?")
    total_actions = len(by_action)
    total_use_cases = len(by_use_case)
    print(f"  {total_codes} codes total, "
          f"{total_actions} actions, "
          f"{total_use_cases} use-case groups")
    return body


# ---------------------------------------------------------------------------
# Demos
# ---------------------------------------------------------------------------

def demo(label: str, fn):
    print(f"\n--- {label} ---")
    try:
        result = fn()
        if result is not None:
            print(f"  success: {json.dumps(result)[:200]}")
    except UnrecoverableError as e:
        print(f"  UnrecoverableError: {e}")


def main():
    print("--- Demo 0: introspect the registry ---")
    introspect()

    demo("Demo 1: missing field via enforceSchema (unrecoverable)",
         lambda: call_with_recovery("POST", "/api/notes", {}))

    demo("Demo 2: wrong-format slug (regex violation, unrecoverable)",
         lambda: call_with_recovery("POST", "/api/notes", {"title": "Test", "slug": "Has Spaces!"}))

    demo("Demo 3: duplicate slug (ALREADY_EXISTS) — agent auto-applies suggestion",
         lambda: call_with_recovery("POST", "/api/notes",
                                    {"title": "Welcome Again", "slug": "welcome"}))

    demo("Demo 4: invalid state transition (INVALID_STATE_TRANSITION, unrecoverable)",
         lambda: call_with_recovery("POST", "/api/notes/3/transition", {"toState": "draft"}))

    demo("Demo 5: publish blocked (PUBLISH_BLOCKED, unrecoverable)",
         lambda: call_with_recovery("POST", "/api/notes/2/transition", {"toState": "published"}))

    demo("Demo 6: missing parent (MISSING_PARENT)",
         lambda: call_with_recovery("POST", "/api/notes/9999/comments", {"text": "hi"}))

    demo("Demo 7: batch too large (BATCH_TOO_LARGE) — agent auto-shrinks",
         lambda: call_with_recovery("POST", "/api/notes/batch",
                                    {"items": [{"title": f"Note {i}"} for i in range(200)]}))

    demo("Demo 8: not found (NOT_FOUND, unrecoverable)",
         lambda: call_with_recovery("GET", "/api/notes/99999"))

    demo("Demo 9: MISSING_AUTH (reauth, unrecoverable)",
         lambda: call_with_recovery("GET", "/api/whoami"))

    demo("Demo 10: auth with the right key",
         lambda: call_with_recovery("GET", "/api/whoami", None,
                                   headers={"authorization": "Bearer demo-good-key"}))

    demo("Demo 11: wrong owner (WRONG_OWNER, unrecoverable)",
         lambda: call_with_recovery("POST", "/api/notes/1/transfer",
                                    {"newOwner": "carol", "signedBy": "bob"}))

    demo("Demo 12: discovery of unknown code (UNKNOWN_ERROR_CODE)",
         lambda: call_with_recovery("GET", "/api/errors?code=NONEXISTENT"))

    # ----- Agent-input demos (the agent-to-server direction) -----

    demo("Demo 13: agent sends array as body (INVALID_FIELD)",
         lambda: call_with_recovery("POST", "/api/notes", [1, 2, 3]))

    demo("Demo 14: agent sends primitive as body (INVALID_FIELD)",
         lambda: call_with_recovery("POST", "/api/echo", 42))

    demo("Demo 15: agent sends wrong content-type (415 INVALID_FIELD)",
         lambda: call_with_recovery("POST", "/api/notes", {"title": "x"},
                                   headers={"content-type": "text/plain"}))

    demo("Demo 16: agent hits unknown route (NOT_FOUND with discovery hint)",
         lambda: call_with_recovery("GET", "/api/nonexistent"))

    demo("Demo 17: agent uses wrong HTTP method (405 INVALID_FIELD)",
         lambda: call_with_recovery("GET", "/api/echo"))

    demo("Demo 18: agent sends 200KB body (413 PAYLOAD_TOO_LARGE)",
         lambda: call_with_recovery("POST", "/api/echo", {"message": "x" * (200 * 1024)}))


if __name__ == "__main__":
    main()
