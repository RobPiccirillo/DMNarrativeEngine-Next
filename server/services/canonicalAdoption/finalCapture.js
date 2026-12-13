import { assertOwnedLease } from '../../lib/dataDirectoryLease.js';
import { capturePersistedBytes,discover } from '../campaignMigration/snapshot.js';
import { canonical,digest,fail } from '../../repositories/live/value.js';
import { adoptedLegacySourceFiles } from './adoptedLegacySource.js';

/** Called under the server's existing lifetime lease; never acquires an offline lease. */
export function captureFinalLiveSource({ options,lifetimeLease,freeze,freezeToken,readHead,readBacklog }) {
    const { dataRoot,campaign }=options;
    const leaseFingerprint=digest(assertOwnedLease(lifetimeLease,dataRoot,'application-server')),freezeDigest=freeze.assertFrozen(campaign,freezeToken),head=readHead(),backlog=readBacklog();
    if (!backlog || backlog.ready!==true) fail('shadow-backlog-not-ready');
    const source=discover(options),fingerprint=digest([source.sources,source.objects]);
    const ownerControl=options.sourceFiles?.control();
    const hostFence={ format:'host-frozen-source-v1',campaign,freezeToken,freezeDigest,leaseFingerprint,fingerprint,head,backlogDigest:digest(backlog),...(options.sourceOwner?{ sourceOwner:options.sourceOwner,ownerControl }:{}) };
    const assertFence=()=>{
        if (digest(assertOwnedLease(lifetimeLease,dataRoot,'application-server'))!==leaseFingerprint || freeze.assertFrozen(campaign,freezeToken)!==freezeDigest || canonical(readHead())!==canonical(head) || digest(readBacklog())!==hostFence.backlogDigest) fail('final-source-fence-changed');
        if(ownerControl && canonical(options.sourceFiles.control())!==canonical(ownerControl)) fail('final-source-owner-control-moved');
        const current=discover(options);
        if (digest([current.sources,current.objects])!==fingerprint) fail('final-source-fingerprint-changed');
    };
    return capturePersistedBytes(options,{ hostFence,assertFence });
}

/** Dirty adopted-legacy candidates need a typed refresh before final readiness.
 * This capture proves current owner bytes; it does not certify the candidate. */
export function captureFrozenAdoptedLegacySource({ options,lifetimeLease,freeze,freezeToken,assertOwner }) {
    if(typeof assertOwner!=='function' || options.sourceOwner?.storageKey!==options.campaign) fail('adopted-legacy-source-fence-required');
    const sourceFiles=adoptedLegacySourceFiles(options);
    return captureFrozenSource({ options:{ ...options,sourceFiles },lifetimeLease,freeze,freezeToken,assertOwner,readHead:()=>sourceFiles.control().head });
}

/** Explicit re-entry after an epoch-one shadow abort. The caller proves the
 * retained SQL abort/control identity; bytes still belong to original legacy. */
export function captureFrozenLegacySource(input) {
    if(input.options.sourceOwner || input.options.sourceFiles || typeof input.assertOwner!=='function' || typeof input.readHead!=='function') fail('original-legacy-source-fence-required');
    return captureFrozenSource(input);
}

function captureFrozenSource({ options,lifetimeLease,freeze,freezeToken,assertOwner,readHead }) {
    const sourceFiles=options.sourceFiles,captureOptions=options;
    const leaseFingerprint=digest(assertOwnedLease(lifetimeLease,options.dataRoot,'application-server')),freezeDigest=freeze.assertFrozen(options.campaign,freezeToken);
    assertOwner(); const ownerControl=sourceFiles?.control(),initial=discover(captureOptions),fingerprint=digest([initial.sources,initial.objects]),head=readHead();
    const hostFence={ format:'host-frozen-source-v1',purpose:sourceFiles?'adopted-legacy-typed-refresh':'original-legacy-typed-refresh',campaign:options.campaign,freezeToken,freezeDigest,leaseFingerprint,...(sourceFiles?{ sourceOwner:options.sourceOwner,ownerControl }:{}),fingerprint,head };
    const assertFence=()=>{
        assertOwner();
        if(digest(assertOwnedLease(lifetimeLease,options.dataRoot,'application-server'))!==leaseFingerprint || freeze.assertFrozen(options.campaign,freezeToken)!==freezeDigest || canonical(readHead())!==canonical(head) || sourceFiles && canonical(sourceFiles.control())!==canonical(ownerControl)) fail('adopted-legacy-source-fence-moved');
        const current=discover(captureOptions);
        if(digest([current.sources,current.objects])!==fingerprint) fail('adopted-legacy-source-fingerprint-moved');
    };
    return capturePersistedBytes(captureOptions,{ hostFence,assertFence });
}

/** A restart witness preserves the original cutover source identity. It proves
 * that those same source bytes remain sealed under the newly acknowledged fence. */
export function captureResumedCutoverSource({ options,lifetimeLease,freeze,freezeToken,sourceFingerprint,sourceHead,readSource,assertResolved,originalManifest }) {
    const leaseFingerprint=digest(assertOwnedLease(lifetimeLease,options.dataRoot,'application-server')),freezeDigest=freeze.assertFrozen(options.campaign,freezeToken);
    const ownerControl=options.sourceFiles?.control();
    const hostFence={ format:'host-frozen-source-v1',purpose:'resumed-cutover',campaign:options.campaign,originalManifest,freezeToken,freezeDigest,leaseFingerprint,fingerprint:sourceFingerprint,head:sourceHead,...(options.sourceOwner?{ sourceOwner:options.sourceOwner,ownerControl }:{}) };
    const assertFence=()=>{
        if(digest(assertOwnedLease(lifetimeLease,options.dataRoot,'application-server'))!==leaseFingerprint || freeze.assertFrozen(options.campaign,freezeToken)!==freezeDigest) fail('resumed-cutover-fence-changed');
        if(ownerControl && canonical(options.sourceFiles.control())!==canonical(ownerControl)) fail('resumed-source-owner-control-moved');
        const source=readSource(),inventory=discover(options);
        if(source.fingerprint!==sourceFingerprint || source.head!==sourceHead || digest([inventory.sources,inventory.objects])!==sourceFingerprint) fail('cutover-final-source-moved');
        assertResolved();
    };
    assertFence(); return capturePersistedBytes(options,{ hostFence,assertFence });
}
