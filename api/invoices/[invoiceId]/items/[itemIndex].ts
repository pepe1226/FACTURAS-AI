import { deleteInvoiceItem, hasRedisConfigured, updateInvoiceItem } from "../../../../lib/store.js";
import type { ApiRequest, ApiResponse } from "../../../../lib/types.js";

function firstQueryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method !== "DELETE" && req.method !== "PATCH") {
    res.status(405).json({ error: "Metodo no permitido." });
    return;
  }

  try {
    if (!hasRedisConfigured()) {
      res.status(503).json({ error: "Configura Redis/Upstash en Vercel para editar facturas compartidas." });
      return;
    }

    const invoiceId = firstQueryValue(req.query?.invoiceId);
    const itemIndex = Number(firstQueryValue(req.query?.itemIndex));

    if (!invoiceId || !Number.isInteger(itemIndex) || itemIndex < 0) {
      res.status(400).json({ error: "Parametros invalidos." });
      return;
    }

    if (req.method === "PATCH") {
      if (!req.body || typeof req.body !== "object") {
        res.status(400).json({ error: "Datos invalidos para editar el item." });
        return;
      }

      const body = req.body as Record<string, unknown>;
      res.status(200).json(
        await updateInvoiceItem(invoiceId, itemIndex, {
          barcode: body.barcode !== undefined ? String(body.barcode) : undefined,
          product: body.product !== undefined ? String(body.product) : undefined,
          quantity: body.quantity !== undefined ? Number(body.quantity) : undefined,
          finalUnitCost: body.finalUnitCost !== undefined ? Number(body.finalUnitCost) : undefined,
          finalTotalCost: body.finalTotalCost !== undefined ? Number(body.finalTotalCost) : undefined,
        }),
      );
      return;
    }

    res.status(200).json(await deleteInvoiceItem(invoiceId, itemIndex));
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo actualizar el item.";
    res.status(500).json({ error: message });
  }
}
