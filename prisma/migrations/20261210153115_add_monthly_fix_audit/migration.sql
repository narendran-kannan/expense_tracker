-- CreateTable
CREATE TABLE "CategoryRule" (
    "id" TEXT NOT NULL,
    "merchant_key" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "subcategory" TEXT,
    "is_cc_payment" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL DEFAULT 'user_correction',
    "hits" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategoryRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FixConfig" (
    "id" TEXT NOT NULL DEFAULT 'singleton',
    "apply_mode" TEXT NOT NULL DEFAULT 'review',
    "prompt" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FixConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MonthlyFixRun" (
    "id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "apply_mode" TEXT NOT NULL DEFAULT 'review',
    "month" INTEGER NOT NULL,
    "year" INTEGER NOT NULL,
    "model" TEXT NOT NULL,
    "prompt_hash" TEXT,
    "tx_count" INTEGER NOT NULL DEFAULT 0,
    "rule_hits" INTEGER NOT NULL DEFAULT 0,
    "model_ops" INTEGER NOT NULL DEFAULT 0,
    "applied" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMP(3),
    "error" TEXT,

    CONSTRAINT "MonthlyFixRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FixProposal" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "transaction_id" TEXT NOT NULL,
    "op" TEXT NOT NULL,
    "before" JSONB NOT NULL,
    "after" JSONB,
    "reason" TEXT,
    "confidence" DOUBLE PRECISION,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "decided_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FixProposal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AuditLog" (
    "id" TEXT NOT NULL,
    "run_id" TEXT,
    "proposal_id" TEXT,
    "actor_type" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT,
    "before" JSONB,
    "after" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CategoryRule_merchant_key_key" ON "CategoryRule"("merchant_key");

-- CreateIndex
CREATE INDEX "MonthlyFixRun_year_month_idx" ON "MonthlyFixRun"("year", "month");

-- CreateIndex
CREATE INDEX "FixProposal_run_id_status_idx" ON "FixProposal"("run_id", "status");

-- CreateIndex
CREATE INDEX "AuditLog_created_at_idx" ON "AuditLog"("created_at");

-- CreateIndex
CREATE INDEX "AuditLog_run_id_idx" ON "AuditLog"("run_id");

-- CreateIndex
CREATE INDEX "AuditLog_target_id_idx" ON "AuditLog"("target_id");

-- AddForeignKey
ALTER TABLE "FixProposal" ADD CONSTRAINT "FixProposal_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "MonthlyFixRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
