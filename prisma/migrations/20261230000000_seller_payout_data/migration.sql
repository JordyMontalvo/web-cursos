-- Datos de cobro de vendedores y directores (columnas nuevas; no modifica datos existentes)
ALTER TABLE "users"
    ADD COLUMN "payout_name" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "payout_country" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "payout_email" TEXT NOT NULL DEFAULT '',
    ADD COLUMN "payout_updated_at" TIMESTAMPTZ(6);
