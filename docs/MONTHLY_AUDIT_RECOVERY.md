# Monthly audit recovery contract

MAST starts the first-Friday website and second-Friday Content Master audits through the existing authenticated monthly routes. Their scheduler idempotency keys select one canonical Europe/London month, independent of the scheduled hour.

On approved same-month catch-up slots (+1, +3, +8 and +13 days after the scheduled Friday), MAST calls `POST /audits/monthly/website/recover` or
`POST /audits/monthly/aims/recover`, using its slot key and the exact London month in `auditMonth`. A prior month's key, early slot or expired catch-up is refused.
An admitted call returns the stable `sessionId` and normal status route. A response of 202 only acknowledges admission to the state machine; poll for the final audit and the exact RAMS result.

A private R2 ETag ledger serializes monthly primary admission, one possible full attempt after terminal failure, and recovery of existing report or handoff state. An accepted or confirmed report is not replaced by a fresh paid run.
A valid retained complete PDF/HTML/JSON set allows the handoff to resume using the same audit session and stable RAMS idempotency key; a known RAMS run is polled, not redispatched. An incomplete report is not sent to RAMS.
Website Council finalisation can be retried once using intact source evidence. A stale but still running source audit is held for investigation rather than overwritten on elapsed time alone.
A successful final state requires real RAMS deployment evidence or RAMS's verified no-work result, not simply a generated report or an HTTP acceptance response.

The manual audit routes are unchanged. A same-month manual canonical website run with an available job can be adopted rather than duplicated. The deployment order is AIMS before activation of MAST's catch-up calls.
