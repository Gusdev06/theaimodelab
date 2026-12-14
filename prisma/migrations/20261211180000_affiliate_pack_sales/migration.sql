-- Vendas do Pack 300+ Prompts por afiliada, mandadas pelo cockpit (que calcula e paga a comissão) para o painel do afiliado mostrar.
-- Só CREATE: nenhuma tabela existente muda, e nada daqui entra no fechamento.

-- CreateTable
CREATE TABLE "affiliate_pack_sales" (
    "id" TEXT NOT NULL,
    "affiliate_id" TEXT NOT NULL,
    "sale_ref" TEXT NOT NULL,
    "buyer_ref" TEXT,
    "currency" TEXT NOT NULL,
    "sale_amount_cents" INTEGER NOT NULL,
    "net_amount_cents" INTEGER NOT NULL,
    "commission_percent" INTEGER NOT NULL,
    "commission_cents" INTEGER NOT NULL,
    "status" TEXT NOT NULL,
    "approved_at" TIMESTAMP(3) NOT NULL,
    "paid_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "affiliate_pack_sales_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "affiliate_pack_sales_sale_ref_key" ON "affiliate_pack_sales"("sale_ref");

-- CreateIndex
CREATE INDEX "affiliate_pack_sales_affiliate_id_approved_at_idx" ON "affiliate_pack_sales"("affiliate_id", "approved_at");

-- AddForeignKey
ALTER TABLE "affiliate_pack_sales" ADD CONSTRAINT "affiliate_pack_sales_affiliate_id_fkey" FOREIGN KEY ("affiliate_id") REFERENCES "affiliates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
