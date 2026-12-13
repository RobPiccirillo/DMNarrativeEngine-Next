# Renderer quiescence checkpoint

Package B remains incomplete. These checks establish specific admission/drain boundaries; they do not certify the complete manual/mod writer matrix or production cutover.

The application entry point registers independent renderer sessions. Freeze snapshots the registered sessions and increments the durable writer epoch. Each required renderer revokes its reactive subscriptions, waits for tracked generation/optional work and inference, flushes debounced saves, drains transport saves and acknowledges only after success. A failed drain does not acknowledge. Explicit pending-draft resolution remains on the legacy path; no automatic acceptance was added.

Generation, optional-writer and campaign-switch leases are tracked by the host. Seal waits for admitted work even if renderer acknowledgement arrives first. New work rejects during draining/frozen stages. Sinks recheck the durable fence after asynchronous work; old headers cannot authorize a later write. Only a registered, unacknowledged renderer may flush a previously queued save using the current drain token. Acceptance does not inherit that save permission.

Both `hydrateCampaign` and `setActiveCampaign` hold leases for source and target across navigation, including asynchronous reads, saves and draft loading. Frozen targets reject before the callback. A superseded navigation rejects before publishing its captured campaign state. Failure releases every acquired lease.

Fallback optional NPC/post-turn/timeskip work now uses an explicit campaign scope. Its lease spans queueing and execution. Queued callbacks retain the scheduling epoch and reject after freeze/cancel rotation, including when the renderer next observes an open campaign. Existing background update guards reject known draining/frozen state after an async yield. Acceptance preparation keeps its existing contained adapter and required-work settlement; it does not acquire a second acceptance implementation.

Evidence:

- `src/store/__tests__/campaignSession.test.ts`: two renderer sessions, failed drain, queued-save permission, source/target switch leases, frozen target, optional lease settlement and stale queued epoch.
- `src/services/turn/tracks/__tests__/freezeGuards.test.ts`: a background callback yields, freeze begins, and the callback rejects before mutation.
- `server/__tests__/phase4/freezeCapture.test.js`: admitted switch/generation drain, stale delayed physical sink, two acknowledgements, maintenance sink fencing, cancellation epoch rotation and final capture under the existing DATA_DIR lifetime lease.
- The 83-test affected track/acceptance/session run passed, including the actual queue integration test. The frontend build and scoped lint pass. Broad regression evidence is recorded separately in `validation.json`.

The extension dependency inventory retains 573 sites in 144 files. Existing call-site keys containing the entire queue expression were updated one-for-one for the added campaign argument; no dependency count or permission was widened. Phase 0/1L/2/3 baselines were not repinned.

Remaining work includes complete manual/map/mod writer coverage, renderer lifecycle recovery, typed refresh of unrecorded source saves and the public production freeze/cutover/recovery lifecycle. No real campaign was converted and no live smoke was run.
