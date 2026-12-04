import type { GameContext } from '../types';
import { captureStateSaveToken } from './campaignStateTransport';

/** The profile's name is a view of the same PC identity. A manual edit in
 * either editor changes that identity; conflicting simultaneous edits reject.
 * Optional model preparation uses its separate, nonauthoritative proposal gate.
 */
export function canonicalPlayerView(id: string | null, previous: GameContext, next: GameContext, patch: Partial<GameContext>): GameContext {
    if (!id || captureStateSaveToken(id)?.format !== 'canonical-state-save-token-v1' || !next.playerCharacter) return next;
    const player = next.playerCharacter, profile = next.characterProfileData;
    const playerEdited = Boolean(patch.playerCharacter && Object.hasOwn(patch.playerCharacter, 'name') && player.name !== previous.playerCharacter?.name);
    const profileEdited = Boolean(patch.characterProfileData && Object.hasOwn(patch.characterProfileData, 'name') && profile?.name !== previous.characterProfileData?.name);
    if (playerEdited && profileEdited && player.name !== profile?.name) throw new Error('conflicting-player-name-mirror');
    if (profileEdited && profile) return { ...next, playerCharacter: { ...player, name: profile.name } };
    if (playerEdited && profile) return { ...next, characterProfileData: { ...profile, name: player.name } };
    return next;
}
