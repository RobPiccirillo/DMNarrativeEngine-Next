import { API_BASE } from '../lib/apiBase';

interface Fence { releasedToken?: string; resumedToken?: string; revokedSessions?: string[]; resumeRequired?: boolean; serverBoot?: string; phase: 'open' | 'draining' | 'frozen'; epoch: number; token: string | null; required: string[]; acknowledged: string[] }
interface Session { id: string; fence: Fence; polling: boolean; drain?: Promise<void>; drainToken?: string | null; error?: unknown }
const sessions = new Map<string, Session>();
const registrations = new Map<string, Promise<void>>();
const pendingReleases = new Map<string, Map<string, { session: string; serverBoot?: string }>>();
const generationWork = new Map<string, Set<Promise<void>>>();
let hooks: { drain: (id: string) => Promise<void>; revoke: (id: string) => void } | undefined;
let timer: ReturnType<typeof setInterval> | undefined;

async function call<T>(id: string, action: string, body?: object): Promise<T> {
    const response = await fetch(`${API_BASE}/campaigns/${id}/authority/${action}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
    const value = await response.json();
    if (!response.ok) throw new Error(value.code ?? `campaign-fence-http-${response.status}`);
    return value;
}
async function releaseHostWork(id: string, session: Session, token: string, serverBoot?: string): Promise<void> {
    if(serverBoot && session.fence.serverBoot && serverBoot!==session.fence.serverBoot) return;
    try { await call(id, 'work/end', { session: session.id, token }); }
    catch(error) { const pending=pendingReleases.get(id) ?? new Map(); pending.set(token,{ session:session.id,serverBoot }); pendingReleases.set(id,pending); throw error; }
}
async function refresh(id: string, session: Session): Promise<void> {
    if (session.polling) return;
    session.polling = true;
    try {
        const next = await call<Fence>(id, 'freeze');
        session.fence = next.serverBoot && next.serverBoot !== session.fence.serverBoot
            ? await call<Fence>(id, 'session', { session: session.id }) : next;
        const pending=pendingReleases.get(id);
        for(const [token,work] of pending ?? []) {
            if(!work.serverBoot || work.serverBoot===session.fence.serverBoot) await call(id,'work/end',{ session:work.session,token });
            pending!.delete(token);
        }
        if(pending && !pending.size) pendingReleases.delete(id);
        if (session.fence.revokedSessions?.includes(session.id)) { hooks!.revoke(id); throw new Error('campaign-session-revoked'); }
        if (session.fence.resumeRequired) { hooks!.revoke(id); throw new Error('freeze-resume-required'); }
        if (session.fence.phase === 'draining' && session.fence.required.includes(session.id) && !session.fence.acknowledged.includes(session.id)) {
            if(session.drainToken!==session.fence.token) { session.drain=undefined; session.drainToken=session.fence.token; }
            hooks!.revoke(id);
            if (!session.drain) session.drain = (async () => {
                await hooks!.drain(id);
                session.fence = await call<Fence>(id, 'freeze/acknowledge', { session: session.id, token: session.fence.token, drained: true });
            })();
            await session.drain;
        }
        session.error = undefined;
    } catch (error) {
        if(error instanceof Error && error.message==='campaign-session-work-active') { session.drain=undefined; session.error=undefined; }
        else session.error = error;
    }
    finally { session.polling = false; }
}
/** Enabled at the application entry point; each renderer has a separate session. */
export function enableCampaignSessions(callbacks: NonNullable<typeof hooks>): void {
    hooks = callbacks;
    if (!timer) timer = setInterval(() => { for (const [id, session] of sessions) void refresh(id, session); }, 500);
}
export const campaignSessionsEnabled = (): boolean => hooks !== undefined;
export async function registerCampaignSession(id: string): Promise<void> {
    if (!hooks || sessions.has(id)) return;
    if (registrations.has(id)) return registrations.get(id);
    const registration = (async () => {
        const sessionId = crypto.randomUUID();
        const session: Session = { id: sessionId, fence: await call<Fence>(id, 'session', { session: sessionId }), polling: false };
        sessions.set(id, session);
        await refresh(id, session);
        if (session.error) throw session.error;
    })();
    registrations.set(id, registration);
    try { await registration; } finally { registrations.delete(id); }
}
export interface CampaignQueueAdmission { session: string; epoch: number }
export function captureCampaignQueueAdmission(id: string): CampaignQueueAdmission | undefined {
    if (!hooks) return undefined;
    const session = sessions.get(id);
    if (!session || session.error || session.fence.phase !== 'open') throw new Error('campaign-queue-closed');
    return { session: session.id, epoch: session.fence.epoch };
}
export function campaignSessionHeaders(id: string, queued?: CampaignQueueAdmission): Record<string, string> {
    if (!hooks) return {};
    const session = sessions.get(id);
    if (!session) throw new Error('campaign-session-required');
    if (session.error) throw session.error;
    if (session.fence.phase === 'frozen') throw new Error('campaign-frozen');
    const draining = session.fence.phase === 'draining';
    if (draining && (queued?.session !== session.id || queued.epoch !== session.fence.epoch - 1 || session.fence.acknowledged.includes(session.id))) throw new Error('campaign-draining');
    if (!draining && queued && (queued.session!==session.id || queued.epoch!==session.fence.epoch)) throw new Error('stale-campaign-writer');
    return { 'X-Campaign-Session': session.id, 'X-Campaign-Writer-Epoch': String(session.fence.epoch), ...(draining ? { 'X-Campaign-Freeze-Drain': session.fence.token! } : {}) };
}
export async function assertCampaignOpen(id: string): Promise<void> {
    if (!hooks) return;
    await registerCampaignSession(id);
    const session = sessions.get(id)!;
    await refresh(id, session);
    if (session.error) throw session.error;
    if (session.fence.phase !== 'open') throw new Error('campaign-frozen');
}
/** Explicit lifecycle action: every renderer drains through the normal hooks.
 * No renderer is acknowledged or revoked on another renderer's behalf. */
export async function prepareCampaignLifecycleFreeze(id: string, knownToken?: string): Promise<{ token: string; sessionId?: string }> {
    let fence=await call<Fence>(id,'freeze');
    if(knownToken && fence.token && fence.token!==knownToken && fence.resumedToken!==knownToken) throw new Error('campaign-freeze-fence-moved');
    if(fence.resumeRequired) fence=await call<Fence>(id,'freeze/resume',{ token:fence.token,expectedEpoch:fence.epoch });
    await registerCampaignSession(id);
    if(fence.phase==='open') fence=await call<Fence>(id,'freeze/prepare',{});
    const token=fence.token; if(!token) throw new Error('campaign-freeze-required');
    const session=sessions.get(id),deadline=Date.now()+30000;
    if(session?.error && !session.polling) { session.error=undefined; session.drain=undefined; }
    while(true) {
        if(session) { await refresh(id,session); if(session.error) throw session.error; }
        fence=await call<Fence>(id,'freeze');
        if(fence.token!==token || fence.resumeRequired || fence.phase==='open') throw new Error('campaign-freeze-fence-moved');
        if(fence.required.every(renderer=>fence.acknowledged.includes(renderer))) return { token,sessionId:session?.id };
        if(Date.now()>=deadline) throw new Error('campaign-drain-pending');
        await new Promise(resolve=>setTimeout(resolve,200));
    }
}
export function forgetCampaignSession(id: string, expectedSession?: string): void {
    const session=sessions.get(id); if(!session || !expectedSession || session.id!==expectedSession) return;
    try { hooks?.revoke(id); } finally { sessions.delete(id); registrations.delete(id); }
}
/** Hold host drain leases for both sides across asynchronous navigation/hydration. */
export async function runCampaignSwitch<T>(ids: (string | null)[], action: () => Promise<T>): Promise<T> {
    if (!hooks) return action();
    const releases: (() => Promise<unknown>)[] = [];
    let result!: T, failure: unknown, failed = false;
    try {
        for (const id of [...new Set(ids.filter((id): id is string => id !== null))].sort()) {
            await assertCampaignOpen(id);
            const session = sessions.get(id)!;
            const work = await call<{ token: string }>(id, 'work/begin', { session: session.id, epoch: session.fence.epoch, category: 'campaign-switch' });
            const serverBoot=session.fence.serverBoot;
            releases.push(() => releaseHostWork(id,session,work.token,serverBoot));
        }
        result = await action();
    } catch (error) { failed = true; failure = error; }
    const released = await Promise.allSettled(releases.reverse().map(end => end()));
    if (failed) throw failure;
    const releaseFailure = released.find(result => result.status === 'rejected');
    if (releaseFailure?.status === 'rejected') throw releaseFailure.reason;
    return result;
}
async function beginCampaignWork(id: string | null, category: 'generation' | 'optional-writer', expected?: CampaignQueueAdmission): Promise<() => Promise<void>> {
    if (!hooks) return async () => {};
    if (!id) throw new Error('campaign-generation-scope-required');
    await assertCampaignOpen(id);
    const session = sessions.get(id)!;
    if (expected && (expected.session !== session.id || expected.epoch !== session.fence.epoch)) throw new Error('stale-campaign-writer');
    const lease = await call<{ token: string }>(id, 'work/begin', { session: session.id, epoch: session.fence.epoch, category });
    const serverBoot=session.fence.serverBoot;
    let finish!: () => void;
    const work = new Promise<void>(resolve => { finish = resolve; }), active = generationWork.get(id) ?? new Set();
    generationWork.set(id, active); active.add(work);
    let ended = false;
    return async () => {
        if (ended) return;
        ended = true;
        try { await releaseHostWork(id,session,lease.token,serverBoot); }
        finally { active.delete(work); if (!active.size) generationWork.delete(id); finish(); }
    };
}
export function beginCampaignGeneration(id: string | null): Promise<() => Promise<void>> {
    return beginCampaignWork(id, 'generation');
}
/** Includes admitted optional work; host leases also fence work awaiting admission. */
export async function drainCampaignGenerations(id: string): Promise<void> {
    await Promise.all([...(generationWork.get(id) ?? [])]);
}
export function runCampaignGeneration<T>(id: string | null, action: () => Promise<T>): Promise<T> {
    if (!hooks) return action();
    return beginCampaignGeneration(id).then(async end => { try { return await action(); } finally { await end(); } });
}

/** Bind optional queued work to its scheduling epoch and keep the host drain lease until settlement. */
export function runCampaignOptionalWork<T>(id: string | null, action: (assertCurrent: () => void) => Promise<T>): Promise<T> {
    if (!hooks) return action(() => {});
    if (!id) return Promise.reject(new Error('campaign-optional-work-scope-required'));
    let expected: CampaignQueueAdmission;
    try { expected = captureCampaignQueueAdmission(id)!; }
    catch (error) { return Promise.reject(error); }
    return beginCampaignWork(id, 'optional-writer', expected).then(async end => {
        const assertCurrent = () => {
            const current = captureCampaignQueueAdmission(id)!;
            if (current.session !== expected.session || current.epoch !== expected.epoch) throw new Error('stale-campaign-writer');
        };
        try { assertCurrent(); return await action(assertCurrent); }
        finally { await end(); }
    });
}
