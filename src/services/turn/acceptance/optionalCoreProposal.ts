import type { CharacterProfile, GameContext, InventoryItem, NPCEntry, PlayerCharacter } from '../../../types';

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const itemCore = (items: InventoryItem[]) => items.map(item => Object.fromEntries(
    ['id', 'name', 'qty', 'category', 'equipped', 'status', 'locationTag'].map(key => [key, item[key as keyof InventoryItem]]),
));

/** An optional model result has no player confirmation or mechanics cause.
 * Keep it outside canonical truth until one of those authorizations exists.
 * Validate before either of the first-party scan's two local writes.
 */
export function validateOptionalCoreProposal(context: GameContext, kind: 'profile' | 'inventory', value: CharacterProfile | InventoryItem[]) {
    if (kind === 'inventory') {
        if (!same(itemCore(context.inventoryItems ?? []), itemCore(value as InventoryItem[]))) throw new Error('optional-inventory-proposal-requires-confirmation');
        return;
    }
    const profile = value as CharacterProfile, previous = context.characterProfileData;
    if (!same(profile.name, previous?.name) || !same(profile.hp?.current, previous?.hp?.current) || !same(profile.hp?.max, previous?.hp?.max)) {
        throw new Error('optional-profile-proposal-requires-confirmation');
    }
}

export function validateOptionalNpcCoreProposal(before: NPCEntry | undefined, patch: Partial<NPCEntry>, controller: 'human' | 'engine' | 'none' = 'engine') {
    if (!before || ['id', 'name', 'aliases', 'isPC', 'condition', 'controller', 'primaryPc'].some(key => Object.hasOwn(patch, key) && !same(before[key as keyof NPCEntry], patch[key as keyof NPCEntry]))) {
        throw new Error('optional-npc-proposal-requires-confirmation');
    }
    if (controller !== 'engine' && ['wants', 'goals', 'goalRecords', 'actions', 'speech', 'opinions', 'drives'].some(key => Object.hasOwn(patch, key) && !same((before as unknown as Record<string, unknown>)[key], (patch as Record<string, unknown>)[key]))) throw new Error('optional-npc-proposal-requires-confirmation');
}

export function validateOptionalPresenceProposal(before: GameContext, place: string | null, feature: string | null) {
    if ((before.currentPlaceId ?? null) !== place || (before.currentFeature ?? null) !== feature) throw new Error('optional-presence-proposal-requires-confirmation');
}

export function validateOptionalPlayerProposal(before: PlayerCharacter | null, patch: Partial<PlayerCharacter>) {
    if (!before || ['id', 'name', 'aliases', 'isPC', 'condition', 'wants'].some(key => Object.hasOwn(patch, key) && !same(before[key as keyof PlayerCharacter], patch[key as keyof PlayerCharacter]))) {
        throw new Error('optional-player-proposal-requires-confirmation');
    }
}
