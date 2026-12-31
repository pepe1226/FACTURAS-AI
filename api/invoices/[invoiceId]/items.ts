import { addInvoiceItem, hasRedisConfigured } from "../../../lib/store.js";
import type { ApiRequest, ApiResponse } from "../../../lib/types.js";

function firstQueryValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function handler(req: ApiRequest, res: ApiResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Metodo no permitido." });
    return;
  }

  try {
    if (!hasRedisConfigured()) {
      res.status(503).json({ error: "Configura Redis/Upstash en Vercel para editar facturas compartidas." });
      return;
    }

    const invoiceId = firstQueryValue(req.query?.invoiceId);
    if (!invoiceId) {
      res.status(400).json({ error: "Parametros invalidos." });
      return;
    }

    if (!req.body || typeof req.body !== "object") {
      res.status(400).json({ error: "Datos invalidos para agregar el item." });
      return;
    }

    const body = req.body as Record<string, unknown>;
    res.status(201).json(
      await addInvoiceItem(invoiceId, {
        barcode: body.barcode !== undefined ? String(body.barcode) : "",
        product: String(body.product || ""),
        quantity: Number(body.quantity ?? 1),
        finalUnitCost: Number(body.finalUnitCost ?? 0),
        finalTotalCost: body.finalTotalCost !== undefined ? Number(body.finalTotalCost) : undefined,
      }),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "No se pudo agregar el item.";
    res.status(500).json({ error: message });
  }
}
