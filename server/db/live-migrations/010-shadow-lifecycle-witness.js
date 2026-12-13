export const migration={ version:10,name:'typed-shadow-lifecycle-witness',sql:`
ALTER TABLE shadow_operations ADD COLUMN source_witness TEXT;
ALTER TABLE shadow_operations ADD COLUMN witness_digest TEXT CHECK(
 (source_witness IS NULL AND witness_digest IS NULL) OR
 (source_witness IS NOT NULL AND json_valid(source_witness) AND witness_digest IS NOT NULL AND length(witness_digest)=64));
CREATE TRIGGER shadow_witness_immutable BEFORE UPDATE ON shadow_operations
 WHEN NEW.source_witness IS NOT OLD.source_witness OR NEW.witness_digest IS NOT OLD.witness_digest
 BEGIN SELECT RAISE(ABORT,'immutable-shadow-lifecycle-witness'); END;
CREATE TABLE shadow_identity_bindings (
 campaign TEXT NOT NULL REFERENCES campaigns(id),kind TEXT NOT NULL CHECK(kind IN('draft','turn','revision','generation-attempt','model-call','message')),
 compatibility_ref TEXT NOT NULL,canonical_id TEXT NOT NULL CHECK(live_id_valid(canonical_id,kind,campaign)),
 operation_key TEXT NOT NULL,source_version TEXT NOT NULL,source_locator TEXT NOT NULL,
 PRIMARY KEY(campaign,kind,compatibility_ref),FOREIGN KEY(campaign,operation_key) REFERENCES shadow_operations(campaign,operation_key)
) STRICT;
CREATE INDEX shadow_binding_canonical ON shadow_identity_bindings(campaign,kind,canonical_id);
CREATE TRIGGER shadow_binding_candidate BEFORE INSERT ON shadow_identity_bindings
 WHEN (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='shadow' AND first_write=0)<>6
 OR (SELECT gate FROM campaign_storage WHERE campaign=NEW.campaign) IS NOT 'candidate'
 OR NOT EXISTS(SELECT 1 FROM shadow_operations WHERE campaign=NEW.campaign AND operation_key=NEW.operation_key AND kind='acceptance' AND status='captured')
 BEGIN SELECT RAISE(ABORT,'shadow-binding-not-candidate'); END;
CREATE TRIGGER shadow_binding_immutable_update BEFORE UPDATE ON shadow_identity_bindings BEGIN SELECT RAISE(ABORT,'immutable-shadow-binding'); END;
CREATE TRIGGER shadow_binding_immutable_delete BEFORE DELETE ON shadow_identity_bindings BEGIN SELECT RAISE(ABORT,'immutable-shadow-binding'); END;
` };
