# On-time social publishing

Target fewer than 0.5% unsuccessful required slots in production. A slot is
the original London-calendar occurrence and its full set of configured
destinations. Use the original time converted to an offset-aware timestamp.
One late, missing, unverified or duplicate destination makes that slot
unsuccessful. Exclude future slots, controlled tests, and optional editorial
no-publish decisions; separately count exclusions. No receipt is not success.
A provider scheduling ID is not actual publication.

An AM Blotato slot at 10:30 has a 10:15 provider handoff cutoff. The existing
last backstop admits no later than 09:00 (exclusive). Once the script is ready,
a new paid visual must still fit the configured render poll, ten minutes of
finished-video QA and ten minutes of provider handoff margin before cutoff.
An approved retained visual is still reusable without a new render. Thursday's
Zernio podcast promotion remains at 18:30; the existing backup now ends at
17:20 with 55 minutes of production runway before the 18:15 cutoff. Production
does not silently move the original slot. Keep full QA, deduplication, credit
caps and Friday weekend preparation; do not replay historic misses.

Use the existing production coverage review to assemble the expected slots
and verified publication times/post IDs per destination. The pure
`assessSocialPublishingSlo` helper classifies that evidence without publishing,
remote writes or a new scheduler. Keep scheduled, on-time, late, missing or
unverified, and duplicate counts visible. For a diagnostic sample, report
observed counts and denominator rather than claiming a future risk guarantee.
For illustration, 598 independent failure-free observations are needed for
a one-sided 95% zero-failure upper bound below 0.5%; shared accounts and
provider outages correlate outcomes, so this alone does not establish the
system's future risk. Use a representative production window including AM,
PM, weekday, weekend, and recovery cases.
