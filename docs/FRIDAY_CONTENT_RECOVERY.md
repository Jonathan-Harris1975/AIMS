# Friday content recovery

Current timing reference for the single-day recovery described in the Ops and Blotato service notes. Use Europe/London time; MAST owns the existing triggers.

| Operation | First recovery allowance | Second recovery allowance |
| --- | --- | --- |
| Monday to Thursday AM | 15:45 | 18:00 |
| Friday AM (including weekend preparation) | 15:45 | 17:45 |
| Friday podcast | 17:00 | 18:00 |

These are bounded and same-day only. Recovery retains confirmed results and resumes only incomplete work; publication and billing guards still apply.

A provider render timeout does not authorise a replacement video. The second Friday backstop can make one additional status-only attempt for its exact scheduled Saturday or Sunday PM visual if it has a paid visual ID, timed out before any submission, and still matches Friday's target. This reuses the original visual and credit reservation. An explicit `BLOTATO_RENDER_RECONCILE_ATTEMPTS` value still controls the limit. Rendered QA and provider confirmation remain required.
