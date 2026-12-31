import { Redis } from "@upstash/redis";
import type { InvoiceResult, ProductPurchaseInfo } from "./types.js";

const invoicesKey = "facturas-ai:invoices";
const productsKey = "facturas-ai:products";

let redisClient: Redis | null = null;

function redisConfig() {
  return {
    url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
    token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
  };
}

export function hasRedisConfigured() {
  const { url, token } = redisConfig();
  return Boolean(url && token);
}

export function getRedis() {
  if (redisClient) return redisClient;

  const { url, token } = redisConfig();

  if (!url || !token) {
    throw new Error(
      "Falta configurar Redis en Vercel: UPSTASH_REDIS_REST_URL y UPSTASH_REDIS_REST_TOKEN.",
    );
  }

  redisClient = new Redis({ url, token });
  return redisClient;
}

export async function readInvoices(): Promise<InvoiceResult[]> {
  if (!hasRedisConfigured()) return [];

  const invoices = await getRedis().get<InvoiceResult[]>(invoicesKey);
  return Array.isArray(invoices) ? invoices : [];
}

export async function writeInvoices(invoices: InvoiceResult[]) {
  await getRedis().set(invoicesKey, invoices);
  await rebuildProducts(invoices);
}

export async function upsertInvoice(invoice: InvoiceResult) {
  const invoices = await readInvoices();
  const nextInvoices = [invoice, ...invoices.filter((item) => item.id !== invoice.id)];
  await writeInvoices(nextInvoices);
  return invoice;
}

export async function deleteInvoiceItem(invoiceId: string, itemIndex: number) {
  const invoices = await readInvoices();
  const nextInvoices = invoices
    .map((invoice) => {
      if (invoice.id !== invoiceId) return invoice;
      return recalculateInvoice(
        invoice,
        invoice.items.filter((_, index) => index !== itemIndex),
      );
    })
    .filter((invoice) => invoice.items.length > 0);

  await writeInvoices(nextInvoices);
  return nextInvoices;
}

function roundMoney(value: number) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function roundUnitCost(value: number) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 10000) / 10000;
}

function isManualInvoice(invoice: InvoiceResult) {
  return (
    invoice.fileName === "manual" ||
    (Array.isArray(invoice.notes) && invoice.notes.some((note) => /creada manualmente/i.test(note)))
  );
}

function recalculateInvoice(invoice: InvoiceResult, nextItems: InvoiceResult["items"]): InvoiceResult {
  const totalItems = roundMoney(nextItems.reduce((acc, item) => acc + Number(item.finalTotalCost || 0), 0));
  const invoiceTotalPaid = isManualInvoice(invoice)
    ? totalItems
    : roundMoney(Number(invoice.invoiceTotalPaid || 0));
  const difference = roundMoney(invoiceTotalPaid - totalItems);
  const status: InvoiceResult["status"] = nextItems.length > 0 && Math.abs(difference) <= 0.01 ? "OK" : "REVIEW";
  const sriReceptionStatus =
    invoice.source === "SRI_RECEIVED"
      ? nextItems.length > 0 && Math.abs(difference) <= 0.01
        ? "Listo para ingresar"
        : "Pendiente mapeo"
      : invoice.sriReceptionStatus;

  return {
    ...invoice,
    invoiceTotalPaid,
    items: nextItems,
    difference,
    status,
    sriReceptionStatus,
  };
}

export async function updateInvoiceItem(
  invoiceId: string,
  itemIndex: number,
  updates: {
    barcode?: string;
    product?: string;
    quantity?: number;
    finalUnitCost?: number;
    finalTotalCost?: number;
  },
) {
  const invoices = await readInvoices();
  let found = false;

  const nextInvoices = invoices.map((invoice) => {
    if (invoice.id !== invoiceId) return invoice;
    if (!invoice.items[itemIndex]) return invoice;

    found = true;
    const currentItem = invoice.items[itemIndex];
    const quantityRaw = Number(updates.quantity);
    const quantity = Number.isFinite(quantityRaw) && quantityRaw > 0 ? quantityRaw : currentItem.quantity;

    const unitRaw = Number(updates.finalUnitCost);
    const totalRaw = Number(updates.finalTotalCost);
    const hasUnit = updates.finalUnitCost !== undefined && Number.isFinite(unitRaw) && unitRaw >= 0;
    const hasTotal = updates.finalTotalCost !== undefined && Number.isFinite(totalRaw) && totalRaw >= 0;

    const finalUnitCost = hasUnit ? roundUnitCost(unitRaw) : currentItem.finalUnitCost;
    const finalTotalCost = hasTotal ? roundMoney(totalRaw) : roundMoney(quantity * finalUnitCost);

    const nextItems = invoice.items.map((item, idx) => {
      if (idx !== itemIndex) return item;
      return {
        ...item,
        barcode: updates.barcode !== undefined ? String(updates.barcode).trim() : item.barcode,
        product:
          updates.product !== undefined && String(updates.product).trim()
            ? String(updates.product).trim()
            : item.product,
        quantity,
        finalUnitCost,
        finalTotalCost,
      };
    });

    return recalculateInvoice(invoice, nextItems);
  });

  if (!found) {
    throw new Error("No se encontro el item para editar.");
  }

  await writeInvoices(nextInvoices);
  return nextInvoices;
}

export async function addInvoiceItem(
  invoiceId: string,
  newItem: {
    barcode?: string;
    product: string;
    quantity: number;
    finalUnitCost: number;
    finalTotalCost?: number;
  },
) {
  const invoices = await readInvoices();
  let found = false;

  const product = String(newItem.product || "").trim();
  if (!product) {
    throw new Error("El nombre del producto no puede estar vacio.");
  }

  const quantityRaw = Number(newItem.quantity);
  const quantity = Number.isFinite(quantityRaw) && quantityRaw > 0 ? quantityRaw : 1;
  const unitRaw = Number(newItem.finalUnitCost);
  const finalUnitCost = Number.isFinite(unitRaw) && unitRaw >= 0 ? roundUnitCost(unitRaw) : 0;
  const totalRaw = Number(newItem.finalTotalCost);
  const finalTotalCost =
    newItem.finalTotalCost !== undefined && Number.isFinite(totalRaw) && totalRaw >= 0
      ? roundMoney(totalRaw)
      : roundMoney(quantity * finalUnitCost);

  const nextInvoices = invoices.map((invoice) => {
    if (invoice.id !== invoiceId) return invoice;
    found = true;

    const nextItems = [
      ...invoice.items,
      {
        barcode: String(newItem.barcode || "").trim(),
        product,
        quantity,
        finalUnitCost,
        finalTotalCost,
        taxCategory: "UNKNOWN" as const,
      },
    ];

    return recalculateInvoice(invoice, nextItems);
  });

  if (!found) {
    throw new Error("No se encontro la factura para agregar la fila.");
  }

  await writeInvoices(nextInvoices);
  return nextInvoices;
}

function productKey(barcode: string, product: string) {
  const cleanBarcode = barcode.trim();
  if (cleanBarcode) return `barcode:${cleanBarcode}`;
  return `name:${product.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

export async function rebuildProducts(invoices = [] as InvoiceResult[]) {
  const products = new Map<string, ProductPurchaseInfo>();

  for (const invoice of [...invoices].reverse()) {
    for (const item of invoice.items || []) {
      const product = String(item.product || "").trim();
      if (!product) continue;

      const key = productKey(String(item.barcode || ""), product);
      const previous = products.get(key);
      products.set(key, {
        id: key,
        barcode: String(item.barcode || ""),
        product,
        supplier: invoice.supplier,
        supplierRuc: invoice.supplierRuc,
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        quantity: Number(item.quantity || 0),
        lastUnitCost: Number(item.finalUnitCost || 0),
        lastTotalCost: Number(item.finalTotalCost || 0),
        taxCategory: item.taxCategory,
        updatedAt: new Date().toISOString(),
        purchaseCount: (previous?.purchaseCount || 0) + 1,
      });
    }
  }

  const sortedProducts = Array.from(products.values()).sort((left, right) => left.product.localeCompare(right.product));
  await getRedis().set(productsKey, sortedProducts);
  return sortedProducts;
}

export async function readProducts(): Promise<ProductPurchaseInfo[]> {
  if (!hasRedisConfigured()) return [];

  const products = await getRedis().get<ProductPurchaseInfo[]>(productsKey);
  if (Array.isArray(products)) return products;

  return rebuildProducts(await readInvoices());
}

export async function readJson<T>(key: string): Promise<T | null> {
  if (!hasRedisConfigured()) return null;
  return getRedis().get<T>(key);
}

export async function writeJson<T>(key: string, value: T, options?: { expiresInSeconds?: number }) {
  if (options?.expiresInSeconds) {
    await getRedis().set(key, value, { ex: options.expiresInSeconds });
    return;
  }

  await getRedis().set(key, value);
}

export async function deleteKey(key: string) {
  if (!hasRedisConfigured()) return;
  await getRedis().del(key);
}
