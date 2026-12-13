import type { GameContext } from '../types';
import { inventoryLines } from '../utils/inventoryLines';
import { captureStateSaveToken } from './campaignStateTransport';

/** Keep a retired text projection synchronized without granting it item authority. */
export function canonicalInventoryView(id: string | null, previous: GameContext, next: GameContext, patch?: Partial<GameContext>): GameContext {
    const token = id ? captureStateSaveToken(id) : undefined;
    if (token?.format !== 'canonical-state-save-token-v1') return next;
    const lines = inventoryLines(next.inventoryItems ?? []);
    if (patch && Object.hasOwn(patch, 'inventory') && next.inventory && next.inventory !== lines && next.inventory !== previous.inventory) throw new Error('read-only-inventory-projection');
    return token.readOnlyProjections?.includes('inventory') ? { ...next, inventory: lines } : next;
}
