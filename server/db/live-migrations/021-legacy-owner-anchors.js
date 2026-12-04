export const migration={ version:21,name:'retained-legacy-owner-source-anchors',sql:`
CREATE TABLE legacy_owner_anchors (
 campaign TEXT NOT NULL REFERENCES campaigns(id),
 epoch INTEGER NOT NULL CHECK(epoch>1),
 control_generation INTEGER NOT NULL,
 source_manifest TEXT NOT NULL CHECK(length(source_manifest)=64),
 source_head TEXT NOT NULL,
 canonical_sequence INTEGER,
 draft_token TEXT NOT NULL,
 journal TEXT NOT NULL CHECK(json_valid(journal)),
 PRIMARY KEY(campaign,epoch),
 FOREIGN KEY(campaign,control_generation) REFERENCES core_transitions(campaign,generation),
 FOREIGN KEY(campaign,canonical_sequence) REFERENCES commits(campaign,sequence)
) STRICT;
CREATE TRIGGER legacy_owner_anchor_insert BEFORE INSERT ON legacy_owner_anchors BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='legacy' AND epoch=NEW.epoch AND first_write=0 AND control_generation=NEW.control_generation)<>6
 OR NOT EXISTS(SELECT 1 FROM core_transitions WHERE campaign=NEW.campaign AND generation=NEW.control_generation AND action='rollback' AND source_digest=NEW.source_manifest)
 THEN RAISE(ABORT,'legacy-owner-anchor-requires-whole-core-rollback') END;
END;
CREATE TRIGGER legacy_owner_anchor_no_update BEFORE UPDATE ON legacy_owner_anchors BEGIN SELECT RAISE(ABORT,'immutable-legacy-owner-anchor'); END;
CREATE TRIGGER legacy_owner_anchor_no_delete BEFORE DELETE ON legacy_owner_anchors BEGIN SELECT RAISE(ABORT,'immutable-legacy-owner-anchor'); END;
` };
