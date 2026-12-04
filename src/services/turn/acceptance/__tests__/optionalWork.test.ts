import { afterEach, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => ({ execute: undefined as (() => Promise<void>) | undefined }));
vi.mock('../../../infrastructure/backgroundQueue', () => ({ backgroundQueue: {
    push: vi.fn((_label: string, work: () => Promise<void>) => new Promise<void>((resolve, reject) => {
        queue.execute = async () => { try { await work(); resolve(); } catch (error) { reject(error); } };
    })),
    pushModel: vi.fn(),
} }));
afterEach(() => { queue.execute = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); vi.resetModules(); });

it('binds the actual optional queue callback to its explicit campaign and scheduling epoch', async () => {
    vi.useFakeTimers(); let epoch = 0;
    const leases: string[] = [], ended: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        const action = url.split('/authority/')[1];
        if (action === 'work/begin') { leases.push(url); expect(JSON.parse(String(init?.body)).category).toBe('optional-writer'); }
        if (action === 'work/end') ended.push(url);
        return { ok: true, json: async () => action === 'work/begin' ? { token: 'optional-work' } : { phase: 'open', epoch, token: null, required: [], acknowledged: [] } };
    }));
    const session = await import('../../../../store/campaignSession');
    const { enqueueTurnEffect } = await import('../effectAdapter');
    session.enableCampaignSessions({ drain: async () => {}, revoke: vi.fn() });
    await session.registerCampaignSession('source');
    const mutate = vi.fn(async () => {}), pending = enqueueTurnEffect(undefined, 'optional scan', mutate, false, 'source');
    const rejected = expect(pending).rejects.toThrow('stale-campaign-writer');
    await vi.waitFor(() => expect(queue.execute).toBeTypeOf('function'));
    expect(leases).toHaveLength(1); expect(leases[0]).toContain('/campaigns/source/');
    epoch = 2; await session.assertCampaignOpen('source'); await queue.execute!(); await rejected;
    expect(mutate).not.toHaveBeenCalled(); expect(ended).toHaveLength(1);
});
