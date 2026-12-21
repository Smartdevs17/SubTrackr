# iCal feed

SubTrackr exposes a calendar feed for a calendar connection:

```text
GET /api/v1/calendar/feed.ics/:connectionId
Accept: text/calendar
```

The response is RFC 5545 iCalendar content and uses these cache headers:

```text
Cache-Control: private, max-age=300, stale-while-revalidate=900
X-SubTrackr-Cache: MISS|HIT
```

Feeds are cached in memory for five minutes. Mutating calendar connection,
event, or sync operations invalidate the affected connection feed. A
`X-SubTrackr-Cache: MISS` response created the cache entry; `HIT` means the
entry was reused.

The mobile feature in `mobile/src/features/iCal_feed.ts` fetches and parses the
feed. Set `EXPO_PUBLIC_API_BASE_URL` to the API origin used by the app.
