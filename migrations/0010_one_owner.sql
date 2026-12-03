-- v2-A12 (arcbyte decision 0023): a project has exactly one owner. Ownership
-- moves by handover, in one batch that demotes the old owner first.
CREATE UNIQUE INDEX "project_members_one_owner" on "project_members"("project_id") WHERE "role" = 'owner';
