"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const axios = require("axios");
const { createCoreController } = require("@strapi/strapi").factories;

const DEFAULT_SUPPLIERS = [
  {
    beneficiary_name: "Qisheng Sun",
    beneficiary_nit: "",
    bank_name: "Banco Caja Social",
    destination_account: "Cuenta de Ahorros XXXXX1052",
    origin_account: "XXXXX8418",
  },
];

async function ensureAdminAccess(strapi, ctx) {
  try {
    if (ctx.state?.auth?.strategy?.name === "api-token") {
      return { ok: true };
    }

    const authHeader = ctx.request?.headers?.authorization || "";
    if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
      ctx.unauthorized("Token de autenticación requerido.");
      return { ok: false };
    }

    const jwtService = strapi.plugin("users-permissions")?.service("jwt");
    if (!jwtService) {
      ctx.internalServerError("Servicio de autenticación no disponible.");
      return { ok: false };
    }

    let decoded = null;
    try {
      decoded = await jwtService.getToken(ctx);
    } catch {
      ctx.unauthorized("Token de autenticación inválido o expirado.");
      return { ok: false };
    }

    if (!decoded?.id) {
      ctx.unauthorized("Token de autenticación inválido.");
      return { ok: false };
    }

    const user = await strapi.db.query("plugin::users-permissions.user").findOne({
      where: { id: decoded.id },
      populate: ["role"],
    });

    if (!user || user.blocked || !user.role?.id) {
      ctx.unauthorized("Usuario no autorizado.");
      return { ok: false };
    }

    const permission = await strapi.db.query("plugin::users-permissions.permission").findOne({
      where: {
        action: "api::order.order.find",
        role: user.role.id,
      },
    });

    if (!permission) {
      ctx.forbidden("No tienes permisos de administrador.");
      return { ok: false };
    }

    return { ok: true, user };
  } catch (err) {
    strapi.log.error(`[PaymentVoucher Auth] Error: ${err.message}`);
    ctx.unauthorized("No se pudo verificar la autenticación.");
    return { ok: false };
  }
}

function sanitizeFilenamePart(str) {
  return String(str || "Proveedor")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "Proveedor";
}

function formatDateForFilename(dateDDMMYYYY) {
  const m = String(dateDDMMYYYY || "").match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return new Date().toISOString().slice(0, 10);
}

async function uploadBufferToStrapi(strapi, buffer, filename, mimeType, refId, field) {
  const tmpFile = path.join(os.tmpdir(), `${Date.now()}_${filename}`);
  fs.writeFileSync(tmpFile, buffer);
  try {
    const stats = fs.statSync(tmpFile);
    const uploadService = strapi.plugin("upload").service("upload");
    const uploaded = await uploadService.upload({
      data: {
        refId,
        ref: "api::payment-voucher.payment-voucher",
        field,
      },
      files: {
        path: tmpFile,
        filepath: tmpFile,
        name: filename,
        originalFilename: filename,
        type: mimeType,
        mimetype: mimeType,
        size: stats.size,
      },
    });
    return Array.isArray(uploaded) ? uploaded[0] : uploaded;
  } finally {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {}
  }
}

module.exports = createCoreController("api::payment-voucher.payment-voucher", ({ strapi }) => ({
  /**
   * POST /api/payment-vouchers/parse-bank-support
   * Reads a bank transfer screenshot or PDF with Gemini Vision and returns structured fields + extracted image preview.
   */
  async parseBankSupport(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const { file_base64, mime_type } = ctx.request.body || {};
      if (!file_base64) {
        return ctx.badRequest("Debes adjuntar una imagen o PDF del soporte bancario.");
      }

      const svc = strapi.service("api::payment-voucher.payment-voucher");
      const extracted = await svc.parseBankSupportWithAI(file_base64, mime_type);

      // If user uploaded a PDF containing an embedded JPEG, return that JPEG so frontend can preview & embed it!
      let extractedImageDataUrl = null;
      const embeddable = svc.resolveEmbeddableImageBuffer(file_base64, mime_type);
      if (embeddable && embeddable.buffer) {
        extractedImageDataUrl = `data:${embeddable.mime};base64,${embeddable.buffer.toString("base64")}`;
      }

      ctx.body = {
        success: true,
        data: extracted,
        extracted_image_data_url: extractedImageDataUrl,
      };
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error parseBankSupport: ${err.message}`);
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: err.message || "No se pudo leer el soporte bancario.",
      };
    }
  },

  /**
   * POST /api/payment-vouchers/parse-invoices
   * Accepts an array of supplier invoice images/PDFs and extracts number, date, amount, concept via Gemini Vision.
   */
  async parseInvoices(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const { files } = ctx.request.body || {};
      if (!Array.isArray(files) || files.length === 0) {
        return ctx.badRequest("Debes enviar al menos una imagen o PDF de factura.");
      }
      if (files.length > 20) {
        return ctx.badRequest("Máximo 20 archivos por lote.");
      }

      const svc = strapi.service("api::payment-voucher.payment-voucher");

      // Process in batches of 3 to stay fast and respect Gemini rate limits
      const results = [];
      const batchSize = 3;
      for (let i = 0; i < files.length; i += batchSize) {
        const chunk = files.slice(i, i + batchSize);
        const settled = await Promise.all(
          chunk.map(async (f) => {
            try {
              return await svc.parseSingleInvoiceWithAI(f);
            } catch (err) {
              return {
                filename: f.filename || "factura",
                error: err.message,
                invoices: [],
              };
            }
          })
        );
        results.push(...settled);
      }

      const allInvoices = [];
      const errors = [];
      for (const r of results) {
        if (r.error) errors.push({ filename: r.filename, error: r.error });
        if (Array.isArray(r.invoices)) allInvoices.push(...r.invoices);
      }

      ctx.body = {
        success: true,
        invoices: allInvoices,
        errors,
      };
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error parseInvoices: ${err.message}`);
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: err.message || "No se pudieron analizar las facturas.",
      };
    }
  },

  /**
   * POST /api/payment-vouchers/generate
   * Generates the official Koky Food payment voucher PDF, saves to DB + Cloudinary, and returns base64 + URL.
   */
  async generate(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const body = ctx.request.body || {};
      const svc = strapi.service("api::payment-voucher.payment-voucher");

      const beneficiary_name = String(body.beneficiary_name || "").trim();
      if (!beneficiary_name) {
        return ctx.badRequest("El nombre del beneficiario es obligatorio.");
      }

      const rawInvoices = Array.isArray(body.invoices) ? body.invoices : [];
      if (rawInvoices.length === 0) {
        return ctx.badRequest("Debes incluir al menos una factura en el comprobante.");
      }

      const normalizedInvoices = rawInvoices.map((inv) => ({
        number: svc.normalizeInvoiceNumber(inv.number || "S/N"),
        date: svc.normalizeDateDDMMYYYY(inv.date || ""),
        concept:
          String(inv.concept || "Pago de factura de proveedor").trim() ||
          "Pago de factura de proveedor",
        amount: svc.normalizeAmountCOP(inv.amount),
      }));

      const invoicesSum = normalizedInvoices.reduce((acc, f) => acc + f.amount, 0);
      const total_amount =
        body.total_amount && Number(body.total_amount) > 0
          ? svc.normalizeAmountCOP(body.total_amount)
          : invoicesSum;
      const total_in_words = svc.numberToSpanishWordsCOP(total_amount);

      const payment_date =
        svc.normalizeDateDDMMYYYY(body.payment_date || "") ||
        svc.normalizeDateDDMMYYYY(new Date().toISOString().slice(0, 10));

      const voucherPayload = {
        beneficiary_name,
        beneficiary_nit: String(body.beneficiary_nit || "").trim(),
        bank_name: String(body.bank_name || "").trim(),
        destination_account: String(body.destination_account || "").trim(),
        origin_account: String(body.origin_account || "").trim(),
        operation_type: String(body.operation_type || "Transferencia Enviada").trim(),
        status: String(body.status || "Exitosa").trim(),
        payment_date,
        payment_time: String(body.payment_time || "").trim(),
        approval_number: String(body.approval_number || "").trim(),
        invoices: normalizedInvoices,
        total_amount,
        total_in_words,
        notes: String(body.notes || "").trim(),
      };

      const embeddableSupport = svc.resolveEmbeddableImageBuffer(
        body.bank_support_base64 || "",
        body.bank_support_mime || ""
      );

      const pdfBuffer = await svc.generatePaymentVoucherPdfBuffer(
        voucherPayload,
        embeddableSupport ? embeddableSupport.buffer : null
      );

      const safeSupplier = sanitizeFilenamePart(beneficiary_name);
      const safeDate = formatDateForFilename(payment_date);
      const filename = `Comprobante_Pago_Koky_Food_${safeSupplier}_${safeDate}.pdf`;

      // Persist in Strapi DB
      let savedRecord = await strapi.db
        .query("api::payment-voucher.payment-voucher")
        .create({ data: voucherPayload });

      // Upload PDF + bank support image to Strapi Media Library (Cloudinary)
      let pdfUrl = "";
      let bankSupportUrl = "";

      try {
        const uploadedPdf = await uploadBufferToStrapi(
          strapi,
          pdfBuffer,
          filename,
          "application/pdf",
          savedRecord.id,
          "pdf_file"
        );
        if (uploadedPdf?.url) {
          pdfUrl = uploadedPdf.url;
        }
      } catch (uploadErr) {
        strapi.log.warn(
          `[PaymentVoucher] No se pudo subir PDF a Media Library: ${uploadErr.message}`
        );
      }

      if (embeddableSupport?.buffer) {
        try {
          const supportName = `Soporte_${safeSupplier}_${safeDate}.${embeddableSupport.ext}`;
          const uploadedImg = await uploadBufferToStrapi(
            strapi,
            embeddableSupport.buffer,
            supportName,
            embeddableSupport.mime,
            savedRecord.id,
            "bank_support_file"
          );
          if (uploadedImg?.url) {
            bankSupportUrl = uploadedImg.url;
          }
        } catch (imgUploadErr) {
          strapi.log.warn(
            `[PaymentVoucher] No se pudo subir soporte bancario: ${imgUploadErr.message}`
          );
        }
      }

      if (pdfUrl || bankSupportUrl) {
        savedRecord = await strapi.db
          .query("api::payment-voucher.payment-voucher")
          .update({
            where: { id: savedRecord.id },
            data: {
              ...(pdfUrl ? { pdf_url: pdfUrl } : {}),
              ...(bankSupportUrl ? { bank_support_url: bankSupportUrl } : {}),
            },
          });
      }

      ctx.body = {
        success: true,
        data: savedRecord,
        filename,
        pdf_url: pdfUrl || null,
        pdf_base64: pdfBuffer.toString("base64"),
      };
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error generate: ${err.message}`);
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: err.message || "Error al generar el comprobante de pago.",
      };
    }
  },

  /**
   * GET /api/payment-vouchers/history
   * Returns saved payment vouchers (newest first) + deduplicated frequent suppliers list.
   */
  async history(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const q = String(ctx.query?.q || "").trim().toLowerCase();

      const allVouchers = await strapi.db
        .query("api::payment-voucher.payment-voucher")
        .findMany({
          orderBy: { createdAt: "desc" },
          limit: 200,
        });

      // Build frequent suppliers list (latest bank info per beneficiary)
      const supplierMap = new Map();
      for (const v of allVouchers || []) {
        const key = String(v.beneficiary_name || "").trim().toLowerCase();
        if (!key || supplierMap.has(key)) continue;
        supplierMap.set(key, {
          beneficiary_name: v.beneficiary_name,
          beneficiary_nit: v.beneficiary_nit || "",
          bank_name: v.bank_name || "",
          destination_account: v.destination_account || "",
          origin_account: v.origin_account || "",
        });
      }
      for (const def of DEFAULT_SUPPLIERS) {
        const key = def.beneficiary_name.toLowerCase();
        if (!supplierMap.has(key)) {
          supplierMap.set(key, def);
        }
      }

      let filtered = allVouchers || [];
      if (q) {
        filtered = filtered.filter((v) => {
          const invoicesText = Array.isArray(v.invoices)
            ? v.invoices.map((i) => `${i.number || ""} ${i.date || ""}`).join(" ")
            : "";
          const haystack = [
            v.beneficiary_name,
            v.bank_name,
            v.approval_number,
            v.payment_date,
            invoicesText,
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return haystack.includes(q);
        });
      }

      ctx.body = {
        success: true,
        data: filtered,
        suppliers: Array.from(supplierMap.values()),
      };
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error history: ${err.message}`);
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: err.message || "Error al consultar historial.",
      };
    }
  },

  /**
   * GET /api/payment-vouchers/:id/download
   * Streams the PDF for a saved voucher (re-generating cleanly with saved support image if needed).
   */
  async download(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const id = ctx.params.id;
      const where = /^\d+$/.test(String(id))
        ? { id: Number(id) }
        : { documentId: id };

      const record = await strapi.db
        .query("api::payment-voucher.payment-voucher")
        .findOne({ where });

      if (!record) {
        return ctx.notFound("Comprobante de pago no encontrado.");
      }

      const svc = strapi.service("api::payment-voucher.payment-voucher");
      let supportBuffer = null;
      if (record.bank_support_url) {
        try {
          const imgRes = await axios.get(record.bank_support_url, {
            responseType: "arraybuffer",
            timeout: 10000,
          });
          supportBuffer = Buffer.from(imgRes.data);
        } catch (imgErr) {
          strapi.log.warn(
            `[PaymentVoucher] No se pudo descargar soporte bancario remoto: ${imgErr.message}`
          );
        }
      }

      const pdfBuffer = await svc.generatePaymentVoucherPdfBuffer(
        record,
        supportBuffer
      );

      const safeSupplier = sanitizeFilenamePart(record.beneficiary_name);
      const safeDate = formatDateForFilename(record.payment_date);
      const filename = `Comprobante_Pago_Koky_Food_${safeSupplier}_${safeDate}.pdf`;

      ctx.set("Content-Type", "application/pdf");
      ctx.set("Content-Disposition", `attachment; filename="${filename}"`);
      ctx.body = pdfBuffer;
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error download: ${err.message}`);
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: err.message || "Error al descargar el comprobante.",
      };
    }
  },

  /**
   * DELETE /api/payment-vouchers/:id/remove
   */
  async remove(ctx) {
    const auth = await ensureAdminAccess(strapi, ctx);
    if (!auth.ok) return;

    try {
      const id = ctx.params.id;
      const where = /^\d+$/.test(String(id))
        ? { id: Number(id) }
        : { documentId: id };

      const existing = await strapi.db
        .query("api::payment-voucher.payment-voucher")
        .findOne({ where });

      if (!existing) {
        return ctx.notFound("Comprobante no encontrado.");
      }

      await strapi.db
        .query("api::payment-voucher.payment-voucher")
        .delete({ where: { id: existing.id } });

      ctx.body = { success: true, id: existing.id };
    } catch (err) {
      strapi.log.error(`[PaymentVoucher] Error remove: ${err.message}`);
      ctx.status = 500;
      ctx.body = { success: false, error: err.message };
    }
  },
}));
