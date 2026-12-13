import { capturePersistedBytes,validateSnapshot } from '../campaignMigration/snapshot.js';
import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';

/** Initial shadow input is persisted bytes, not a final quiescence certificate. */
export function captureHostShadowSource(options,lifetimeLease) {
    const assertFence=()=>assertOwnedLease(lifetimeLease,options.dataRoot,'application-server');
    assertFence(); return capturePersistedBytes(options,{ assertFence });
}
export const validateHostSourceSnapshot=snapshot=>validateSnapshot(snapshot,{ canonicalSource:true });
