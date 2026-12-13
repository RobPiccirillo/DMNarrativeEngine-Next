export const migration={ version:6,name:'explicit-on-stage-collection',sql:`
ALTER TABLE campaign_storage ADD COLUMN on_stage_known INTEGER NOT NULL DEFAULT 0 CHECK(on_stage_known IN(0,1));
ALTER TABLE campaign_storage ADD COLUMN on_stage_version INTEGER NOT NULL DEFAULT 0;
UPDATE campaign_storage SET on_stage_known=1,on_stage_version=1 WHERE EXISTS(SELECT 1 FROM presence WHERE presence.campaign=campaign_storage.campaign AND on_stage IS NOT NULL);
` };
