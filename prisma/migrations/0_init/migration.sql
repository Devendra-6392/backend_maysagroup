-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "authentication";

-- CreateTable
CREATE TABLE "authentication"."users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT,
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "authentication"."sessions" (
    "token_hash" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '1 day'::interval),

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("token_hash")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "authentication"."users"("email");

-- CreateIndex
CREATE INDEX "sessions_expiry" ON "authentication"."sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "authentication"."sessions" ADD CONSTRAINT "sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "authentication"."users"("id") ON DELETE CASCADE ON UPDATE NO ACTION;

ALTER TABLE "authentication"."users" ADD CONSTRAINT "users_email_check" CHECK (email = lower(trim(email)));
