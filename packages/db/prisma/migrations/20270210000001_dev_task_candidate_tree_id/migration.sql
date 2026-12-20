-- Null for candidates captured before this release; accept refuses those.
ALTER TABLE "dev_task_candidates" ADD COLUMN "treeId" TEXT;
