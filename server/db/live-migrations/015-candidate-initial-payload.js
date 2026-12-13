export const migration={ version:15,name:'candidate-initial-payload',sql:`
CREATE TABLE candidate_initial_payload (
 campaign TEXT PRIMARY KEY REFERENCES campaigns(id),
 manifest TEXT NOT NULL CHECK(length(manifest)=64),
 payload TEXT NOT NULL CHECK(json_valid(payload)),
 digest TEXT NOT NULL CHECK(length(digest)=64)
) STRICT;
CREATE TRIGGER candidate_initial_payload_candidate_only BEFORE INSERT ON candidate_initial_payload BEGIN
 SELECT CASE WHEN (SELECT gate FROM campaign_storage WHERE campaign=NEW.campaign) IS NOT 'candidate' OR (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND stage='shadow' AND first_write=0)<>6 THEN RAISE(ABORT,'initial-payload-requires-candidate') END;
END;
CREATE TRIGGER candidate_initial_payload_no_update BEFORE UPDATE ON candidate_initial_payload BEGIN SELECT RAISE(ABORT,'immutable-candidate-initial-payload'); END;
CREATE TRIGGER candidate_initial_payload_no_delete BEFORE DELETE ON candidate_initial_payload BEGIN SELECT RAISE(ABORT,'immutable-candidate-initial-payload'); END;
` };
