import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../../store/useAppStore', () => ({ useAppStore: { getState: () => ({ activeCampaignId: 'one' }) } }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it('rejects a background callback after an async yield when its campaign starts draining', async () => {
    vi.useFakeTimers(); let phase = 'open';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ phase, epoch: phase === 'open' ? 0 : 1, token: null, required: [], acknowledged: [] }) })));
    const session = await import('../../../../store/campaignSession');
    session.enableCampaignSessions({ drain: async () => {}, revoke: vi.fn() });
    await session.registerCampaignSession('one');
    const { makeGuarded, assertStillActive } = await import('../guarded');
    const write = vi.fn(), guarded = makeGuarded(write, 'one', 'optional update');
    expect(assertStillActive('one', 'before scan')).toBe(true);
    let release!: () => void;
    const pending = (async () => { await new Promise<void>(resolve => { release = resolve; }); guarded(); })();
    phase = 'draining'; await vi.advanceTimersByTimeAsync(500);
    release(); await expect(pending).rejects.toThrow('campaign-queue-closed');
    expect(write).not.toHaveBeenCalled();
    expect(() => assertStillActive('one', 'after scan')).toThrow('campaign-queue-closed');
});
