import { afterEach, expect, it, vi } from 'vitest';
import { validateOptionalCoreProposal, validateOptionalNpcCoreProposal, validateOptionalPresenceProposal, validateOptionalPlayerProposal } from '../optionalCoreProposal';
import { profileScanTrack } from '../../tracks/postCommit/profileScanTrack';
import { inventoryScanTrack } from '../../tracks/postCommit/inventoryScanTrack';
import { pcDriftTrack } from '../../tracks/postCommit/pcDriftTrack';
import type { PostCommitTrackContext } from '../../tracks/types';
import { DEFAULT_CHARACTER_PROFILE } from '../../../../types';

vi.mock('../../../characterProfileParser', () => ({ scanCharacterProfile: vi.fn() }));
vi.mock('../../../inventoryParser', () => ({ scanInventory: vi.fn() }));
vi.mock('../../tracks/guarded', () => ({ assertStillActive: () => true }));
afterEach(() => vi.clearAllMocks());

async function fixture() {
    const profile = { ...DEFAULT_CHARACTER_PROFILE, name: 'Player', hp: { current: 10, max: 10 } };
    const items = [{ id: 'coin', name: 'Coin', qty: 2, category: 'currency' as const, notes: 'Known note' }];
    const context = { characterProfileData: profile, inventoryItems: items } as Parameters<typeof validateOptionalCoreProposal>[0];
    const pending: Promise<unknown>[] = [], rejected: string[] = [], write = vi.fn();
    const ctx = { activeCampaignId: 'source', profileData: profile, inventoryItems: items, guardedUpdateContext: write,
        guardedSetCharacterProfileData: write, guardedSetInventoryItems: write,
        effects: { validateOptionalProposal: (kind, value) => validateOptionalCoreProposal(context, kind, value),
            enqueue: (_label, work) => { const job = work().catch((error: Error) => { rejected.push(error.message); }); pending.push(job); return job; } },
    } as unknown as PostCommitTrackContext;
    return { ctx, profile, items, write, rejected, settle: () => Promise.all(pending) };
}

it('dismisses optional model health/name proposals before either first-party profile write', async () => {
    const { scanCharacterProfile } = await import('../../../characterProfileParser');
    for (const patch of [{ hp: { current: 8, max: 10 } }, { name: 'Different identity' }]) {
        const f = await fixture(); vi.mocked(scanCharacterProfile).mockResolvedValue({ ...f.profile, ...patch });
        await profileScanTrack.run(f.ctx); await f.settle();
        expect(f.rejected).toEqual(['optional-profile-proposal-requires-confirmation']); expect(f.write).not.toHaveBeenCalled();
    }
});

it('dismisses an unconfirmed optional inventory change but permits unswitched notes', async () => {
    const { scanInventory } = await import('../../../inventoryParser');
    const f = await fixture(); vi.mocked(scanInventory).mockResolvedValue([{ ...f.items[0], qty: 3 }]);
    await inventoryScanTrack.run(f.ctx); await f.settle();
    expect(f.rejected).toEqual(['optional-inventory-proposal-requires-confirmation']); expect(f.write).not.toHaveBeenCalled();
    const notes = await fixture(); vi.mocked(scanInventory).mockResolvedValue([{ ...notes.items[0], notes: 'New noncore note' }]);
    await inventoryScanTrack.run(notes.ctx); await notes.settle(); expect(notes.rejected).toEqual([]); expect(notes.write).toHaveBeenCalledTimes(2);
});

it('permits an optional update containing only unswitched profile fields', async () => {
    const { scanCharacterProfile } = await import('../../../characterProfileParser');
    const f = await fixture(); vi.mocked(scanCharacterProfile).mockResolvedValue({ ...f.profile, race: 'Elf' });
    await profileScanTrack.run(f.ctx); await f.settle(); expect(f.rejected).toEqual([]); expect(f.write).toHaveBeenCalledTimes(2);
});

it('requires confirmation for model NPC identity/control/condition and presence changes', () => {
    const npc = { id: 'keeper', name: 'Keeper', aliases: '', condition: 'healthy', isPC: false } as Parameters<typeof validateOptionalNpcCoreProposal>[0];
    for (const patch of [{ id: 'other' }, { name: 'Other' }, { aliases: 'New alias' }, { condition: 'wounded' as const }, { isPC: true }]) {
        expect(() => validateOptionalNpcCoreProposal(npc, patch)).toThrow('optional-npc-proposal-requires-confirmation');
    }
    expect(() => validateOptionalNpcCoreProposal(npc, { goals: 'Noncore goal' })).not.toThrow();
    expect(() => validateOptionalNpcCoreProposal(npc, { wants: { short:[],medium:[],long:'A proposed decision' } }, 'human')).toThrow('optional-npc-proposal-requires-confirmation');
    expect(() => validateOptionalNpcCoreProposal(npc, { appearance:'A rain-soaked coat' }, 'human')).not.toThrow();
    const context = { currentPlaceId: 'inn', currentFeature: 'gate' } as Parameters<typeof validateOptionalPresenceProposal>[0];
    expect(() => validateOptionalPresenceProposal(context, 'courtyard', null)).toThrow('optional-presence-proposal-requires-confirmation');
    expect(() => validateOptionalPresenceProposal(context, 'inn', 'gate')).not.toThrow();
});

it('rejects voluntary player goals from the actual PC model updater before the host write', async () => {
    const f = await fixture(), pc = { id: 'player', name: 'Player', wants: { short: [], medium: [], long: 'Protect home' } } as NonNullable<PostCommitTrackContext['pc']>;
    const rejected: string[] = [];
    f.ctx.pc = pc; f.ctx.scanMessages = []; f.ctx.guardedUpdatePlayerCharacter = f.write;
    f.ctx.facade = { model: { callJson: vi.fn(async () => ({ changes: { wants: { long: 'Abandon home' } } })) } } as unknown as PostCommitTrackContext['facade'];
    f.ctx.effects!.validateOptionalPlayerProposal = patch => {
        try { validateOptionalPlayerProposal(pc, patch); }
        catch (error) { rejected.push((error as Error).message); throw error; }
    };
    await pcDriftTrack.run(f.ctx); await f.settle();
    expect(rejected).toEqual(['optional-player-proposal-requires-confirmation']); expect(f.write).not.toHaveBeenCalled();
    expect(() => validateOptionalPlayerProposal(pc, { appearance: 'Rain-soaked coat' })).not.toThrow();
});
