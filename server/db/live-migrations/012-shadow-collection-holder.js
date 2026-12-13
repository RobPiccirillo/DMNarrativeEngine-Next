export const migration={ version:12,name:'shadow-source-bound-collection-holder',sql:`
CREATE TABLE shadow_collection_holders (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id),container_id TEXT NOT NULL,
 operation_key TEXT NOT NULL,source_path TEXT NOT NULL,source_version TEXT NOT NULL CHECK(length(source_version)=64),
 source_locator TEXT NOT NULL CHECK(source_locator='$/context/inventoryItems:collection-holder'),
 FOREIGN KEY(campaign,container_id) REFERENCES entities(campaign,id),
 FOREIGN KEY(campaign,operation_key) REFERENCES shadow_operations(campaign,operation_key)
) STRICT;
CREATE TRIGGER shadow_collection_holder_candidate BEFORE INSERT ON shadow_collection_holders WHEN
 (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='shadow' AND first_write=0)<>6 OR
 (SELECT gate FROM campaign_storage WHERE campaign=NEW.campaign) IS NOT 'candidate' OR
 NOT EXISTS(SELECT 1 FROM entities e JOIN entity_control c ON c.campaign=e.campaign AND c.entity=e.id WHERE e.campaign=NEW.campaign AND e.id=NEW.container_id AND e.kind='container' AND e.tombstone=0 AND c.controller='none' AND c.primary_pc=0) OR
 NOT EXISTS(SELECT 1 FROM shadow_operations o WHERE o.campaign=NEW.campaign AND o.operation_key=NEW.operation_key AND o.kind='acceptance' AND o.status='captured' AND json_extract(o.source_witness,'$.stateSource.path')=NEW.source_path AND json_extract(o.source_witness,'$.stateSource.version')=NEW.source_version)
 BEGIN SELECT RAISE(ABORT,'shadow-collection-holder-not-candidate'); END;
CREATE TRIGGER shadow_collection_holder_retained_update BEFORE UPDATE ON shadow_collection_holders BEGIN SELECT RAISE(ABORT,'immutable-shadow-collection-holder'); END;
CREATE TRIGGER shadow_collection_holder_retained_delete BEFORE DELETE ON shadow_collection_holders BEGIN SELECT RAISE(ABORT,'immutable-shadow-collection-holder'); END;
` };
