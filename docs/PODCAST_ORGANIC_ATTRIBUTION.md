# Zero-paid-advertising campaign attribution

This upgrade labels first-party marketing referrals **without** adding tracking
vendors, pixels, new subscriptions, paid promotions, or new posting schedules.

## AI Edge newsletter
- The existing Thursday podcast CTA to the owned website receives
  utm_source=ai_edge, utm_medium=email and utm_campaign=podcast_thursday_preview.
- Tuesday featured-book URLs on the owned website receive corresponding campaign
  tags. External Amazon/KDP links remain unchanged.
- Existing campaign parameters are preserved; link fragments remain intact.

## Thursday Zernio podcast promotion
- Every Thursday Zernio post links to the canonical podcast webpage:
  https://jonathan-harris.online/podcast/ (with organic social UTMs).
- The post can still identify the verified published episode in its copy; its
  link destination remains the requested podcast webpage.
- No early claim that an upcoming episode is already released.
- The link correction does not change the Thursday posting time, account, cost,
  content model, creative requirements, audience, or platform distribution.

## Measurement and privacy

GA4 campaign attribution can use the standard UTMs, subject to actual tag,
consent and downstream reporting verification. The existing website event layer
also reads utm_campaign but does not separately expose all GA4 collection
details. Podcast downloads and Spotify plays are **not** proven by a click.
Confirm events reach the analytics destination before attributing performance.
Amazon sales require a separate genuine KDP royalty report.

Only allow-listed HTTPS URLs on jonathan-harris.online are tagged. External URLs
and supplied existing UTM parameters remain untouched. Never add paid ads.

## Production rollout

Deploy under existing CI/trusted admission. The newsletter attribution activates
on the next governed Thursday send. The Zernio podcast webpage destination is the required default. No other settings need changing.
