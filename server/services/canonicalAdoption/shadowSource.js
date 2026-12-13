import { discover } from '../campaignMigration/snapshot.js';
import { parseStrictJson } from '../../lib/durablePublication.js';
import { canonical,digest } from '../../repositories/live/value.js';
import { recordedLegacyOperations } from './legacyOperationFacts.js';
import { attachShadowLifecycleWitnesses } from './shadowWitness.js';

/** Hash exact persisted source versions; retain receipt references, never request/provider payloads. */
export function readShadowSource(options) {
    const captured=discover(options),journalSource=captured.sources.find(row=>row.family==='acceptance'),bytes=journalSource?captured.sourceBytes.get(journalSource.path):null;
    const journal=bytes?parseStrictJson(bytes):null;
    const inventory=[...captured.sources.map(row=>({ path:row.path,presence:row.presence,hash:row.hash,bytes:row.bytes })),...captured.objects.map(row=>({ reference:row.reference,hash:row.hash,bytes:row.bytes,required:row.required }))];
    const lifecycleOptions=options.sourceOwner?{ legacyEpochs:options.sourceFiles.control().legacyEpochs }:{};
    const operationFacts=attachShadowLifecycleWitnesses(captured,options.campaign,recordedLegacyOperations(journal,journalSource?.hash),lifecycleOptions);
    const operations=operationFacts.map(operation=>operation.kind==='acceptance'?{
        kind:'recorded-legacy-acceptance',logicalKey:operation.key,semanticDigest:operation.record.semanticDigest,beforeHead:operation.beforeHead,
        head:operation.afterHead,sourceVersion:operation.sourceVersion,effectGroupDigest:digest({ steps:operation.record.steps,frozen:operation.record.frozen }),
    }:{ kind:'recorded-legacy-maintenance',logicalKey:operation.key,closedDigest:operation.closedDigest,beforeHead:operation.beforeHead,head:operation.afterHead,sourceVersion:operation.sourceVersion });
    return { fingerprint:digest([captured.sources,captured.objects]),head:journal?.head ?? null,inventory,operations:JSON.parse(canonical(operations)),operationFacts };
}
