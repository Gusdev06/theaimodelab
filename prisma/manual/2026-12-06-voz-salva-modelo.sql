-- ============================================================================
-- voz salva da modelo (Wan 3.0 · Copiar movimentos › Com a voz dela) · 06/12/2026
-- 1 coluna nova e 1 índice, sem `prisma migrate` / `db push`. Schema "theaimodelab".
-- Idempotente: pode rodar mais de uma vez. Só acrescenta; não altera nem apaga nada que existe.
-- Ordem no servidor: diff-codigo.sh → backup-banco.sh → aplicar-sql.sh (este arquivo) → deploy da API.
-- O deploy vem DEPOIS: o Prisma do código novo lê "model_id" em toda consulta de voice_profiles.
-- ============================================================================
BEGIN;

ALTER TABLE "theaimodelab"."voice_profiles" ADD COLUMN IF NOT EXISTS "model_id" TEXT;

CREATE INDEX IF NOT EXISTS "voice_profiles_user_id_model_id_idx"
  ON "theaimodelab"."voice_profiles" ("user_id", "model_id");

COMMIT;
