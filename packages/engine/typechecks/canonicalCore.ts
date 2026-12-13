import type { CanonicalDraftSet,CanonicalDraftRevision } from '../src/contracts/canonicalDraftLifecycle';
import type { CoreChange } from '../src/contracts/canonicalCore';
import type { StableId,CompatibilityReference } from '../src/contracts/identity';

declare const set:CanonicalDraftSet;
declare const legacyDraft:CompatibilityReference<'draft'>;
declare const revision:CanonicalDraftRevision;
declare const entity:StableId<'entity'>;
declare const item:StableId<'item'>;
// @ts-expect-error Canonical and compatibility lifecycle identities are distinct contracts.
const legacyAsCanonical:CanonicalDraftSet={ ...set,id:legacyDraft };
// @ts-expect-error Revision and entity identity kinds cannot substitute for each other.
const wrongRevision:CanonicalDraftRevision={ ...revision,id:entity };
// @ts-expect-error Item identities cannot be presence targets.
const wrongPresence:CoreChange={ kind:'presence.set',entity,place:item,feature:null,onStage:null,expectedVersion:null };
void legacyAsCanonical; void wrongRevision; void wrongPresence;
// @ts-expect-error A changed condition must carry its exact prior version or explicit creation.
const unversionedCondition:CoreChange={ kind:'condition.add',entity,code:'wounded',value:'wounded' };
// @ts-expect-error A holder is an entity identity, not an item identity.
const wrongHolder:CoreChange={ kind:'inventory.transfer',item,holder:item,holderKind:'entity',expectedVersion:1 };
void unversionedCondition; void wrongHolder;
