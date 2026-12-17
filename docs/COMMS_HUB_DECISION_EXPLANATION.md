# Comms Hub decision explanation

An administrator or reviewer can use
`GET /comms-hub/intelligence/conversations/:conversationId/decisions/:decisionId/explanation`
to inspect one exact decision. The intelligence ledger is required and remains
off by default. The route does not accept query fields, sends no message,
uses no model and is not cached. The read is audited without message or contact
content. Missing and unconfirmed storage results remain different.

An explanation only exists while one original action link and one live
conversation link still identify the decision; erasure or ambiguous links
make it unavailable. The response exposes bounded recorded features, policy
and parameter versions, recorded reason, attribution status and correction
count. It does not equate a recorded send with recipient delivery. Alternative
actions, gate receipts, applied lessons and reviewer verdict stay null when
not captured; the route never reconstructs them from the current policy.

No new table, provider, scheduler or mutation. Roll back the route through
the normal protected workflow or disable intelligence ledger collection. Check
the count of unavailable/404 requests and the freshness of the original evidence
before expanding the operator surface.
