export const migration={ version:16,name:'generation-readiness-proof',sql:`
CREATE TABLE generation_readiness (
 campaign TEXT NOT NULL REFERENCES campaigns(id),
 generation TEXT NOT NULL,
 nonce TEXT NOT NULL,
 control_generation INTEGER NOT NULL,
 source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
 pre_artifact TEXT NOT NULL CHECK(length(pre_artifact)=64),
 cutover_artifact TEXT NOT NULL CHECK(length(cutover_artifact)=64),
 proof TEXT NOT NULL CHECK(json_valid(proof)),
 proof_digest TEXT NOT NULL CHECK(length(proof_digest)=64),
 PRIMARY KEY(campaign,generation),
 FOREIGN KEY(campaign,control_generation) REFERENCES core_transitions(campaign,generation)
) STRICT;
CREATE TRIGGER generation_readiness_before_open BEFORE INSERT ON generation_readiness BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM campaign_storage WHERE campaign=NEW.campaign AND generation=NEW.generation AND nonce=NEW.nonce AND gate='recovery') OR (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='sqlite' AND first_write=0 AND control_generation=NEW.control_generation)<>6 THEN RAISE(ABORT,'readiness-requires-unwritten-cutover') END;
END;
CREATE TRIGGER generation_readiness_no_update BEFORE UPDATE ON generation_readiness BEGIN SELECT RAISE(ABORT,'immutable-generation-readiness'); END;
CREATE TRIGGER generation_readiness_no_delete BEFORE DELETE ON generation_readiness BEGIN SELECT RAISE(ABORT,'immutable-generation-readiness'); END;
` };
