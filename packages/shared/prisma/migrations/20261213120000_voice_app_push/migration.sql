-- Incoming calls in the mobile app (2026-12-13).
--
-- Additive only: two nullable sid columns on voice_channels and a new
-- voice_app_devices table. A line with no push sids and no devices behaves
-- exactly as before.

ALTER TABLE "voice_channels" ADD COLUMN IF NOT EXISTS "ios_push_credential_sid" TEXT;
ALTER TABLE "voice_channels" ADD COLUMN IF NOT EXISTS "android_push_credential_sid" TEXT;

CREATE TABLE IF NOT EXISTS "voice_app_devices" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "device_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_registered_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "voice_app_devices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "voice_app_devices_tenant_id_user_id_device_id_key" ON "voice_app_devices"("tenant_id", "user_id", "device_id");
CREATE INDEX IF NOT EXISTS "voice_app_devices_tenant_id_user_id_idx" ON "voice_app_devices"("tenant_id", "user_id");

DO $$ BEGIN
  ALTER TABLE "voice_app_devices" ADD CONSTRAINT "voice_app_devices_tenant_id_fkey" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "voice_app_devices" ADD CONSTRAINT "voice_app_devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
