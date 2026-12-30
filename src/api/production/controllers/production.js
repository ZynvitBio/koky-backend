// @ts-nocheck
"use strict";

const { getDeliverySchedule } = require("../../../utils/delivery-helper");

const TOFU_SEMIDURO_UNITS_PER_BLOCK = 3;
const TOFU_SEMIDURO_UNIT_WEIGHT_KG = 0.6; // 600g por unidad

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();
}

function isTofuSemiduroItem(item) {
  if (!item) return false;
  const sku = String(item.sku || "").toUpperCase().trim();
  const slug = normalizeText(item.slug);
  const name = normalizeText(item.name);

  if (sku === "TOFU-BLAN-001") return true;
  if (slug.includes("firme") || name.includes("firme")) return false;
  return (
    slug.includes("semiduro") ||
    slug.includes("tofu-blando") ||
    name.includes("semiduro") ||
    name.includes("semi duro") ||
    name.includes("tofu blando")
  );
}

function calculateDefaultDeliveryDate(now = new Date()) {
  const schedule = getDeliverySchedule(now);
  return schedule.deliveryDateStr;
}

module.exports = {
  /**
   * Obtiene el resumen de producción para una fecha de entrega específica.
   * Filtra estrictamente órdenes PAGAS (payment_status = APPROVED) y no canceladas,
   * calcula Tofu Semiduro en bloques de 3 unidades, y devuelve el listado de órdenes
   * para visualizarlas/excluirlas desde KokyAdmin.
   */
  async getSummary(ctx) {
    try {
      let { date } = ctx.query;

      if (!date) {
        date = calculateDefaultDeliveryDate(new Date());
      }

      // 1. Buscar únicamente órdenes PAGAS y NO CANCELADAS para la fecha de entrega
      const orders = await strapi.db.query("api::order.order").findMany({
        where: {
          delivery_date: date,
          payment_status: "APPROVED",
          order_status: { $ne: "CANCELLED" },
        },
        orderBy: { id: "asc" },
      });

      // 2. Precargar catálogo de productos para enriquecer SKU / slug / presentación sin N+1 queries
      const catalogProducts = await strapi.db.query("api::product.product").findMany({
        limit: 200,
      });
      const productsById = new Map();
      const productsBySlug = new Map();
      for (const prod of catalogProducts) {
        if (prod.id != null) productsById.set(Number(prod.id), prod);
        if (prod.slug) productsBySlug.set(String(prod.slug).toLowerCase(), prod);
      }

      const totals = {};
      const ordersList = [];

      // 3. Consolidar cantidades ordenadas (excluyendo items Express/Disponible Hoy)
      for (const order of orders) {
        let items = order.items;
        if (typeof items === "string") {
          try {
            items = JSON.parse(items);
          } catch (e) {
            items = [];
          }
        }
        if (!Array.isArray(items)) items = [];

        const normalizedItems = [];

        for (const item of items) {
          if (!item) continue;
          const qty = Number(item.quantity) || 0;
          if (qty <= 0) continue;

          const dbProduct =
            (item.id != null ? productsById.get(Number(item.id)) : null) ||
            (item.slug ? productsBySlug.get(String(item.slug).toLowerCase()) : null) ||
            null;

          const resolvedId = dbProduct?.id ?? item.id ?? null;
          const resolvedName = item.name || dbProduct?.name || "Producto";
          const resolvedSku = dbProduct?.sku || item.sku || "SIN-SKU";
          const resolvedSlug = dbProduct?.slug || item.slug || "";
          const resolvedContent = Number(item.contentPerUnit ?? dbProduct?.contentPerUnit) || 0;
          const resolvedUnit = item.unitAbbreviation || dbProduct?.unitAbbreviation || "";
          const isExpress = item.availableToday === true;

          const normalizedItem = {
            id: resolvedId,
            name: resolvedName,
            sku: resolvedSku,
            slug: resolvedSlug,
            quantity: qty,
            availableToday: isExpress,
            contentPerUnit: resolvedContent,
            unitAbbreviation: resolvedUnit,
            isTofuFresco: isTofuSemiduroItem({
              sku: resolvedSku,
              slug: resolvedSlug,
              name: resolvedName,
            }),
          };

          normalizedItems.push(normalizedItem);

          // Omitimos productos comprados bajo modalidad "Express" (Disponible Hoy),
          // ya que provienen de stock existente y no requieren producción nocturna.
          if (isExpress) {
            continue;
          }

          const key = resolvedId != null ? `id_${resolvedId}` : `name_${normalizeText(resolvedName)}`;
          if (!totals[key]) {
            totals[key] = {
              id: resolvedId,
              name: resolvedName,
              sku: resolvedSku,
              slug: resolvedSlug,
              contentPerUnit: resolvedContent,
              unitAbbreviation: resolvedUnit,
              quantityOrdered: 0,
            };
          }
          totals[key].quantityOrdered += qty;
        }

        ordersList.push({
          id: order.id,
          documentId: order.documentId,
          customer_name: order.customer_name || "Cliente",
          whatsapp_id: order.whatsapp_id || "",
          total_amount: Number(order.total_amount) || 0,
          payment_status: order.payment_status,
          order_status: order.order_status || "PENDING",
          payment_method: order.payment_method || "",
          createdAt: order.createdAt,
          reconciled: Boolean(order.reconciled),
          items: normalizedItems,
        });
      }

      const productsSummary = Object.values(totals);

      // 4. Calcular bloques de 3 unidades para Tofu Semiduro
      productsSummary.forEach((product) => {
        if (isTofuSemiduroItem(product)) {
          const qty = product.quantityOrdered;
          const blocksNeeded = qty > 0 ? Math.ceil(qty / TOFU_SEMIDURO_UNITS_PER_BLOCK) : 0;
          const producedUnits = blocksNeeded * TOFU_SEMIDURO_UNITS_PER_BLOCK;
          const leftoverUnits = Math.max(0, producedUnits - qty);
          const totalWeightKg = Number((qty * TOFU_SEMIDURO_UNIT_WEIGHT_KG).toFixed(2));
          const leftoverWeightKg = Number((leftoverUnits * TOFU_SEMIDURO_UNIT_WEIGHT_KG).toFixed(2));

          product.isTofuFresco = true;
          product.unitsPerBlock = TOFU_SEMIDURO_UNITS_PER_BLOCK;
          product.blocksNeeded = blocksNeeded;
          product.sheetsNeeded = blocksNeeded; // Alias de compatibilidad
          product.producedUnits = producedUnits;
          product.totalWeightKg = totalWeightKg;
          product.leftoverWeightKg = leftoverWeightKg;
          product.leftoverUnits = leftoverUnits;
        }
      });

      ctx.body = {
        success: true,
        data: {
          deliveryDate: date,
          ordersCount: ordersList.length,
          orders: ordersList,
          products: productsSummary,
        },
      };
    } catch (err) {
      ctx.status = 500;
      ctx.body = { success: false, error: err.message };
    }
  },

  /**
   * Reconcilia la producción real entregada por la cocina, actualiza el inventario en Strapi
   * y añade los sobrantes de Tofu Semiduro al inventario de Tofu Express.
   */
  async reconcile(ctx) {
    try {
      const { date, verifiedProducts, orderIds } = ctx.request.body;

      if (!date || !Array.isArray(verifiedProducts)) {
        throw new Error("Datos de reconciliación incompletos.");
      }

      strapi.log.info(`[Reconciliación] Iniciando proceso para la fecha: ${date}`);

      for (const item of verifiedProducts) {
        if (item.id == null) continue;
        const products = await strapi.documents("api::product.product").findMany({
          filters: { id: item.id },
        });
        const product = products[0];

        if (!product) {
          strapi.log.warn(`[Reconciliación] No se encontró el producto con id: ${item.id}`);
          continue;
        }

        const qtyExpected = Number(item.quantityOrdered) || 0;
        const qtyReturned = Number(item.quantityReturned) || 0;

        let updateData = {};

        if (isTofuSemiduroItem(product)) {
          const newStock = (product.stock || 0) + qtyExpected;
          const leftoverUnits = Math.max(0, qtyReturned - qtyExpected);
          const newImmediateStock = (product.immediateDeliveryStock || 0) + leftoverUnits;

          updateData = {
            stock: newStock,
            immediateDeliveryStock: newImmediateStock,
            availableToday: newImmediateStock > 0,
          };

          strapi.log.info(
            `[Reconciliación Tofu] Stock regular: ${product.stock} -> ${newStock}, Stock Express: ${product.immediateDeliveryStock} -> ${newImmediateStock}`
          );
        } else {
          const newStock = (product.stock || 0) + qtyReturned;
          updateData = { stock: newStock };

          strapi.log.info(`[Reconciliación] Producto ${product.name} stock: ${product.stock} -> ${newStock}`);
        }

        await strapi.documents("api::product.product").update({
          documentId: product.documentId,
          data: updateData,
        });
        await strapi.documents("api::product.product").publish({
          documentId: product.documentId,
        });
      }

      // Marcar únicamente las órdenes pagas (y activas del lote si se enviaron orderIds) como reconciliadas
      const whereOrders = {
        delivery_date: date,
        payment_status: "APPROVED",
        order_status: { $ne: "CANCELLED" },
      };
      if (Array.isArray(orderIds) && orderIds.length > 0) {
        whereOrders.id = { $in: orderIds.map((id) => Number(id)).filter((n) => !Number.isNaN(n)) };
      }

      const orders = await strapi.db.query("api::order.order").findMany({
        where: whereOrders,
      });

      for (const order of orders) {
        await strapi.db.query("api::order.order").update({
          where: { id: order.id },
          data: { reconciled: true },
        });
      }

      ctx.body = { success: true, message: "Inventario conciliado con éxito" };
    } catch (err) {
      ctx.status = 500;
      ctx.body = { success: false, error: err.message };
    }
  },
};
