-- Texto editable del botón de cada plan (vacío = "Elegir <nombre del plan>")
ALTER TABLE "memberships" ADD COLUMN "button_text" TEXT NOT NULL DEFAULT '';
