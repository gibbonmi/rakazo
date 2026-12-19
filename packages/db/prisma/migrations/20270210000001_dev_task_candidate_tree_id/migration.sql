-- Additive: the Git tree a development task candidate was captured as; null for older candidates.
ALTER TABLE "dev_task_candidates" ADD COLUMN "treeId" TEXT;
