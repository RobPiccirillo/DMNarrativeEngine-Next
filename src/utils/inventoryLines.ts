import type { InventoryItem } from '../types';

/** The existing first-party presentation encoder; never parses text into items. */
export const inventoryLines = (items: readonly Pick<InventoryItem, 'name' | 'qty'>[]): string =>
    items.map(item => `- ${item.qty > 1 ? `${item.qty}x ` : ''}${item.name}`).join('\n');
