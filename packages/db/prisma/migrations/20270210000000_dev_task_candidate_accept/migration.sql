-- Additive: where an accepted development task candidate landed in the person's repository.
ALTER TABLE "dev_task_candidates"
    ADD COLUMN "acceptedRef" TEXT,
    ADD COLUMN "acceptedCommit" TEXT,
    ADD COLUMN "acceptedAt" TIMESTAMP(3);
