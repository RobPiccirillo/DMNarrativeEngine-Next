export const migration={ version:9,name:'explicit-stage-membership-write-fence',sql:`
CREATE TRIGGER stage_membership_core_update BEFORE UPDATE OF on_stage_known,on_stage_version ON campaign_storage
 WHEN (NEW.on_stage_known IS NOT OLD.on_stage_known OR NEW.on_stage_version IS NOT OLD.on_stage_version)
 AND EXISTS(SELECT 1 FROM domain_authority WHERE campaign=NEW.campaign AND stage IN('sqlite','retired'))
 BEGIN
 SELECT CASE WHEN OLD.gate<>'ready' OR NEW.gate<>'ready' THEN RAISE(ABORT,'core-writes-disabled') END;
 SELECT live_core_write(NEW.campaign);
 END;
CREATE TRIGGER core_control_retained_delete BEFORE DELETE ON domain_authority
 BEGIN SELECT RAISE(ABORT,'retained-core-control'); END;
CREATE TRIGGER latched_core_owner_retained BEFORE UPDATE ON domain_authority
 WHEN OLD.first_write=1 AND NEW.stage NOT IN('sqlite','retired')
 BEGIN SELECT RAISE(ABORT,'latched-core-owner-retained'); END;
` };
