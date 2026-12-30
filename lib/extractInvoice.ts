import { GoogleGenAI, Type } from "@google/genai";

type ExtractInvoiceInput = {
  fileName?: string;
  mimeType?: string;
  data?: string;
  xmlText?: string;
  text?: string;
};

type SriXmlItem = {
  barcode: string;
  product: string;
  quantity: number;
  finalUnitCost: number;
  finalTotalCost: number;
  taxCategory: "IVA_15" | "IVA_0" | "UNKNOWN";
};

const extractionPrompt = `
Eres un extractor experto de comprobantes, tickets y facturas de Ecuador. Tu mision es la precision absoluta.

INSTRUCCIONES CRITICAS:
1. DETECCION DE IVA: Mapea cada producto a 'IVA_15' (si es gravado) o 'IVA_0' (si no lo es).
   - Busca indicadores como asteriscos (*), la letra 'G', o columnas marcadas como 'IVA' o '%'.
   - Si un producto es procesado, enlatado o un servicio, usualmente lleva IVA_15.
   - Si es un alimento basico, medicina o libros, usualmente es IVA_0.
2. COSTO FINAL: El 'finalTotalCost' DEBE ser el valor total por esa linea INCLUYENDO IVA y descontando cualquier rebaja.
3. CONCORDANCIA: No inventes ajustes para cuadrar. Si la suma no coincide, deja una nota explicando la diferencia probable.
4. FORMATO: Devuelve exclusivamente el JSON siguiendo el esquema.
5. CODIGOS: Busca codigos numericos de 7, 8 o 13 digitos junto al producto. Si no existe un codigo claro, deja "".
6. SRI: Si el documento es XML autorizado del SRI, extrae tambien supplierRuc, accessKey y authorizationDate.
`;

function decodeXmlEntities(value: string) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function tagValue(xml: string, tag: string) {
  const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return decodeXmlEntities(match?.[1]?.trim() || "");
}

function tagValues(xml: string, tag: string) {
  return [...xml.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))].map((match) =>
    decodeXmlEntities(match[1]?.trim() || ""),
  );
}

function numberValue(value: string) {
  const normalized = value.replace(",", ".").replace(/[^\d.-]/g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function roundMoney(value: number) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function normalizeDate(value: string) {
  const trimmed = value.trim();
  const dateMatch = trimmed.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (dateMatch) return `${dateMatch[3]}-${dateMatch[2]}-${dateMatch[1]}`;
  return trimmed;
}

function innerComprobanteXml(xmlText: string) {
  const comprobante = tagValue(xmlText, "comprobante");
  if (!comprobante) return xmlText;
  return decodeXmlEntities(comprobante.replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").trim());
}

function extractBlocks(xml: string, tag: string) {
  return [...xml.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))].map((match) => match[1] || "");
}

function extractSriXmlInvoice(xmlText: string) {
  const rawXml = decodeXmlEntities(xmlText);
  const invoiceXml = innerComprobanteXml(rawXml);
  const detailBlocks = extractBlocks(invoiceXml, "detalle");

  if (!/<factura[\s>]/i.test(invoiceXml) || detailBlocks.length === 0) {
    return null;
  }

  const accessKey = tagValue(invoiceXml, "claveAcceso") || tagValue(rawXml, "numeroAutorizacion");
  const invoiceNumber = [tagValue(invoiceXml, "estab"), tagValue(invoiceXml, "ptoEmi"), tagValue(invoiceXml, "secuencial")]
    .filter(Boolean)
    .join("-");
  const authorizationDate = normalizeDate(tagValue(rawXml, "fechaAutorizacion"));

  const items: SriXmlItem[] = detailBlocks
    .map((detail) => {
      const quantity = Math.max(numberValue(tagValue(detail, "cantidad")), 1);
      const subtotal = numberValue(tagValue(detail, "precioTotalSinImpuesto"));
      const taxTotal = extractBlocks(detail, "impuesto").reduce((acc, tax) => acc + numberValue(tagValue(tax, "valor")), 0);
      const finalTotalCost = roundMoney(subtotal + taxTotal);
      const taxPercentCodes = tagValues(detail, "codigoPorcentaje");
      const barcode = tagValue(detail, "codigoPrincipal") || tagValue(detail, "codigoAuxiliar");
      const product = tagValue(detail, "descripcion");

      if (!product || finalTotalCost < 0) return null;

      return {
        barcode,
        product,
        quantity,
        finalUnitCost: roundMoney(finalTotalCost / quantity),
        finalTotalCost,
        taxCategory: taxPercentCodes.includes("0") && !taxPercentCodes.some((code) => code !== "0") ? "IVA_0" : "IVA_15",
      };
    })
    .filter((item): item is SriXmlItem => item !== null);

  return {
    supplier: tagValue(invoiceXml, "razonSocial") || tagValue(invoiceXml, "nombreComercial") || "Desconocido",
    supplierRuc: tagValue(invoiceXml, "ruc"),
    invoiceNumber,
    invoiceDate: normalizeDate(tagValue(invoiceXml, "fechaEmision")),
    accessKey,
    authorizationDate,
    invoiceTotalPaid: roundMoney(numberValue(tagValue(invoiceXml, "importeTotal"))),
    currency: "USD",
    items,
    notes: ["XML SRI leido directamente sin usar Gemini."],
  };
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTemporaryAiError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /503|500|504|UNAVAILABLE|high demand|overloaded|temporar|timeout|timed out|deadline|abort/i.test(message);
}

function isModelUnavailableOrQuotaError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /404|NOT_FOUND|no longer available|not supported|deprecated|429|RESOURCE_EXHAUSTED|quota|rate limit/i.test(message);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timeout al esperar respuesta de ${label} (${Math.round(ms / 1000)}s).`));
    }, ms);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function splitReportLine(line: string) {
  const delimiter = ["\t", "|", ";", ","].find((candidate) => line.includes(candidate)) || /\s{2,}/;
  return line.split(delimiter).map((cell) => cell.trim().replace(/^"|"$/g, ""));
}

function parseReportTotal(cells: string[]) {
  const candidates = cells
    .map((cell) => cell.replace(",", ".").replace(/[^\d.-]/g, ""))
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  return candidates.length ? roundMoney(candidates[candidates.length - 1]) : 0;
}

function extractSriTxtReport(text: string, fileName = "reporte-sri.txt") {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const invoices = lines
    .map((line, index) => {
      const accessKey = line.match(/\b\d{49}\b/)?.[0] || "";
      if (!accessKey) return null;

      const cells = splitReportLine(line);
      const ruc = cells.find((cell) => /^\d{13}$/.test(cell) && cell !== accessKey.slice(10, 23)) || "";
      const dateCell = cells.find((cell) => /\b\d{2}\/\d{2}\/\d{4}\b|\b\d{4}-\d{2}-\d{2}\b/.test(cell)) || "";
      const supplier =
        cells.find((cell) => /[A-Za-zÁÉÍÓÚÑáéíóúñ]{3}/.test(cell) && !/\bFACTURA\b/i.test(cell) && cell.length > 5) ||
        "Proveedor SRI";
      const invoiceNumber = cells.find((cell) => /\b\d{3}-\d{3}-\d{6,9}\b/.test(cell)) || "";

      return {
        id: accessKey,
        fileName,
        source: "SRI_RECEIVED" as const,
        category: "REVISION" as const,
        supplier,
        supplierRuc: ruc,
        invoiceNumber,
        invoiceDate: normalizeDate(dateCell),
        accessKey,
        authorizationDate: "",
        sriReceptionStatus: "Pendiente mapeo" as const,
        invoiceTotalPaid: parseReportTotal(cells),
        currency: "USD" as const,
        items: [],
        status: "REVIEW" as const,
        difference: 0,
        notes: [`Importada desde reporte TXT SRI, linea ${index + 1}. Sube el XML para registrar productos.`],
      };
    })
    .filter((invoice): invoice is NonNullable<typeof invoice> => invoice !== null);

  return invoices;
}

function aiModelsToTry() {
  return Array.from(
    new Set([
      process.env.GEMINI_MODEL || "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-3-flash-preview",
      "gemini-2.0-flash",
    ]),
  );
}

export async function extractInvoice(input: ExtractInvoiceInput) {
  const isXml =
    Boolean(input.xmlText) ||
    input.fileName?.toLowerCase().endsWith(".xml") ||
    input.mimeType?.includes("xml");
  const isTxt =
    Boolean(input.text) ||
    input.fileName?.toLowerCase().endsWith(".txt") ||
    input.mimeType?.includes("text/plain");

  if (isXml && !input.xmlText) {
    throw new Error("El XML no contiene texto para analizar.");
  }
  if (isTxt && !input.text) {
    throw new Error("El reporte TXT no contiene texto para analizar.");
  }
  if (!isXml && !isTxt && !input.data) {
    throw new Error("El archivo no contiene datos para analizar.");
  }

  if (isXml && input.xmlText) {
    const xmlResult = extractSriXmlInvoice(input.xmlText);
    if (xmlResult) return xmlResult;
  }

  if (isTxt && input.text) {
    const invoices = extractSriTxtReport(input.text, input.fileName);
    if (invoices.length === 0) {
      throw new Error("No se encontraron claves de acceso en el reporte TXT del SRI.");
    }
    return { reportInvoices: invoices, invoiceTotalPaid: 0, items: [], notes: [`Reporte TXT SRI con ${invoices.length} comprobantes.`] };
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Falta configurar GEMINI_API_KEY en Vercel.");
  }

  const ai = new GoogleGenAI({ apiKey });
  const contents = [
    { text: extractionPrompt },
    isXml
      ? { text: `CONTENIDO XML FACTURA ELECTRONICA ECUADOR:\n\n${input.xmlText}` }
      : {
          inlineData: {
            mimeType: input.mimeType || "image/jpeg",
            data: input.data,
          },
        },
  ];

  const totalBudgetMs = 50_000;
  const startedAt = Date.now();
  const attemptedErrors: string[] = [];
  let lastError: unknown;

  for (const model of aiModelsToTry()) {
    const remainingBeforeModel = totalBudgetMs - (Date.now() - startedAt);
    if (remainingBeforeModel < 5_000) break;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const remainingMs = totalBudgetMs - (Date.now() - startedAt);
      if (remainingMs < 5_000) break;
      const attemptTimeoutMs = Math.min(22_000, remainingMs);

      try {
        const response = await withTimeout(
          ai.models.generateContent({
            model,
            contents,
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  supplier: { type: Type.STRING },
                  supplierRuc: { type: Type.STRING },
                  invoiceNumber: { type: Type.STRING },
                  invoiceDate: { type: Type.STRING },
                  accessKey: { type: Type.STRING },
                  authorizationDate: { type: Type.STRING },
                  invoiceTotalPaid: { type: Type.NUMBER },
                  currency: { type: Type.STRING },
                  items: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        barcode: { type: Type.STRING },
                        product: { type: Type.STRING },
                        quantity: { type: Type.NUMBER },
                        finalUnitCost: { type: Type.NUMBER },
                        finalTotalCost: { type: Type.NUMBER },
                        taxCategory: { type: Type.STRING, enum: ["IVA_15", "IVA_0", "UNKNOWN"] },
                      },
                      required: ["product", "quantity", "finalUnitCost", "finalTotalCost"],
                    },
                  },
                  notes: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
                required: ["invoiceTotalPaid", "items"],
              },
            },
          }),
          attemptTimeoutMs,
          model,
        );

        return JSON.parse(response.text || "{}");
      } catch (error) {
        lastError = error;
        const msg = error instanceof Error ? error.message : String(error);
        attemptedErrors.push(`${model}: ${msg.slice(0, 120)}`);

        if (isModelUnavailableOrQuotaError(error)) {
          break;
        }

        if (!isTemporaryAiError(error)) {
          throw error;
        }

        // On timeout, move directly to the next model instead of retrying the slow one.
        if (/timeout|timed out|abort/i.test(msg)) {
          break;
        }

        if (attempt === 0 && totalBudgetMs - (Date.now() - startedAt) > 7_000) {
          await wait(700);
        }
      }
    }
  }

  if (isTemporaryAiError(lastError)) {
    throw new Error("El lector visual tardo demasiado o esta saturado. Reintenta en unos segundos.");
  }

  if (isModelUnavailableOrQuotaError(lastError)) {
    throw new Error(
      `No se pudo usar el lector visual por limite de cuota o modelo no disponible. Detalle: ${attemptedErrors[attemptedErrors.length - 1] || "sin detalle"}`,
    );
  }

  throw lastError || new Error("No se pudo analizar la factura con los modelos configurados.");
}
