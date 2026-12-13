export const migration={ version:18,name:'adopted-legacy-rollback-readiness',sql:`
DROP TRIGGER generation_readiness_before_open;
CREATE TRIGGER generation_readiness_before_open BEFORE INSERT ON generation_readiness BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM campaign_storage WHERE campaign=NEW.campaign AND generation=NEW.generation AND nonce=NEW.nonce AND gate='recovery') OR
 (SELECT count(*) FROM domain_authority WHERE campaign=NEW.campaign AND control_generation=NEW.control_generation AND ((stage IN('sqlite','legacy') AND first_write=0) OR (stage='retired' AND first_write=1)))<>6
 THEN RAISE(ABORT,'readiness-requires-closed-coherent-generation') END;
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM core_transitions WHERE campaign=NEW.campaign AND generation=NEW.control_generation AND action IN('commit-cutover','snapshot-restore','rollback'))
 THEN RAISE(ABORT,'readiness-requires-supported-transition') END;
END;
` };
