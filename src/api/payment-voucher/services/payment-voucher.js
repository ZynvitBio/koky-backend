"use strict";

const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { createCoreService } = require("@strapi/strapi").factories;

// ==================== SPANISH NUMBER TO WORDS (COP) ====================

const UNIDADES = [
  "",
  "un",
  "dos",
  "tres",
  "cuatro",
  "cinco",
  "seis",
  "siete",
  "ocho",
  "nueve",
];
const ESPECIALES = [
  "diez",
  "once",
  "doce",
  "trece",
  "catorce",
  "quince",
  "dieciséis",
  "diecisiete",
  "dieciocho",
  "diecinueve",
];
const DECENAS = [
  "",
  "diez",
  "veinte",
  "treinta",
  "cuarenta",
  "cincuenta",
  "sesenta",
  "setenta",
  "ochenta",
  "noventa",
];
const CENTENAS = [
  "",
  "ciento",
  "doscientos",
  "trescientos",
  "cuatrocientos",
  "quinientos",
  "seiscientos",
  "setecientos",
  "ochocientos",
  "novecientos",
];

function convertHundreds(n) {
  n = Math.floor(n);
  if (n === 0) return "";
  if (n === 100) return "cien";

  const c = Math.floor(n / 100);
  const rem = n % 100;
  let res = c > 0 ? CENTENAS[c] : "";

  if (rem === 0) return res;
  if (res) res += " ";

  if (rem < 10) {
    res += UNIDADES[rem];
  } else if (rem < 20) {
    res += ESPECIALES[rem - 10];
  } else if (rem < 30) {
    if (rem === 20) {
      res += "veinte";
    } else {
      const vMap = {
        21: "veintiún",
        22: "veintidós",
        23: "veintitrés",
        24: "veinticuatro",
        25: "veinticinco",
        26: "veintiséis",
        27: "veintisiete",
        28: "veintiocho",
        29: "veintinueve",
      };
      res += vMap[rem];
    }
  } else {
    const d = Math.floor(rem / 10);
    const u = rem % 10;
    res += DECENAS[d] + (u > 0 ? ` y ${UNIDADES[u]}` : "");
  }

  return res;
}

function numberToSpanishWordsCOP(amount) {
  const num = Math.round(Number(amount) || 0);
  if (num === 0) return "Cero pesos M/CTE";

  const millions = Math.floor(num / 1000000);
  const thousands = Math.floor((num % 1000000) / 1000);
  const units = num % 1000;

  const parts = [];

  if (millions > 0) {
    if (millions === 1) {
      parts.push("un millón");
    } else {
      parts.push(`${convertHundreds(millions)} millones`);
    }
  }

  if (thousands > 0) {
    if (thousands === 1) {
      parts.push("mil");
    } else {
      parts.push(`${convertHundreds(thousands)} mil`);
    }
  }

  if (units > 0) {
    parts.push(convertHundreds(units));
  }

  let text = parts.join(" ").trim();
  const isExactMillions = millions > 0 && thousands === 0 && units === 0;
  const suffix =
    num === 1
      ? "peso M/CTE"
      : isExactMillions
      ? "de pesos M/CTE"
      : "pesos M/CTE";

  text = text.charAt(0).toUpperCase() + text.slice(1);
  return `${text} ${suffix}`;
}

function formatCOP(n) {
  const rounded = Math.round(Number(n) || 0);
  return "$" + rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

// ==================== IMAGE / PDF HELPERS ====================

function stripDataUrlPrefix(input) {
  if (!input || typeof input !== "string") return { base64: "", mimeType: "" };
  const match = input.match(/^data:([^;]+);base64,(.+)$/s);
  if (match) {
    return { mimeType: match[1].trim(), base64: match[2].trim() };
  }
  return { mimeType: "", base64: input.trim() };
}

/**
 * Extracts the largest embedded JPEG image from a PDF buffer (e.g. Chrome print-to-PDF of a receipt photo).
 * Pure JS, zero native dependencies.
 */
function extractEmbeddedJpegFromPdf(pdfBuffer) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 16) return null;
  let best = null;
  let pos = 0;

  while (pos < pdfBuffer.length - 4) {
    // JPEG SOI marker: FF D8 FF
    const start = pdfBuffer.indexOf(Buffer.from([0xff, 0xd8, 0xff]), pos);
    if (start === -1) break;

    // Find matching EOI marker: FF D9
    let searchEnd = start + 3;
    let end = -1;
    while (searchEnd < pdfBuffer.length - 1) {
      const candidate = pdfBuffer.indexOf(Buffer.from([0xff, 0xd9]), searchEnd);
      if (candidate === -1) break;
      end = candidate + 2;
      // Continue only if we haven't hit a PDF stream boundary ("endstream")
      const nextChunk = pdfBuffer
        .slice(end, Math.min(pdfBuffer.length, end + 30))
        .toString("latin1");
      if (nextChunk.includes("endstream") || nextChunk.trim().startsWith("end")) {
        break;
      }
      searchEnd = candidate + 2;
      // Avoid scanning way too far
      if (end - start > 15 * 1024 * 1024) break;
    }

    if (end > start + 2000) {
      const slice = pdfBuffer.slice(start, end);
      if (!best || slice.length > best.length) {
        best = slice;
      }
      pos = end;
    } else {
      pos = start + 3;
    }
  }

  return best;
}

function resolveEmbeddableImageBuffer(base64Input, explicitMime) {
  if (!base64Input) return null;
  const parsed = stripDataUrlPrefix(base64Input);
  const mime = (explicitMime || parsed.mimeType || "").toLowerCase();
  if (!parsed.base64) return null;

  const buf = Buffer.from(parsed.base64, "base64");
  if (!buf.length) return null;

  // Direct PNG or JPEG
  const isPng =
    mime.includes("png") ||
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47);
  const isJpg =
    mime.includes("jpeg") ||
    mime.includes("jpg") ||
    (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff);

  if (isPng) return { buffer: buf, ext: "png", mime: "image/png" };
  if (isJpg) return { buffer: buf, ext: "jpg", mime: "image/jpeg" };

  // PDF with embedded JPEG
  const isPdf =
    mime.includes("pdf") || buf.slice(0, 5).toString("latin1") === "%PDF-";
  if (isPdf) {
    const jpegBuf = extractEmbeddedJpegFromPdf(buf);
    if (jpegBuf) {
      return { buffer: jpegBuf, ext: "jpg", mime: "image/jpeg" };
    }
  }

  return null;
}

// ==================== GEMINI AI PARSING ====================

function getGeminiModels() {
  const apiKey = process.env.GEMINI_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "No se encontró GEMINI_KEY configurada en las variables de entorno del backend."
    );
  }
  const genAI = new GoogleGenerativeAI(apiKey);
  return {
    primary: genAI.getGenerativeModel({ model: "gemini-2.5-flash" }, { apiVersion: "v1" }),
    fallback: genAI.getGenerativeModel({ model: "gemini-2.0-flash" }, { apiVersion: "v1" }),
  };
}

async function runGeminiMultimodal(parts) {
  const { primary, fallback } = getGeminiModels();
  try {
    const res = await primary.generateContent(parts);
    return res.response.text();
  } catch (err) {
    await new Promise((r) => setTimeout(r, 1200));
    try {
      const res = await fallback.generateContent(parts);
      return res.response.text();
    } catch (fallbackErr) {
      throw new Error(
        `Error al analizar documento con IA: ${fallbackErr.message || err.message}`
      );
    }
  }
}

function parseJsonFromGeminiText(rawText) {
  if (!rawText) throw new Error("Respuesta vacía de la IA.");
  let cleaned = rawText.trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) cleaned = fenced[1].trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned);
}

function normalizeDateDDMMYYYY(raw) {
  if (!raw) return "";
  const s = String(raw).trim();
  // Match DD/MM/YYYY or DD/MM/YY or DD-MM-YYYY
  let m = s.match(/(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})/);
  if (m) {
    const dd = m[1].padStart(2, "0");
    const mm = m[2].padStart(2, "0");
    let yyyy = m[3];
    if (yyyy.length === 2) yyyy = "20" + yyyy;
    return `${dd}/${mm}/${yyyy}`;
  }
  // Match YYYY-MM-DD
  m = s.match(/(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})/);
  if (m) {
    return `${m[3].padStart(2, "0")}/${m[2].padStart(2, "0")}/${m[1]}`;
  }
  return s;
}

function normalizeAmountCOP(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.round(Math.abs(raw));
  }
  if (!raw) return 0;
  let s = String(raw).replace(/[^\d.,]/g, "").trim();
  if (!s) return 0;
  // Handle Colombian format like 274.000,00 or 274.000
  if (s.includes(",") && s.includes(".")) {
    // Assume last separator with 2 digits is decimal
    if (/,\d{2}$/.test(s)) {
      s = s.replace(/\./g, "").replace(/,\d{2}$/, "");
    } else if (/\.\d{2}$/.test(s)) {
      s = s.replace(/,/g, "").replace(/\.\d{2}$/, "");
    } else {
      s = s.replace(/[.,]/g, "");
    }
  } else if (/,\d{2}$/.test(s)) {
    s = s.replace(/,\d{2}$/, "").replace(/,/g, "");
  } else if (/\.\d{2}$/.test(s) && s.split(".").length === 2) {
    s = s.replace(/\.\d{2}$/, "");
  } else {
    s = s.replace(/[.,]/g, "");
  }
  const n = parseInt(s, 10);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function normalizeInvoiceNumber(raw) {
  if (!raw) return "";
  const cleaned = String(raw).trim().replace(/^n[°ºo\.]*\s*/i, "");
  if (!cleaned) return "";
  return cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
}

async function parseBankSupportWithAI(fileBase64, explicitMime) {
  const parsed = stripDataUrlPrefix(fileBase64);
  const mimeType = explicitMime || parsed.mimeType || "image/jpeg";
  if (!parsed.base64) {
    throw new Error("No se recibió el archivo del soporte bancario.");
  }

  const prompt = `Eres un asistente contable experto en comprobantes bancarios de Colombia (Bancolombia, Banco Caja Social, Davivienda, Nequi, Bre-B, Daviplata, BBVA, Nu, etc.).
Analiza esta imagen o PDF de una transferencia bancaria y extrae los datos EXACTOS en formato JSON estricto (sin comentarios ni texto adicional):
{
  "beneficiary_name": "Nombre del beneficiario / destinatario",
  "bank_name": "Nombre del banco destino",
  "destination_account": "Tipo y número de cuenta destino (ej. Cuenta de Ahorros XXXXX1052)",
  "origin_account": "Cuenta origen (ej. XXXXX8418)",
  "operation_type": "Transferencia Enviada",
  "status": "Exitosa",
  "payment_date": "DD/MM/YYYY",
  "payment_time": "HH:MM hs",
  "approval_number": "Número de aprobación o comprobante",
  "total_amount": 274000
}
Reglas:
- total_amount debe ser un número entero positivo en pesos colombianos (COP), sin signos ni decimales (ej: -$ 274.000,00 -> 274000).
- payment_date siempre en formato DD/MM/YYYY.
- Si algún campo no aparece en el comprobante, devuelve cadena vacía "" (o 0 para total_amount).`;

  const rawText = await runGeminiMultimodal([
    { text: prompt },
    {
      inlineData: {
        mimeType,
        data: parsed.base64,
      },
    },
  ]);

  const json = parseJsonFromGeminiText(rawText);
  return {
    beneficiary_name: String(json.beneficiary_name || "").trim(),
    bank_name: String(json.bank_name || "").trim(),
    destination_account: String(json.destination_account || "").trim(),
    origin_account: String(json.origin_account || "").trim(),
    operation_type: String(json.operation_type || "Transferencia Enviada").trim(),
    status: String(json.status || "Exitosa").trim(),
    payment_date: normalizeDateDDMMYYYY(json.payment_date || ""),
    payment_time: String(json.payment_time || "").trim(),
    approval_number: String(json.approval_number || "").trim(),
    total_amount: normalizeAmountCOP(json.total_amount),
  };
}

async function parseSingleInvoiceWithAI(fileItem) {
  const parsed = stripDataUrlPrefix(fileItem.base64 || fileItem.dataUrl || "");
  const mimeType = fileItem.mimeType || parsed.mimeType || "image/jpeg";
  if (!parsed.base64) {
    return {
      filename: fileItem.filename || "factura",
      error: "Archivo vacío",
      invoices: [],
    };
  }

  const prompt = `Eres un asistente contable experto en facturas, cuentas de cobro y remisiones de proveedores en Colombia (incluyendo facturas escritas a mano, tirillas POS o facturas electrónicas).
Analiza esta imagen o PDF. Puede contener UNA o VARIAS facturas/remisiones en la misma foto.
Devuelve ÚNICAMENTE un JSON estricto con esta estructura:
{
  "invoices": [
    {
      "number": "#22435",
      "date": "28/12/2026",
      "amount": 174000,
      "supplier_name": "Nombre del proveedor si aparece, sino vacío",
      "concept": "Pago de factura de proveedor",
      "items_summary": "Resumen muy breve (máx 60 chars) de productos si son legibles, ej: Fríjol de soya y empaques, o vacío"
    }
  ]
}
Reglas estrictas:
- number: número de factura o remisión con prefijo # (ej: #22435). Si hay prefijo de serie (ej FE-102), inclúyelo.
- date: fecha de la factura en formato DD/MM/YYYY (si el año es de 2 dígitos como 26, conviértelo a 2026).
- amount: VALOR TOTAL A PAGAR de la factura como número entero en COP (sin símbolos, sin puntos, sin centavos). Ejemplo: $174.000 -> 174000.
- concept: por defecto "Pago de factura de proveedor".
- items_summary: opcional y corto, solo para referencia del administrador.`;

  const rawText = await runGeminiMultimodal([
    { text: prompt },
    {
      inlineData: {
        mimeType,
        data: parsed.base64,
      },
    },
  ]);

  const json = parseJsonFromGeminiText(rawText);
  const list = Array.isArray(json.invoices) ? json.invoices : [json];

  return {
    filename: fileItem.filename || "factura",
    invoices: list
      .filter((inv) => inv && (inv.number || inv.amount || inv.date))
      .map((inv) => ({
        number: normalizeInvoiceNumber(inv.number || ""),
        date: normalizeDateDDMMYYYY(inv.date || ""),
        amount: normalizeAmountCOP(inv.amount),
        supplier_name: String(inv.supplier_name || "").trim(),
        concept: String(inv.concept || "Pago de factura de proveedor").trim() || "Pago de factura de proveedor",
        items_summary: String(inv.items_summary || "").trim(),
        source_file: fileItem.filename || "",
      })),
  };
}

// ==================== OFFICIAL KOKY FOOD PDF GENERATOR ====================

function getInvoicePeriod(invoices) {
  const dates = (invoices || [])
    .map((f) => String(f.date || "").trim())
    .filter(Boolean);
  if (dates.length === 0) return "";
  if (dates.length === 1) return dates[0];

  const toSortable = (d) => {
    const m = d.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!m) return d;
    return `${m[3]}-${m[2]}-${m[1]}`;
  };
  const sorted = [...dates].sort((a, b) => toSortable(a).localeCompare(toSortable(b)));
  if (sorted[0] === sorted[sorted.length - 1]) return sorted[0];
  return `${sorted[0]} al ${sorted[sorted.length - 1]}`;
}

function formatInvoiceNumbersList(invoices) {
  const nums = (invoices || [])
    .map((f) => String(f.number || "").trim())
    .filter(Boolean);
  if (nums.length === 0) return "N/A";
  if (nums.length === 1) return nums[0];
  if (nums.length === 2) return `${nums[0]} y ${nums[1]}`;
  return `${nums.slice(0, -1).join(", ")} y ${nums[nums.length - 1]}`;
}

async function generatePaymentVoucherPdfBuffer(voucherData, bankSupportImageBuffer) {
  return new Promise((resolve, reject) => {
    try {
      const logoPath = path.join(process.cwd(), "public", "logoBlue20.png");

      const invoices = (voucherData.invoices || []).map((inv) => ({
        number: normalizeInvoiceNumber(inv.number || "S/N"),
        date: normalizeDateDDMMYYYY(inv.date || ""),
        concept:
          String(inv.concept || "Pago de factura de proveedor").trim() ||
          "Pago de factura de proveedor",
        amount: normalizeAmountCOP(inv.amount),
      }));

      const invoicesSum = invoices.reduce((acc, f) => acc + f.amount, 0);
      const totalAmount =
        voucherData.total_amount && Number(voucherData.total_amount) > 0
          ? normalizeAmountCOP(voucherData.total_amount)
          : invoicesSum;
      const totalInWords =
        voucherData.total_in_words || numberToSpanishWordsCOP(totalAmount);

      const beneficiaryName = String(voucherData.beneficiary_name || "Proveedor").trim();
      const beneficiaryNit = String(voucherData.beneficiary_nit || "").trim();
      const bankName = String(voucherData.bank_name || "").trim();
      const destinationAccount = String(voucherData.destination_account || "").trim();
      const originAccount = String(voucherData.origin_account || "").trim();
      const operationType = String(
        voucherData.operation_type || "Transferencia Enviada"
      ).trim();
      const statusText = String(voucherData.status || "Exitosa").trim();
      const paymentDate = normalizeDateDDMMYYYY(voucherData.payment_date || "");
      const paymentTime = String(voucherData.payment_time || "").trim();
      const approvalNumber = String(voucherData.approval_number || "").trim();
      const notes = String(voucherData.notes || "").trim();

      const dateAndTime = paymentTime
        ? `${paymentDate} — ${paymentTime}`
        : paymentDate || new Date().toLocaleDateString("es-CO");

      const doc = new PDFDocument({
        size: "A4",
        margins: { top: 40, bottom: 25, left: 50, right: 50 },
        info: {
          Title: `Comprobante de Pago - Koky Food a ${beneficiaryName}`,
          Author: "Koky Food - Jonathan Barrios Brito",
          Subject: `Comprobante de pago por ${formatCOP(totalAmount)} COP${
            approvalNumber ? ` (Aprobación ${approvalNumber})` : ""
          }`,
        },
      });

      const chunks = [];
      doc.on("data", (c) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", (err) => reject(err));

      // Official Koky Food palette
      const GREEN = "#2e7d32";
      const GREEN_LIGHT = "#eef8f0";
      const GREEN_BORDER = "#c8e6c9";
      const DARK = "#222222";
      const TEXT = "#444444";
      const MUTED = "#777777";
      const LINE = "#e2e6ea";
      const ROW_ALT = "#f8faf9";

      const drawFooter = () => {
        const footerY = 776;
        doc
          .moveTo(50, footerY)
          .lineTo(545, footerY)
          .strokeColor(LINE)
          .lineWidth(0.6)
          .stroke();

        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .fillColor(DARK)
          .text("KOKY FOOD — COMPROBANTE DE PAGO", 50, footerY + 10, {
            width: 495,
            align: "center",
            lineBreak: false,
          });

        doc
          .font("Helvetica")
          .fontSize(8)
          .fillColor(MUTED)
          .text(
            "www.koky.food   |   somos@koky.food   |   WhatsApp: +57 301 944 7660",
            50,
            footerY + 23,
            { width: 495, align: "center", lineBreak: false }
          );
      };

      // ==================== HEADER ====================
      if (fs.existsSync(logoPath)) {
        doc.image(logoPath, 50, 38, { width: 165 });
      }
      doc
        .font("Helvetica")
        .fontSize(9.5)
        .fillColor("#555555")
        .text("Comida Saludable para Todos", 50, 82);

      // Emisor (left)
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(DARK)
        .text("PAGADOR / EMISOR:", 50, 106);
      doc
        .font("Helvetica-Bold")
        .fontSize(9.5)
        .fillColor(DARK)
        .text("KOKY FOOD — JONATHAN BARRIOS BRITO", 50, 118);
      doc
        .font("Helvetica")
        .fontSize(9)
        .fillColor(TEXT)
        .text("NIT: 101851851", 50, 131)
        .text("Dirección: Calle 119a 57-40", 50, 143)
        .text("Bogotá, Colombia", 50, 155);

      // Document Info (right)
      doc
        .font("Helvetica-Bold")
        .fontSize(15)
        .fillColor(GREEN)
        .text("COMPROBANTE DE PAGO", 300, 46, { width: 245, align: "right" });

      if (approvalNumber) {
        doc
          .font("Helvetica-Bold")
          .fontSize(9.5)
          .fillColor(DARK)
          .text(`Aprobación N°: ${approvalNumber}`, 300, 72, {
            width: 245,
            align: "right",
          });
      }

      doc
        .font("Helvetica")
        .fontSize(9)
        .fillColor(TEXT)
        .text(`Fecha de Pago: ${dateAndTime}`, 300, approvalNumber ? 87 : 74, {
          width: 245,
          align: "right",
        })
        .text(`Operación: ${operationType}`, 300, approvalNumber ? 101 : 88, {
          width: 245,
          align: "right",
        });

      // Status pill
      const badgeW = 136;
      const badgeX = 545 - badgeW;
      const badgeY = 117;
      doc
        .roundedRect(badgeX, badgeY, badgeW, 20, 4)
        .fillAndStroke(GREEN_LIGHT, GREEN_BORDER);
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(GREEN)
        .text(`ESTADO: ${statusText.toUpperCase()}`, badgeX, badgeY + 5.5, {
          width: badgeW,
          align: "center",
        });

      // Divider
      doc
        .moveTo(50, 174)
        .lineTo(545, 174)
        .strokeColor(LINE)
        .lineWidth(0.8)
        .stroke();

      // ==================== BENEFICIARIO & DETALLES BANCARIOS ====================
      const infoY = 186;

      // Left: Beneficiario
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(GREEN)
        .text("BENEFICIARIO (PAGADO A):", 50, infoY);
      doc
        .font("Helvetica-Bold")
        .fontSize(11)
        .fillColor(DARK)
        .text(beneficiaryName, 50, infoY + 13, { width: 250 });

      let benY = infoY + 29;
      doc.font("Helvetica").fontSize(9).fillColor(TEXT);
      if (beneficiaryNit) {
        doc.text(`CC / NIT: ${beneficiaryNit}`, 50, benY, { width: 250 });
        benY += 12.5;
      }
      if (bankName) {
        doc.text(`Banco Destino: ${bankName}`, 50, benY, { width: 250 });
        benY += 12.5;
      }
      if (destinationAccount) {
        doc.text(`Cuenta Destino: ${destinationAccount}`, 50, benY, { width: 250 });
        benY += 12.5;
      }

      // Right: Datos de la transferencia
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(GREEN)
        .text("DATOS DE LA TRANSFERENCIA:", 315, infoY);
      let trY = infoY + 14;
      doc.font("Helvetica").fontSize(9).fillColor(TEXT);
      if (originAccount) {
        doc.text(`Cuenta Origen: ${originAccount}`, 315, trY, { width: 230 });
        trY += 13;
      }
      doc.text(`Tipo de Operación: ${operationType}`, 315, trY, { width: 230 });
      trY += 13;
      if (approvalNumber) {
        doc.text(`N° de Aprobación: ${approvalNumber}`, 315, trY, { width: 230 });
        trY += 13;
      }

      // ==================== TABLA DE FACTURAS ====================
      let y = Math.max(benY, trY, 242) + 12;
      const countLabel =
        invoices.length === 1 ? "1 FACTURA" : `${invoices.length} FACTURAS`;
      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(DARK)
        .text(`RELACIÓN DE FACTURAS PAGADAS (${countLabel})`, 50, y);

      y += 16;
      doc
        .moveTo(50, y)
        .lineTo(545, y)
        .strokeColor(GREEN)
        .lineWidth(1.6)
        .stroke();

      const drawTableHeader = (headerY) => {
        doc.font("Helvetica-Bold").fontSize(8.5).fillColor(DARK);
        doc.text("ÍTEM", 55, headerY, { width: 32, align: "center" });
        doc.text("N° FACTURA", 95, headerY, { width: 85 });
        doc.text("FECHA FACTURA", 188, headerY, { width: 90, align: "center" });
        doc.text("CONCEPTO", 285, headerY, { width: 155 });
        doc.text("MONTO (COP)", 445, headerY, { width: 95, align: "right" });
        doc
          .moveTo(50, headerY + 14)
          .lineTo(545, headerY + 14)
          .strokeColor(LINE)
          .lineWidth(0.7)
          .stroke();
        return headerY + 17;
      };

      y = drawTableHeader(y + 8);

      const rowH = invoices.length <= 4 ? 23 : invoices.length <= 8 ? 20 : 18.5;

      invoices.forEach((f, idx) => {
        if (y + rowH > 730) {
          drawFooter();
          doc.addPage();
          y = 50;
          doc
            .moveTo(50, y)
            .lineTo(545, y)
            .strokeColor(GREEN)
            .lineWidth(1.6)
            .stroke();
          y = drawTableHeader(y + 8);
        }

        if (idx % 2 === 1) {
          doc.rect(50, y, 495, rowH).fill(ROW_ALT);
        }
        const ty = y + (rowH - 9) / 2;
        doc
          .font("Helvetica")
          .fontSize(9)
          .fillColor(MUTED)
          .text(String(idx + 1).padStart(2, "0"), 55, ty, {
            width: 32,
            align: "center",
          });
        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .fillColor(DARK)
          .text(f.number, 95, ty, { width: 85, ellipsis: true, lineBreak: false });
        doc
          .font("Helvetica")
          .fontSize(9)
          .fillColor(TEXT)
          .text(f.date || "—", 188, ty, { width: 90, align: "center" });
        doc
          .font("Helvetica")
          .fontSize(8.8)
          .fillColor(TEXT)
          .text(f.concept, 285, ty, {
            width: 155,
            ellipsis: true,
            lineBreak: false,
          });
        doc
          .font("Helvetica-Bold")
          .fontSize(9)
          .fillColor(DARK)
          .text(`${formatCOP(f.amount)} COP`, 445, ty, {
            width: 95,
            align: "right",
          });

        y += rowH;
        doc
          .moveTo(50, y)
          .lineTo(545, y)
          .strokeColor("#efefef")
          .lineWidth(0.5)
          .stroke();
      });

      // ==================== TOTAL SUMMARY BAR ====================
      y += 11;
      if (y + 42 > 750) {
        drawFooter();
        doc.addPage();
        y = 55;
      }

      doc
        .roundedRect(245, y, 300, 38, 5)
        .fillAndStroke(GREEN_LIGHT, GREEN_BORDER);

      doc
        .font("Helvetica-Bold")
        .fontSize(10)
        .fillColor(GREEN)
        .text("TOTAL PAGADO:", 258, y + 7);
      doc
        .font("Helvetica")
        .fontSize(7.6)
        .fillColor("#3a6b3e")
        .text(totalInWords, 258, y + 22, { width: 175, ellipsis: true, lineBreak: false });

      doc
        .font("Helvetica-Bold")
        .fontSize(13)
        .fillColor(GREEN)
        .text(`${formatCOP(totalAmount)} COP`, 418, y + 11.5, {
          width: 117,
          align: "right",
        });

      // ==================== CONSTANCIA + SOPORTE BANCARIO ====================
      let bottomY = y + 50;
      const hasSupport = Boolean(bankSupportImageBuffer && bankSupportImageBuffer.length > 0);
      const neededHeight = hasSupport ? 250 : 215;

      if (bottomY + neededHeight > 768) {
        drawFooter();
        doc.addPage();
        bottomY = 55;
      }

      const leftW = hasSupport ? 335 : 495;
      const boxH = hasSupport ? 124 : 96;

      // Build Constancia text cleanly
      const partsConstancia = [
        `Se certifica que el día ${paymentDate || dateAndTime}${
          paymentTime ? ` a las ${paymentTime}` : ""
        }, KOKY FOOD (Jonathan Barrios Brito) realizó ${operationType.toLowerCase()} ${statusText.toLowerCase()} por valor total de ${formatCOP(
          totalAmount
        )} COP (${totalInWords}) a favor de ${beneficiaryName}`,
      ];
      if (destinationAccount || bankName) {
        const destParts = [
          destinationAccount ? `la ${destinationAccount}` : "",
          bankName ? `del ${bankName}` : "",
        ]
          .filter(Boolean)
          .join(" ");
        partsConstancia.push(`, abonada a ${destParts}`);
      }
      if (originAccount) {
        partsConstancia.push(`, desde la cuenta origen ${originAccount}`);
      }
      if (approvalNumber) {
        partsConstancia.push(`, con número de aprobación ${approvalNumber}`);
      }
      partsConstancia.push(
        `, correspondiente a la cancelación total de ${
          invoices.length === 1
            ? "la factura relacionada"
            : `las ${invoices.length} facturas relacionadas`
        } en el presente comprobante.`
      );
      if (notes) {
        partsConstancia.push(` Nota: ${notes}`);
      }

      const constanciaText = partsConstancia.join("");

      doc
        .roundedRect(50, bottomY, leftW, boxH, 6)
        .fillAndStroke(GREEN_LIGHT, GREEN_BORDER);

      doc
        .font("Helvetica-Bold")
        .fontSize(9)
        .fillColor(GREEN)
        .text("CONSTANCIA DE PAGO Y TRANSFERENCIA:", 64, bottomY + 12);

      doc
        .font("Helvetica")
        .fontSize(8.6)
        .fillColor("#2b4f2e")
        .text(constanciaText, 64, bottomY + 27, {
          width: leftW - 28,
          lineGap: 2.2,
          align: "justify",
        });

      // Resumen de facturas canceladas
      const sigY = bottomY + boxH + 14;
      const summaryH = 54;
      doc
        .roundedRect(50, sigY, leftW, summaryH, 5)
        .fillAndStroke("#fafafa", LINE);
      doc
        .font("Helvetica-Bold")
        .fontSize(8.2)
        .fillColor(DARK)
        .text("RESUMEN DE FACTURAS CANCELADAS", 62, sigY + 10);

      const periodStr = getInvoicePeriod(invoices);
      doc
        .font("Helvetica")
        .fontSize(8.2)
        .fillColor(TEXT)
        .text(`Facturas: ${formatInvoiceNumbersList(invoices)}`, 62, sigY + 23, {
          width: leftW - 24,
          ellipsis: true,
          lineBreak: false,
        })
        .text(
          `${periodStr ? `Periodo facturado: ${periodStr}   |   ` : ""}Total documentos: ${
            invoices.length
          }`,
          62,
          sigY + 36,
          { width: leftW - 24, ellipsis: true, lineBreak: false }
        );

      // Signature block
      const signLineY = Math.min(sigY + summaryH + 34, 738);
      doc
        .moveTo(50, signLineY)
        .lineTo(235, signLineY)
        .strokeColor("#999999")
        .lineWidth(0.7)
        .stroke();
      doc
        .font("Helvetica-Bold")
        .fontSize(8.5)
        .fillColor(DARK)
        .text("JONATHAN BARRIOS BRITO", 50, signLineY + 5);
      doc
        .font("Helvetica")
        .fontSize(8)
        .fillColor(MUTED)
        .text("KOKY FOOD — Administración y Pagos", 50, signLineY + 16);

      // Right Column: Soporte Bancario
      if (hasSupport) {
        const cardX = 403;
        const cardW = 142;
        const availableH = Math.min(280, 762 - bottomY);
        const cardH = Math.max(210, availableH);

        doc
          .roundedRect(cardX, bottomY, cardW, cardH, 6)
          .fillAndStroke("#ffffff", "#d5dbe0");

        doc
          .font("Helvetica-Bold")
          .fontSize(7.5)
          .fillColor(MUTED)
          .text("SOPORTE BANCARIO", cardX, bottomY + 7, {
            width: cardW,
            align: "center",
          });

        try {
          doc.image(bankSupportImageBuffer, cardX + 8, bottomY + 19, {
            fit: [cardW - 16, cardH - 26],
            align: "center",
            valign: "center",
          });
        } catch (imgErr) {
          doc
            .font("Helvetica")
            .fontSize(8)
            .fillColor(MUTED)
            .text("Soporte adjunto", cardX + 10, bottomY + cardH / 2, {
              width: cardW - 20,
              align: "center",
            });
        }
      }

      drawFooter();
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

module.exports = createCoreService("api::payment-voucher.payment-voucher", () => ({
  numberToSpanishWordsCOP,
  formatCOP,
  normalizeDateDDMMYYYY,
  normalizeAmountCOP,
  normalizeInvoiceNumber,
  resolveEmbeddableImageBuffer,
  extractEmbeddedJpegFromPdf,
  parseBankSupportWithAI,
  parseSingleInvoiceWithAI,
  generatePaymentVoucherPdfBuffer,
}));
