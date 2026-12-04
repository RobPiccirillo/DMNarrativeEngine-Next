export const migration={ version:20,name:'direct-empty-campaign-genesis',sql:`
CREATE TABLE canonical_genesis (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id),
 manifest_digest TEXT NOT NULL CHECK(length(manifest_digest)=64),
 manifest TEXT NOT NULL CHECK(json_valid(manifest)),
 operation_key TEXT NOT NULL
) STRICT;
CREATE TRIGGER canonical_genesis_empty_insert BEFORE INSERT ON canonical_genesis BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM campaign_storage WHERE campaign=NEW.campaign AND gate='candidate' AND commit_high_water=0)
 OR (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='shadow' AND epoch=1 AND first_write=0 AND control_generation=0)<>6
 OR EXISTS(SELECT 1 FROM adoption_sources WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM adoption_decisions WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM identity_adoptions WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM entities WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM items WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM working_message_links WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM turns WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM draft_sets WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM command_outcomes WHERE campaign=NEW.campaign)
 OR EXISTS(SELECT 1 FROM acceptance_preparations WHERE campaign=NEW.campaign)
 THEN RAISE(ABORT,'genesis-requires-empty-initialization') END;
END;
CREATE TRIGGER canonical_genesis_no_update BEFORE UPDATE ON canonical_genesis BEGIN SELECT RAISE(ABORT,'immutable-canonical-genesis'); END;
CREATE TRIGGER canonical_genesis_no_delete BEFORE DELETE ON canonical_genesis BEGIN SELECT RAISE(ABORT,'immutable-canonical-genesis'); END;
` };
