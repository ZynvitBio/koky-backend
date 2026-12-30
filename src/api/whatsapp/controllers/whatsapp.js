// @ts-nocheck

"use strict";

const axios = require("axios");
const fs = require("fs");
const path = require("path");
const os = require("os");

const { GoogleGenerativeAI } = require("@google/generative-ai");

const phoneUtil =
  require("google-libphonenumber").PhoneNumberUtil.getInstance();

const KiraPrompts = require("./kiraPrompts");

const ProductService = require("./product-service");

const {
  isBSUID,
  normalizeWhatsAppTarget,
  isOwnBusinessPhone,
  buildWhatsappIdVariants,
  resolveOrCreateWhatsAppUser,
} = require("../../../utils/whatsapp-identity");

const { getNextBusinessDayInfo } = require("../../../utils/delivery-helper");

const genAI = new GoogleGenerativeAI(process.env.GEMINI_KEY);

const model = genAI.getGenerativeModel(
  {
    model: "gemini-2.5-flash",
  },
  { apiVersion: "v1" },
);

const fallbackModel = genAI.getGenerativeModel(
  {
    model: "gemini-2.0-flash",
  },
  { apiVersion: "v1" },
);

async function generateContentWithRetry(prompt) {
  try {
    return await model.generateContent(prompt);
  } catch (err) {
    console.warn(`⚠️ [Gemini 2.5 Flash] Fallo inicial (${err.message}). Reintentando en 1.5s...`);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    try {
      return await model.generateContent(prompt);
    } catch (retryErr) {
      console.warn(`⚠️ [Gemini 2.5 Flash] Segundo intento falló (${retryErr.message}). Usando respaldo gemini-2.0-flash...`);
      return await fallbackModel.generateContent(prompt);
    }
  }
}

// Set en memoria para deduplicar mensajes de webhook de WhatsApp y evitar respuestas múltiples
const processedMessageIds = new Set();

// Set en memoria para deduplicar comentarios de Instagram y evitar respuestas múltiples
const processedCommentIds = new Set();

function sanitizeKiraCourtesy(text) {
  if (!text || typeof text !== "string") return text;

  // 1. Redundancia 'De nada, [Nombre]. ¡Con gusto!' o similar al inicio
  text = text.replace(/^[¡!]?\s*de nada\s*[,.]?\s*([a-záéíóúñ\s]+)?[.!,]?\s*[\r\n]*\s*[¡!]?\s*con (?:mucho )?gusto[.!]?\s*/i, (match, name) => {
    const cleanName = name ? name.trim().replace(/^[.,\s]+|[.,\s!]+$/g, "") : "";
    return cleanName ? `¡Con gusto, ${cleanName}! ` : "¡Con gusto! ";
  });

  // 2. 'De nada, [Nombre]' al inicio
  text = text.replace(/^[¡!]?\s*de nada\s*[,.]?\s*([a-záéíóúñ\s]+)[.!,]?\s*/i, (match, name) => {
    const cleanName = name ? name.trim().replace(/^[.,\s]+|[.,\s!]+$/g, "") : "";
    return cleanName ? `¡Con gusto, ${cleanName}! ` : "¡Con gusto! ";
  });

  // 3. 'De nada' suelto al inicio
  text = text.replace(/^[¡!]?\s*de nada[.!,]?\s*/i, "¡Con gusto! ");

  // 4. Limpiar cualquier 'de nada' residual dentro del texto
  text = text.replace(/\bde nada\s*[,.]?\s*[¡!]?\s*con (?:mucho )?gusto\b/gi, "con gusto");
  text = text.replace(/\bde nada\b/gi, "con gusto");

  return text.trim();
}

// Utilidad unificada de zonas y cotizaciones de domicilio
const DeliveryQuote = require("../../../utils/delivery-quote");
const { resolveCheckoutDeliveryCost, quoteForChat, buildQuotePromptText,
        buildSectorListMessage, parseSectorReply, zoneCenter } = DeliveryQuote;

function getExtensionFromMime(mimeType) {
  const map = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "audio/mpeg": ".mp3",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/webm": ".webm",
    "audio/aac": ".aac",
    "audio/x-m4a": ".m4a",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/ogg": ".ogv",
    "application/pdf": ".pdf",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/vnd.ms-excel": ".xls",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
    "text/plain": ".txt"
  };
  return map[mimeType] || "";
}

async function downloadWhatsAppMedia(mediaId) {
  try {
    const token = process.env.WHATSAPP_TOKEN;
    if (!token) {
      throw new Error("WHATSAPP_TOKEN no está configurado.");
    }
    
    // 1. Obtener la URL del recurso desde Meta Graph API (v21.0)
    console.log(`📡 Consultando URL de medio WhatsApp para ID: ${mediaId}`);
    const metaResponse = await axios.get(
      `https://graph.facebook.com/v21.0/${mediaId}`,
      {
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    );
    const mediaUrl = metaResponse.data.url;
    const mimeType = metaResponse.data.mime_type;
    
    if (!mediaUrl) {
      throw new Error("No se obtuvo la URL de descarga del medio.");
    }

    // 2. Descargar el buffer binario usando la URL obtenida
    console.log(`📥 Descargando binario de medio desde: ${mediaUrl}`);
    const fileResponse = await axios.get(mediaUrl, {
      headers: {
        Authorization: `Bearer ${token}`
      },
      responseType: "arraybuffer"
    });

    const ext = getExtensionFromMime(mimeType);
    const fileName = `wa_media_${mediaId}${ext}`;

    return {
      buffer: Buffer.from(fileResponse.data),
      mimeType,
      fileName
    };
  } catch (error) {
    console.error("❌ Error en downloadWhatsAppMedia:", error.message);
    throw error;
  }
}

async function downloadMetaAttachment(url) {
  try {
    console.log(`📥 Descargando adjunto Meta de: ${url}`);
    const response = await axios.get(url, {
      responseType: "arraybuffer"
    });
    
    const mimeType = response.headers["content-type"] || "image/jpeg";
    const ext = getExtensionFromMime(mimeType);
    const fileName = `meta_attachment_${Date.now()}${ext}`;
    
    return {
      buffer: Buffer.from(response.data),
      mimeType,
      fileName
    };
  } catch (error) {
    console.error("❌ Error en downloadMetaAttachment:", error.message);
    throw error;
  }
}

async function saveAndUploadToStrapi(buffer, mimeType, originalName, relationId) {
  const tempDir = os.tmpdir();
  const tempFilePath = path.join(tempDir, originalName);
  
  try {
    // 1. Guardar buffer temporalmente
    fs.writeFileSync(tempFilePath, buffer);
    const stats = fs.statSync(tempFilePath);
    
    const fileData = {
      path: tempFilePath,
      filepath: tempFilePath,
      name: originalName,
      originalFilename: originalName,
      type: mimeType,
      mimetype: mimeType,
      size: stats.size,
    };

    console.log(`🚀 Subiendo adjunto a Strapi: ${originalName} (${stats.size} bytes)`);

    // 2. Subir el archivo usando el servicio de carga de Strapi
    const uploadService = strapi.plugin('upload').service('upload');
    const uploadedFiles = await uploadService.upload({
      data: {
        refId: relationId,
        ref: 'api::chat.chat',
        field: 'attachments',
      },
      files: fileData,
    });

    console.log(`✅ Archivo subido correctamente. ID de medio:`, uploadedFiles?.[0]?.id);
    return uploadedFiles;
  } catch (uploadErr) {
    console.error(`❌ Error en saveAndUploadToStrapi: ${uploadErr.message}`);
    throw uploadErr;
  } finally {
    // 3. Limpiar archivo temporal
    try {
      if (fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    } catch (e) {
      console.error("⚠️ No se pudo borrar el archivo temporal:", e.message);
    }
  }
}

async function geocodeAddress(address) {
  const apiKey = process.env.G_MAPS_BACKEND_KEY || process.env.G_MAPS_KEY;
  if (!apiKey) {
    throw new Error("Ni G_MAPS_BACKEND_KEY ni G_MAPS_KEY están configuradas.");
  }
  
  let queryAddress = address;
  const lower = address.toLowerCase();
  const hasCity = lower.includes("bogota") || lower.includes("bogotá") || lower.includes("chía") || lower.includes("chia") || lower.includes("cota") || lower.includes("cajica") || lower.includes("cajicá") || lower.includes("calera") || lower.includes("soacha");
  if (!hasCity) {
    queryAddress = `${address}, Bogotá, Colombia`;
  } else if (!lower.includes("colombia")) {
    queryAddress = `${address}, Colombia`;
  }

  const url = `https://maps.googleapis.com/maps/api/geocode/json`;
  const response = await axios.get(url, {
    params: {
      address: queryAddress,
      key: apiKey
    }
  });

  if (response.data.status === "ZERO_RESULTS") {
    return { success: false, reason: "NOT_FOUND" };
  }

  if (response.data.status !== "OK") {
    console.error(`❌ Google Maps API error (${response.data.status}): ${response.data.error_message || ''}`);
    return { success: false, reason: "API_ERROR" };
  }

  const location = response.data.results[0].geometry.location;
  const formattedAddress = response.data.results[0].formatted_address;
  return {
    success: true,
    lat: location.lat,
    lng: location.lng,
    formattedAddress: formattedAddress
  };
}

async function findLatestOrderForUser(from, user) {
  const filters = buildWhatsappIdVariants([from, user?.whatsapp_id, user?.social_id]).map((variant) => ({
    whatsapp_id: variant
  }));
  if (user?.id) filters.push({ users_permissions_users: { id: user.id } });

  if (filters.length === 0) return null;

  const lastOrders = await strapi.documents("api::order.order").findMany({
    filters: { $or: filters },
    sort: { id: "desc" },
    limit: 1
  });

  return lastOrders && lastOrders.length > 0 ? lastOrders[0] : null;
}

async function getOrderContextForUser(from, user) {
  try {
    const lastOrder = await findLatestOrderForUser(from, user);

    if (!lastOrder) {
      return "- El cliente no tiene pedidos registrados en el sistema actualmente.";
    }

    const statusMap = {
      'PENDING': '🟡 Pendiente (Recibido)',
      'PREPARING': '🥣 En Cocina (Procesando)',
      'READY': '🟠 Listo de Cocina (Listo para despacho)',
      'SHIPPED': '🔵 ENVIADO (En camino hacia tu dirección)',
      'DELIVERED': '🟢 ENTREGADO (Completado)',
      'CANCELLED': '🔴 Cancelado'
    };

    const paymentMap = {
      'APPROVED': '✅ PAGADO / APROBADO (YA ESTÁ PAGO - NO COBRAR NI PEDIR PAGO)',
      'PENDING': '⏳ PENDIENTE DE PAGO',
      'DECLINED': '❌ PAGO DECLINADO',
      'ERROR': '❌ ERROR EN PAGO'
    };

    const statusStr = statusMap[lastOrder.order_status] || lastOrder.order_status || 'PENDIENTE';
    const paymentStr = paymentMap[lastOrder.payment_status] || (lastOrder.payment_status || '⏳ PENDIENTE DE PAGO');
    const notesStr = lastOrder.shipping_notes ? ` (Notas de transporte/envío: ${lastOrder.shipping_notes})` : '';
    const dateStr = lastOrder.createdAt ? new Date(lastOrder.createdAt).toLocaleDateString('es-CO') : '';
    const courierStr = lastOrder.cabify_parcel_id ? 'Cabify Express' : 'Envíos Domicilio (Yango / Mensajero)';

    // Formatear la fecha de entrega real programada de esta orden
    let deliveryDateStr = 'No especificada';
    if (lastOrder.delivery_date) {
      try {
        const dParts = String(lastOrder.delivery_date).split('T')[0].split('-');
        if (dParts.length === 3) {
          const year = parseInt(dParts[0], 10);
          const month = parseInt(dParts[1], 10) - 1;
          const day = parseInt(dParts[2], 10);
          const dObj = new Date(year, month, day);
          const daysOfWeek = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
          const monthsOfYear = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
          deliveryDateStr = `${daysOfWeek[dObj.getDay()]} ${day} de ${monthsOfYear[month]}`;
        } else {
          deliveryDateStr = String(lastOrder.delivery_date);
        }
      } catch (dErr) {
        deliveryDateStr = String(lastOrder.delivery_date);
      }
    }

    return `Última Orden #${lastOrder.id}:
- Fecha de Creación: ${dateStr}
- Fecha de Entrega Programada: ${deliveryDateStr}
- Estado del Pedido: ${statusStr}${notesStr}
- Estado del Pago: ${paymentStr}
- Método de Pago: ${lastOrder.payment_method || 'No especificado'}
- Valor Total: $${Number(lastOrder.total_amount || 0).toLocaleString('es-CO')} COP
- Dirección de Entrega: ${lastOrder.shipping_address || 'Bogotá'}
- Método de Entrega: ${courierStr}`;
  } catch (err) {
    console.error("❌ Error construyendo orderContext para Kira:", err.message);
    return "- No se pudo recuperar la orden reciente del cliente.";
  }
}

function calculateScore(msgText, previousScore = 0) {

  let score = Number(previousScore) || 0;

  const text = msgText.toLowerCase();

  if (
    text.includes("quiero") ||
    text.includes("me interesa") ||
    text.includes("cómo entro") ||
    text.includes("precio") ||
    text.includes("comprar") ||
    text.includes("unirme")
  ) {
    score += 2;
  }

  if (
    text.includes("fundador") ||
    text.includes("miembro") ||
    text.includes("invitación")
  ) {
    score += 3;
  }

  if (text.includes("?")) {
    score += 1;
  }

  if (text.includes("no gracias") || text.includes("no me interesa")) {
    score -= 2;
  }

  if (score < 0) score = 0;

  if (score > 10) score = 10;

  return Math.floor(score);
}

function getWompiCheckoutUrl(totalAmount, ref) {
  const crypto = require("crypto");
  const publicKey = process.env.WOMPI_PUBLIC_KEY || 'pub_test_kB5ENAJ1QA4hPWZYlcrehcyjFrhQyUdq';
  const amountInCents = Math.round(totalAmount * 100);
  const integrityKey = process.env.wompiIntegrityKey || process.env.WOMPI_INTEGRITY_KEY;
  
  let signatureHex = "";
  if (integrityKey) {
    const concatString = `${ref}${amountInCents}COP${integrityKey}`;
    signatureHex = crypto.createHash("sha256").update(concatString).digest("hex");
  }
  
  return `https://checkout.wompi.co/p/?public-key=${publicKey}&currency=COP&amount-in-cents=${amountInCents}&reference=${ref}&redirect-url=https://wa.me/573019447660${signatureHex ? `&signature:integrity=${signatureHex}` : ""}`;
}

async function getDynamicPromptsData() {
  try {
    const rules = await strapi.entityService.findMany("api::kira-rule.kira-rule", {
      filters: { active: true }
    });
    const faqs = await strapi.entityService.findMany("api::faq.faq", {
      filters: { active: true }
    });

    const rulesStr = rules.map((r, i) => `${i + 1}. [Instrucción: ${r.description}] => ${r.instruction}`).join("\n");
    const faqsStr = faqs.map((f, i) => `${i + 1}. [Tema: ${f.topic}] => ${f.information}`).join("\n");

    return { rulesStr, faqsStr };
  } catch (e) {
    console.error("❌ Error obteniendo reglas/FAQs dinámicas:", e.message);
    return { rulesStr: "", faqsStr: "" };
  }
}

function getColombianHolidays(year) {
  const holidays = new Set();

  // 1. Festivos Fijos (No se trasladan)
  holidays.add(`${year}-01-01`); // Año Nuevo
  holidays.add(`${year}-05-01`); // Día del Trabajo
  holidays.add(`${year}-07-20`); // Independencia
  holidays.add(`${year}-08-07`); // Batalla de Boyacá
  holidays.add(`${year}-12-08`); // Inmaculada Concepción
  holidays.add(`${year}-12-25`); // Navidad

  // Helper para mover al siguiente lunes (Ley Emiliani)
  const getNextMondayStr = (month, day) => {
    const date = new Date(year, month - 1, day);
    const dayOfWeek = date.getDay(); // 0 = Dom, 1 = Lun, ...
    if (dayOfWeek === 1) {
      return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
    const daysToAdd = dayOfWeek === 0 ? 1 : 8 - dayOfWeek;
    date.setDate(date.getDate() + daysToAdd);
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  // 2. Festivos con fecha fija pero que se mueven al siguiente lunes
  holidays.add(getNextMondayStr(1, 6));   // Reyes Magos (6 Ene)
  holidays.add(getNextMondayStr(3, 19));  // San José (19 Mar)
  holidays.add(getNextMondayStr(6, 29));  // San Pedro y San Pablo (29 Jun)
  holidays.add(getNextMondayStr(7, 9));   // Virgen de Chiquinquirá (9 Jul - Nuevo Festivo Ley 2578)
  holidays.add(getNextMondayStr(8, 15));  // Asunción de la Virgen (15 Ago)
  holidays.add(getNextMondayStr(10, 12)); // Día de la Raza (12 Oct)
  holidays.add(getNextMondayStr(11, 1));  // Todos los Santos (1 Nov)
  holidays.add(getNextMondayStr(11, 11)); // Independencia de Cartagena (11 Nov)

  // 3. Festivos basados en la Pascua (Algoritmo Butcher-Oudin para el Domingo de Resurrección)
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const L = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * L) / 451);
  const month = Math.floor((h + L - 7 * m + 114) / 31);
  const day = ((h + L - 7 * m + 114) % 31) + 1;
  
  const easter = new Date(year, month - 1, day);

  const addDaysStr = (baseDate, days) => {
    const date = new Date(baseDate);
    date.setDate(baseDate.getDate() + days);
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  holidays.add(addDaysStr(easter, -3)); // Jueves Santo
  holidays.add(addDaysStr(easter, -2)); // Viernes Santo
  holidays.add(addDaysStr(easter, 43)); // Ascensión
  holidays.add(addDaysStr(easter, 64)); // Corpus Christi
  holidays.add(addDaysStr(easter, 71)); // Sagrado Corazón

  return holidays;
}

const KOKY_VACATION_DATES = new Set([
  "2026-12-31",
  "2027-01-01",
  "2027-01-02",
  "2027-01-03",
  "2027-01-04",
  "2027-01-05",
  "2027-01-06",
]);

// Vacaciones de soporte humano (del 31 de dic. al 5 de ene.; el 6 de enero vuelve a la normalidad)
const KOKY_SUPPORT_VACATION_DATES = new Set([
  "2026-12-31",
  "2027-01-01",
  "2027-01-02",
  "2027-01-03",
  "2027-01-04",
  "2027-01-05",
]);

function getBogotaDateKey(dateObj = new Date()) {
  const colTimeStr = dateObj.toLocaleString("en-US", { timeZone: "America/Bogota" });
  const colDate = new Date(colTimeStr);
  const yyyy = colDate.getFullYear();
  const mm = String(colDate.getMonth() + 1).padStart(2, "0");
  const dd = String(colDate.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function isSupportVacationDay(dateObj = new Date()) {
  return KOKY_SUPPORT_VACATION_DATES.has(getBogotaDateKey(dateObj));
}

function calculateNextDeliveryDate(baseDate = new Date()) {
  const bogotaDateStr = baseDate.toLocaleString("en-US", {
    timeZone: "America/Bogota",
  });
  const bogotaDate = new Date(bogotaDateStr);

  const dayOfWeek = bogotaDate.getDay(); // 0 = Domingo, 1 = Lunes, ..., 6 = Sábado
  const hour = bogotaDate.getHours();

  const isWeekend = (d) => d.getDay() === 0 || d.getDay() === 6;

  const isHoliday = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const dateStr = `${y}-${m}-${day}`;
    const holidays = getColombianHolidays(y);
    return holidays.has(dateStr) || KOKY_VACATION_DATES.has(dateStr);
  };

  let targetDate = new Date(bogotaDate);

  // Determinar si cae en ventana de fin de semana
  const isWeekendWindow =
    (dayOfWeek === 4 && hour >= 20) || // Jueves después de las 8 PM
    dayOfWeek === 5 || // Viernes todo el día
    dayOfWeek === 6 || // Sábado todo el día
    (dayOfWeek === 0 && hour < 20); // Domingo antes de las 8 PM

  if (isWeekendWindow) {
    // Pedidos en ventana de fin de semana se entregan el lunes inicialmente
    const daysToAdd =
      dayOfWeek === 4 ? 4 : dayOfWeek === 5 ? 3 : dayOfWeek === 6 ? 2 : 1;
    targetDate.setDate(bogotaDate.getDate() + daysToAdd);
  } else if (dayOfWeek === 0 && hour >= 20) {
    // Domingo después de las 8:00 PM se entrega el martes inicialmente
    targetDate.setDate(bogotaDate.getDate() + 2);
  } else {
    // Caso estándar de lunes a jueves
    if (hour < 20) {
      targetDate.setDate(bogotaDate.getDate() + 1); // Entrega mañana
    } else {
      targetDate.setDate(bogotaDate.getDate() + 2); // Entrega pasado mañana
    }
  }

  // Bucle para saltar fines de semana y festivos
  while (isWeekend(targetDate) || isHoliday(targetDate)) {
    targetDate.setDate(targetDate.getDate() + 1);
  }

  const daysNames = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  const monthsNames = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];

  const dayName = daysNames[targetDate.getDay()];
  const dayNum = targetDate.getDate();
  const monthName = monthsNames[targetDate.getMonth()];
  const yyyy = targetDate.getFullYear();
  const mm = String(targetDate.getMonth() + 1).padStart(2, "0");
  const dd = String(targetDate.getDate()).padStart(2, "0");

  const isoDate = `${yyyy}-${mm}-${dd}`;
  const todayStr = getBogotaDateKey(baseDate);
  // Aviso de vacaciones activo hasta el 5 de enero; el 6 de enero vuelve automáticamente a la normalidad para recibir pedidos del 7
  const isVacationWindow = isoDate === "2027-01-07" && todayStr <= "2027-01-05";

  return {
    isoDate,
    formatted: `${dayName} ${dayNum} de ${monthName}`,
    dayName: dayName,
    isVacationWindow,
  };
}

function isWithinSupportHours(dateObj = new Date()) {
  const now = dateObj instanceof Date ? dateObj : new Date(dateObj || Date.now());
  
  // Convertir fecha actual a la hora de Bogotá, Colombia (UTC-5)
  const colTimeStr = now.toLocaleString("en-US", { timeZone: "America/Bogota" });
  const colDate = new Date(colTimeStr);
  
  const day = colDate.getDay(); // 0 = Domingo, 1 = Lunes, ..., 6 = Sábado
  const hours = colDate.getHours();
  const minutes = colDate.getMinutes();
  const timeVal = hours * 60 + minutes; // Minutos del día transcurridos

  const yyyy = colDate.getFullYear();
  const mm = String(colDate.getMonth() + 1).padStart(2, '0');
  const dd = String(colDate.getDate()).padStart(2, '0');
  const dateKey = `${yyyy}-${mm}-${dd}`;

  // Obtener los festivos dinámicos para el año actual
  const holidays = getColombianHolidays(yyyy);

  // Si es festivo en Colombia o día de vacaciones de soporte (31 dic. al 5 ene.), no hay soporte humano en línea
  if (holidays.has(dateKey) || KOKY_SUPPORT_VACATION_DATES.has(dateKey)) {
    return false;
  }

  // Lunes a Viernes: 8:00 AM (480 minutos) a 6:00 PM (1080 minutos)
  if (day >= 1 && day <= 5) {
    return timeVal >= 480 && timeVal <= 1080;
  }
  
  // Sábado: 9:00 AM (540 minutos) a 1:00 PM (780 minutos)
  if (day === 6) {
    return timeVal >= 540 && timeVal <= 780;
  }
  
  // Domingo: no hay atención
  return false;
}

function getTransferMessage() {
  if (isSupportVacationDay()) {
    return `¡Listo! En este momento nuestro equipo humano se encuentra en receso de vacaciones (del 31 de diciembre al 5 de enero). Intentaremos responderte lo antes posible si hay disponibilidad; de lo contrario, te atenderemos con mucho gusto a partir del miércoles 6 de enero. Recuerda que puedes seguir haciendo tu pedido normalmente para entrega el jueves 7 de enero. ¡Felices fiestas! 🥦`;
  }
  const withinHours = isWithinSupportHours();
  return withinHours
    ? `¡Listo! Para darte la mejor respuesta, un compañero de nuestro equipo de carne y hueso revisará este chat de inmediato para ayudarte directamente. ¡Gracias por tu paciencia! 🥦`
    : `¡Listo! Para darte la mejor respuesta, un compañero de nuestro equipo revisará tu mensaje. Nuestro horario de atención habitual es de lunes a viernes de 8:00 AM a 6:00 PM y sábados de 9:00 AM a 1:00 PM. Fuera de este horario, intentamos responderte lo antes posible si hay disponibilidad; de lo contrario, te responderemos a primera hora del siguiente día hábil. ¡Gracias por tu paciencia! 🥦`;
}

function shouldTakeoverHuman(msgText) {
  const clean = msgText.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

  // 1. Palabras clave directas (sin doble sentido en este negocio, usando límites de palabra)
  const directKeywords = [
    "asesor", "asesora",
    "operador", "operadora",
    "supervisor", "supervisora",
    "representante",
    "agente",
    "atencion al cliente"
  ];
  
  const hasDirectKeyword = directKeywords.some(keyword => {
    const cleanKeyword = keyword.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const regex = new RegExp(`\\b${cleanKeyword}s?\\b`, 'i');
    return regex.test(clean);
  });
  
  if (hasDirectKeyword) return true;

  // 2. Frases explícitas para palabras con doble sentido (como "humano", "persona", "soporte", "alguien")
  const explicitPhrases = [
    "hablar con un humano",
    "necesito un humano",
    "hablar con alguien",
    "hablar con una persona",
    "necesito una persona",
    "humano por favor",
    "soporte por favor",
    "contacto humano",
    "hablar con soporte",
    "necesito soporte",
    "ayuda humana",
    "transferir a un humano",
    "conectarme con un humano",
    "hablar con un humano de verdad",
    "hablar con alguien real",
    "necesito hablar con alguien",
    "quiero hablar con alguien",
    "quiero un humano",
    "necesito ayuda de una persona",
    "tengo una indicacion",
    "solicitar reintegro",
    "solicitar reembolso"
  ];

  return explicitPhrases.some(phrase => {
    const cleanPhrase = phrase.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return clean.includes(cleanPhrase);
  });
}

function isOrderLogisticsConfirmation(msgText) {
  if (!msgText) return false;
  const clean = String(msgText)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "si todo correcto";
}

function isRescheduleAcceptance(msgText) {
  if (!msgText) return false;
  const clean = String(msgText)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "si recibir ese dia";
}

function isPartialDeliveryAcceptance(msgText) {
  if (!msgText) return false;
  const clean = String(msgText)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\w\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean === "recibir ese dia";
}

function isRecipeRequest(msgText) {
  if (!msgText) return false;
  const clean = msgText.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

  // Si contiene palabras de compra, despacho, fechas o precio, NO es solicitud exclusiva de recetario
  const logisticOrPurchaseWords = [
    "llega", "llegaria", "entreg", "cuand", "viernes", "lunes", "martes", "miercol", "jueves", "sabado", "domingo",
    "compr", "pedid", "pedir", "orden", "preci", "cuant", "cost", "cuest", "domicili", "envi", "pag", "tiend"
  ];
  const hasLogistics = logisticOrPurchaseWords.some(w => clean.includes(w));
  if (hasLogistics) return false;

  // Debe ser un mensaje corto (maximo 6 palabras) enfocado exclusivamente en pedir el recetario
  const wordCount = clean.split(/\s+/).filter(Boolean).length;
  if (wordCount > 6) return false;

  const recipeKeywords = [
    "receta",
    "recetas",
    "recetario",
    "libro",
    "libro de recetas",
    "libro de tofu",
    "libro de koky",
    "recetario koky",
    "link",
    "enlace",
    "link del recetario",
    "enlace del recetario",
    "quiero la receta",
    "quiero las recetas",
    "me pasas la receta",
    "enviame la receta",
    "enviame el recetario",
    "donde veo las recetas"
  ];

  return recipeKeywords.some(keyword => {
    const cleanKeyword = keyword.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const regex = new RegExp(`\\b${cleanKeyword}s?\\b`, 'i');
    return regex.test(clean);
  });
}

function getRandomRecipePrivateReply(username) {
  const handle = username ? `@${username.replace(/^@/, "")}` : "amigo";
  const messages = [
    `¡Hola ${handle}! Aquí tienes acceso exclusivo a nuestra colección de 500 recetas con tofu artesanal Koky. Ya liberamos las primeras 100 recetas en video con buscador interactivo: https://koky.food/recetas`,
    `¡Hola ${handle}! Bienvenido al recetario oficial de Koky Food. De nuestra colección de 500 recetas de tofu fresco, ya tienes disponibles las primeras 100 para cocinar hoy mismo: https://koky.food/recetas`,
    `¡Hola ${handle}! Ya puedes explorar el recetario interactivo de Koky. De nuestra colección de 500 recetas, hemos desbloqueado las primeras 100 con video y paso a paso: https://koky.food/recetas`,
    `¡Hola ${handle}! Te compartimos el recetario de Koky Food. Una colección de 500 preparaciones con tofu donde ya tienes acceso libre a las primeras 100 en video: https://koky.food/recetas`
  ];
  return messages[Math.floor(Math.random() * messages.length)];
}

function getRandomRecipePublicReply(username) {
  const handle = username ? `@${username.replace(/^@/, "")}` : "amigo";
  return `¡Listo ${handle}! Te hemos enviado un DM con el acceso al recetario.`;
}

module.exports = {
  async getOrCreateUser(
    identifier,
    waName,
    platform = "whatsapp",
    avatarUrl = null,
    handle = null,
    bsuid = null,
  ) {
    if (!identifier || identifier === "undefined" || identifier === "null" || !String(identifier).trim()) {
      throw new Error(`[getOrCreateUser] Identificador de usuario inválido: ${identifier}`);
    }

    if (platform === "whatsapp") {
      const resolved = await resolveOrCreateWhatsAppUser(strapi, {
        phone: identifier,
        bsuid: bsuid,
        name: waName,
        avatarUrl,
        handle,
      });
      if (!resolved) {
        throw new Error(`[getOrCreateUser] No se pudo resolver o crear el usuario WhatsApp: ${identifier}`);
      }
      return resolved;
    }

    let domain = "koky.food";

    if (platform === "instagram") domain = "instagram.koky";

    if (platform === "facebook") domain = "facebook.koky";

    const virtualEmail = `${identifier}@${domain}`;

    let user = await strapi.db.query("plugin::users-permissions.user").findOne({
      where: {
        $or: [{ email: virtualEmail }, { social_id: identifier }],
      },
    });

    if (!user) {
      const baseName = waName && String(waName).trim().length >= 3 ? String(waName).trim() : "Cliente Koky";
      const candidates = [baseName, `${baseName} (${identifier})`, `Cliente_${identifier}`];
      for (const candidateUsername of candidates) {
        try {
          user = await strapi.plugins["users-permissions"].services.user.add({
            username: candidateUsername,
            email: virtualEmail,
            password: "Password123!",
            confirmed: true,
            is_founder: false,
            whatsapp_id: null,
            avatar_url: avatarUrl,
            social_id: identifier,
            social_handle: handle,
            kira_active: true,
          });
          if (user) break;
        } catch (addErr) {
          const existingByEmail = await strapi.db.query("plugin::users-permissions.user").findOne({
            where: { email: virtualEmail },
          });
          if (existingByEmail) {
            user = existingByEmail;
            break;
          }
        }
      }
    } else {
      const updateData = {};

      if (avatarUrl && user.avatar_url !== avatarUrl)
        updateData.avatar_url = avatarUrl;

      if (waName && waName !== "Cliente" && String(waName).trim().length >= 3 && user.username !== waName) {
        const nameOwner = await strapi.db.query("plugin::users-permissions.user").findOne({
          where: { username: waName },
        });
        if (!nameOwner || Number(nameOwner.id) === Number(user.id)) {
          updateData.username = waName;
        }
      }

      if (handle && user.social_handle !== handle)
        updateData.social_handle = handle;

      if (Object.keys(updateData).length > 0) {
        user = await strapi.entityService.update(
          "plugin::users-permissions.user",
          user.id,
          {
            data: updateData,
          },
        );
      }
    }

    return user;
  },

  async sendWhatsAppMessage(phone_number_id, to, text) {
    const target = String(to).trim();
    const isBSUID = /^[a-zA-Z]{2}\./.test(target);
    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      text: { body: text },
    };
    if (isBSUID) {
      payload.recipient = target;
    } else {
      payload.to = target.replace(/\D/g, '');
    }

    try {
      await axios({
        method: "POST",
        url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
        data: payload,
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        },
      });
    } catch (err) {
      console.error("❌ Error enviando mensaje de WhatsApp:", err.response?.data || err.message);
    }
  },

  async notifyAdmins(phone_number_id, from, text) {
    const defaultAdmins = ["573007979419", "573017020038"];
    const envAdmins = (process.env.ADMIN_PHONE || "")
      .split(",")
      .map((p) => p.replace(/\D/g, "").trim())
      .filter(Boolean);
    const adminPhones = [...new Set([...defaultAdmins, ...envAdmins])];
    const cleanFrom = String(from || "").replace(/\D/g, "");

    await Promise.allSettled(
      adminPhones
        .filter((adminPhone) => adminPhone && adminPhone !== cleanFrom)
        .map((adminPhone) => this.sendWhatsAppMessage(phone_number_id, adminPhone, text))
    );
  },

  async buildCartFromNames(items) {
    try {
      const products = await strapi.entityService.findMany("api::product.product", {
        filters: { 
          active: true,
          stock: { $gt: 0 }
        },
        populate: { image: true }
      });

      let itemsToSave = [];
      let itemsTextList = [];
      let total = 0;

      for (const item of items) {
        const cleanItemName = item.name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
        const dbProd = products.find(p => {
          const cleanProdName = p.name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
          return cleanProdName === cleanItemName;
        });

        if (dbProd) {
          let imageUrl = "";
          if (dbProd.image && dbProd.image.url) {
            const path = dbProd.image.url;
            imageUrl = path.startsWith("http")
              ? path
              : `https://koky-backend-production.up.railway.app${path}`;
          }
          const qty = Number(item.quantity) || 1;
          const itemTotal = Number(dbProd.price) * qty;
          total += itemTotal;
          itemsTextList.push(`- ${qty}x ${dbProd.name} ($${Number(dbProd.price).toLocaleString('es-CO')} COP)`);
          itemsToSave.push({
            id: dbProd.id,
            name: dbProd.name,
            price: Number(dbProd.price),
            quantity: qty,
            image: imageUrl
          });
        }
      }

      if (itemsToSave.length === 0) return null;

      return {
        items: itemsToSave,
        subtotal: total,
        listText: itemsTextList.join("\n")
      };
    } catch (e) {
      console.error("❌ Error en buildCartFromNames:", e.message);
      return null;
    }
  },

  async sendDeliveryFlow(phone_number_id, to, listText, subtotal, prefillAddress) {
    const flowId = process.env.WHATSAPP_FLOW_ID;
    if (!flowId) {
      console.warn("⚠️ WHATSAPP_FLOW_ID no está configurada en las variables de entorno.");
      return;
    }
    const target = String(to).trim();
    const isBSUID = /^[a-zA-Z]{2}\./.test(target);

    // Datos del flow: si hay dirección pre-llenada, se incluye para que el formulario la muestre
    const flowScreenData = {
      cart_total_text: `Subtotal de comida: $${subtotal.toLocaleString('es-CO')} COP`,
      items_summary: `Detalles de tus productos:\n${listText}`
    };
    if (prefillAddress) {
      flowScreenData.prefill_address = prefillAddress;
    }

    const addressNotice = prefillAddress ? `\n📍 Dirección indicada: ${prefillAddress}` : "";
    const flowPayload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      type: "interactive",
      interactive: {
            type: "flow",
            header: {
              type: "text",
              text: "Confirmar Pedido"
            },
            body: {
              text: `Detalles de tu compra:\n${listText}\nTotal: $${subtotal.toLocaleString('es-CO')} COP${addressNotice}`
            },
            footer: {
              text: "Koky Food"
            },
            action: {
              name: "flow",
              parameters: {
                flow_message_version: "3",
                flow_token: `cart_${Date.now()}`,
                flow_id: flowId,
                flow_cta: "Confirmar Entrega",
                flow_action: "navigate",
                mode: process.env.WHATSAPP_FLOW_MODE || "published",
                flow_action_payload: {
                  screen: "DELIVERY_SCREEN",
                  data: flowScreenData
                }
              }
            }
          }
        };

    if (isBSUID) {
      flowPayload.recipient = target;
    } else {
      flowPayload.to = target.replace(/\D/g, '');
    }

    try {
      await axios({
        method: "POST",
        url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
        data: flowPayload,
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json"
        }
      });
    } catch (err) {
      console.error("❌ Error enviando Flow:", err.response?.data || err.message);
    }
  },

  async sendHousingConfirmation(phone_number_id, to, address, isAlreadyComplete) {
    const buttons = isAlreadyComplete 
      ? [
          {
            type: "reply",
            reply: {
              id: "btn_si",
              title: "👍 Sí, es correcta"
            }
          },
          {
            type: "reply",
            reply: {
              id: "btn_corregir",
              title: "✏️ Corregir"
            }
          }
        ]
      : [
          {
            type: "reply",
            reply: {
              id: "btn_casa",
              title: "🏠 Casa"
            }
          },
          {
            type: "reply",
            reply: {
              id: "btn_apto",
              title: "🏢 Apartamento"
            }
          },
          {
            type: "reply",
            reply: {
              id: "btn_corregir",
              title: "✏️ Corregir"
            }
          }
        ];

    const bodyText = isAlreadyComplete 
      ? `📍 Confirmemos tu dirección:\n👉 **${address}**\n\n¿Esta dirección y detalles de apartamento son correctos?`
      : `📍 Ubicamos tu dirección:\n👉 **${address}**\n\n¿Vives en una casa o en un apartamento?`;

    const target = String(to).trim();
    const isBSUID = /^[a-zA-Z]{2}\./.test(target);
    const btnPayload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      type: "interactive",
      interactive: {
        type: "button",
        body: {
          text: bodyText
        },
        action: {
          buttons: buttons
        }
      }
    };

    if (isBSUID) {
      btnPayload.recipient = target;
    } else {
      btnPayload.to = target.replace(/\D/g, '');
    }

    try {
      await axios({
        method: "POST",
        url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
        data: btnPayload,
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json"
        }
      });
    } catch (err) {
      console.error("❌ Error enviando botones de confirmación de vivienda:", err.response?.data || err.message);
      const fallbackText = isAlreadyComplete
        ? `📍 Confirmemos tu dirección:\n👉 **${address}**\n\n¿Es correcta? Responde con *Sí* o *Corregir*.`
        : `📍 Confirmemos tu dirección:\n👉 **${address}**\n\n¿Vives en una casa o apartamento? Responde con *Casa*, *Apartamento* o *Corregir*.`;
      await this.sendWhatsAppMessage(phone_number_id, to, fallbackText);
    }
  },

  async sendWompiPaymentLink(phone_number_id, to, orderId, listText, deliveryCost, totalAmount, address, details, checkoutUrl) {
    let messageBody = `¡Pedido recibido! 🥦 (Orden #${orderId})\n\n`;
    messageBody += `📋 **Detalles del Pedido:**\n${listText}\n\n`;
    messageBody += `🛵 **Envío:** $${deliveryCost.toLocaleString('es-CO')} COP\n`;
    messageBody += `💰 **Total Final:** $${totalAmount.toLocaleString('es-CO')} COP\n\n`;
    messageBody += `📍 **Dirección:** ${address}\n`;
    if (details) {
      messageBody += `🏢 **Detalles:** ${details}\n`;
    }
    messageBody += `\n💳 Completa tu pago seguro con Wompi (Nequi, Daviplata, PSE, Tarjeta) haciendo clic en el botón de abajo.`;

    const target = String(to).trim();
    const isBSUID = /^[a-zA-Z]{2}\./.test(target);
    const ctaPayload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      type: "interactive",
      interactive: {
        type: "cta_url",
        header: {
          type: "text",
          text: "Pago Seguro 💳"
        },
        body: {
          text: messageBody
        },
            footer: {
              text: "Koky Food"
            },
            action: {
              name: "cta_url",
              parameters: {
                display_text: "Pagar con Wompi",
                url: checkoutUrl
              }
            }
          }
        };

    if (isBSUID) {
      ctaPayload.recipient = target;
    } else {
      ctaPayload.to = target.replace(/\D/g, '');
    }

    try {
      await axios({
        method: "POST",
        url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
        data: ctaPayload,
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
          "Content-Type": "application/json"
        }
      });
    } catch (err) {
      console.error("❌ Error enviando link de pago de Wompi:", err.response?.data || err.message);
      await this.sendWhatsAppMessage(phone_number_id, to, messageBody + `\n\nEnlace de pago: ${checkoutUrl}`);
    }
  },

  async verify(ctx) {
    const verifyToken = "me_encanta_koky";

    const mode = ctx.query["hub.mode"];

    const token = ctx.query["hub.verify_token"];

    const challenge = ctx.query["hub.challenge"];

    if (mode && token && mode === "subscribe" && token === verifyToken) {
      ctx.status = 200;

      ctx.body = challenge;
    } else {
      ctx.status = 403;
    }
  },

  async receive(ctx) {
    const body = ctx.request.body;

    console.log("📥 Recibiendo webhook en backend...");

    ctx.status = 200;

    ctx.body = "EVENT_RECEIVED";

    setImmediate(async () => {
      try {
        // ==========================================

        // ECOISTEMA 1: WHATSAPP BUSINESS

        // ==========================================

        if (body.object === "whatsapp_business_account") {
          const entry = body.entry?.[0]?.changes?.[0]?.value;

          // 1. REPORTE DE ESTADO DE ENTREGA REAL DE META (delivered, read, failed)
          const statuses = entry?.statuses || [];

          for (const statusObj of statuses) {
            const recipient = statusObj.recipient_id || "Desconocido";
            const recipientUserId = statusObj.recipient_user_id || "Desconocido";
            const rawStatus = (statusObj.status || "").toLowerCase(); // sent, delivered, read, failed
            const statusName = rawStatus.toUpperCase();
            const wamid = statusObj.id;

            console.log(
              `📡 [Meta Delivery Report] ` +
              `ID: ${wamid} | ` +
              `Destinatario: ${recipient} | ` +
              `BSUID: ${recipientUserId} | ` +
              `Estado Real: ${statusName}`
            );

            let failureReason = null;
            if (statusObj.errors && statusObj.errors.length > 0) {
              const firstErr = statusObj.errors[0];
              failureReason = `${firstErr.code}: ${firstErr.title} - ${firstErr.message || ""}`;
              for (const err of statusObj.errors) {
                console.error(
                  `❌ [Meta Delivery FAILED] ` +
                  `Destinatario: ${recipient} | ` +
                  `BSUID: ${recipientUserId} | ` +
                  `Código: ${err.code} | ` +
                  `Motivo: ${err.title} - ${err.message || ""}`
                );
              }
            }

            // Actualizar trazabilidad de entrega en base de datos y emitir socket
            try {
              if (wamid) {
                const foundChats = await strapi.entityService.findMany('api::chat.chat', {
                  filters: { wamid: wamid },
                  populate: ['users_permissions_user'],
                  limit: 1
                });

                if (foundChats && foundChats.length > 0) {
                  const targetChat = foundChats[0];
                  await strapi.entityService.update('api::chat.chat', targetChat.id, {
                    data: {
                      delivery_status: rawStatus,
                      ...(failureReason ? { delivery_error: failureReason } : {})
                    }
                  });

                  if (strapi.io) {
                    strapi.io.emit('message_status_update', {
                      wamid: wamid,
                      chatId: targetChat.id,
                      status: rawStatus,
                      error: failureReason,
                      recipient: recipient,
                      userId: targetChat.users_permissions_user?.id
                    });
                  }
                } else {
                  if (strapi.io) {
                    strapi.io.emit('message_status_update', {
                      wamid: wamid,
                      status: rawStatus,
                      error: failureReason,
                      recipient: recipient
                    });
                  }
                }
              }
            } catch (statusUpdateErr) {
              console.warn('⚠️ Error actualizando estado de entrega en DB:', statusUpdateErr.message);
            }
          }

          const message = entry?.messages?.[0];

          const contact = entry?.contacts?.[0];

          if (message) {
            // Deduplicar webhooks duplicados usando el ID único del mensaje de WhatsApp
            const messageId = message.id;
            if (messageId) {
              if (processedMessageIds.has(messageId)) {
                console.log(`⚠️ Webhook duplicado ignorado para el mensaje ID: ${messageId}`);
                return;
              }
              processedMessageIds.add(messageId);
              
              // Limitar tamaño para evitar fugas de memoria
              if (processedMessageIds.size > 1000) {
                const oldestId = processedMessageIds.values().next().value;
                processedMessageIds.delete(oldestId);
              }
            }

            const phone_number_id = process.env.ID_PHONE_WS?.trim() || entry.metadata?.phone_number_id || "1037050959491352";

            // Priorizar siempre el teléfono real (message.from / contact.wa_id) sobre el BSUID, pero guardar ambos para unificar el chat
            const phoneFrom = message.from || contact?.wa_id || null;
            const bsuidFrom = message.from_user_id || message.user_id || contact?.user_id || null;
            const from = normalizeWhatsAppTarget(phoneFrom) || (bsuidFrom ? String(bsuidFrom).trim() : null);

            if (!from || from === "undefined") {
              console.warn("⚠️ [WhatsApp Webhook] Mensaje recibido sin remitente identificable:", JSON.stringify(message));
              return;
            }

            const waName = contact?.profile?.name || "Cliente Koky";

            let user = await this.getOrCreateUser(from, waName, "whatsapp", null, null, bsuidFrom);
            user = await strapi.entityService.update(
              "plugin::users-permissions.user",
              user.id,
              { data: { unread: true } }
            );

            let rawText = message.text?.body || message.button?.text || "";
            let buttonId = "";
            if (message.type === "interactive" && message.interactive?.type === "button_reply") {
              rawText = message.interactive.button_reply.title || "";
              buttonId = message.interactive.button_reply.id || "";
            }

            // --- DETECCION DE MEDIOS WHATSAPP ---
            let mediaAttachmentId = null;
            let mediaType = null;
            let mediaMimeType = null;
            if (["image", "document", "audio", "video", "sticker", "voice"].includes(message.type)) {
              const mediaObj = message[message.type];
              if (mediaObj && mediaObj.id) {
                mediaAttachmentId = mediaObj.id;
                mediaType = message.type;
                mediaMimeType = mediaObj.mime_type;
                
                if (mediaObj.caption) {
                  rawText = mediaObj.caption;
                } else {
                  const typeLabels = {
                    image: "📷 Imagen",
                    document: "📄 Documento",
                    audio: "🎵 Audio",
                    voice: "🎙️ Nota de voz",
                    video: "🎥 Video",
                    sticker: "🎨 Sticker"
                  };
                  rawText = typeLabels[message.type] || `📎 Archivo adjunto (${message.type})`;
                }
              }
            }


            // Si el mensaje es una URL de WhatsApp (wa.me o api.whatsapp.com), extraemos el texto predefinido
            if (rawText && (rawText.includes("wa.me") || rawText.includes("api.whatsapp.com"))) {
              try {
                let urlString = rawText.trim();
                if (!urlString.startsWith("http://") && !urlString.startsWith("https://")) {
                  urlString = "https://" + urlString;
                }
                const urlObj = new URL(urlString);
                const textParam = urlObj.searchParams.get("text");
                if (textParam) {
                  rawText = decodeURIComponent(textParam);
                }
              } catch (e) {
                // Si falla el parseo, dejamos el texto original
              }
            }

            // Obtener el estado real del usuario de la base de datos para verificar si la IA está activa
            const dbUser = await strapi.db.query("plugin::users-permissions.user").findOne({
              where: { id: user.id }
            });
            const isKiraActive = dbUser && dbUser.kira_active !== false && dbUser.kira_active !== 0 && dbUser.kira_active !== '0';

            // --- NOTIFICACIONES AL ADMINISTRADOR (Mensajes ordinarios) ---
            if (!shouldTakeoverHuman(rawText)) {
              const header = isKiraActive ? "💬 *Mensaje para Kira*" : "👤 *Mensaje para Humano*";
              const note = isKiraActive ? "" : "\n\n_Nota: Kira está desactivada en este chat._";
              const infoMsg = `${header}\n\n*Cliente:* ${waName} (${from})\n*Mensaje:* "${rawText}"${note}`;
              await this.notifyAdmins(phone_number_id, from, infoMsg);
            }

            // --- CAPA 1: Interceptador de Handoff Humano por Código (WhatsApp) ---
            if (isKiraActive && shouldTakeoverHuman(rawText)) {
              console.log(`⚠️ Cliente WhatsApp ${from} solicita hablar con un humano. Pausando bot Kira.`);
              
              user = await strapi.entityService.update(
                "plugin::users-permissions.user",
                user.id,
                { data: { kira_active: false } }
              );

              // NOTIFICACIÓN AL ADMINISTRADOR
              const alertMsg = `🚨 *Solicitud de Atención Humana*\n\nEl cliente *${waName}* (${from}) solicita hablar con un humano.\n\n*Último mensaje:* "${rawText}"\n\n_Kira ha sido pausada en este chat. Por favor, asume la conversación._`;
              await this.notifyAdmins(phone_number_id, from, alertMsg);

              const chatMsg = await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: from,
                  message: rawText,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              if (mediaAttachmentId) {
                setImmediate(async () => {
                  try {
                    const mediaInfo = await downloadWhatsAppMedia(mediaAttachmentId);
                    await saveAndUploadToStrapi(
                      mediaInfo.buffer,
                      mediaInfo.mimeType,
                      mediaInfo.fileName,
                      chatMsg.id
                    );
                    if (strapi["io"]) {
                      strapi["io"].emit("new_message", { userId: user.id });
                    }
                  } catch (err) {
                    console.error("❌ Error descargando/subiendo adjunto de WhatsApp:", err.message);
                  }
                });
              }


              const transferMessage = getTransferMessage();
              await this.sendWhatsAppMessage(phone_number_id, from, transferMessage);

              await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: "Kira",
                  message: transferMessage,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              if (strapi["io"]) {
                strapi["io"].emit("new_message", { userId: user.id });
              }

              return;
            }

            let isSystemInteractive = false;
            let systemInteractiveResponse = "";
            let skipStateMachine = false;

            // 1. Procesar carritos de compras nativos de WhatsApp
            if (message.type === "order" && message.order) {
              skipStateMachine = true;
              const items = message.order.product_items || [];
              let itemsTextList = [];
              let itemsToSave = [];
              let total = 0;

              for (const item of items) {
                const retailerId = item.product_retailer_id;
                const quantity = Number(item.quantity) || 1;

                const product = await strapi.db.query("api::product.product").findOne({
                  where: {
                    $or: [
                      { sku: retailerId },
                      { id: isNaN(Number(retailerId)) ? -1 : Number(retailerId) }
                    ]
                  },
                  populate: { image: true }
                });

                if (product) {
                  let imageUrl = "";
                  if (product.image && product.image.url) {
                    const path = product.image.url;
                    imageUrl = path.startsWith("http")
                      ? path
                      : `https://koky-backend-production.up.railway.app${path}`;
                  }

                  const itemTotal = Number(product.price) * quantity;
                  total += itemTotal;
                  itemsTextList.push(`- ${quantity}x ${product.name} ($${Number(product.price).toLocaleString('es-CO')} COP)`);
                  itemsToSave.push({
                    id: product.id,
                    name: product.name,
                    price: Number(product.price),
                    quantity: quantity,
                    image: imageUrl
                  });
                } else {
                  itemsTextList.push(`- ${quantity}x Producto ID: ${retailerId}`);
                  itemsToSave.push({
                    id: retailerId,
                    name: `Producto ID: ${retailerId}`,
                    price: 0,
                    quantity: quantity
                  });
                }
              }

              const listText = itemsTextList.join("\n");
              rawText = `🛒 [Carrito enviado]\n${listText}\nTotal: $${total.toLocaleString('es-CO')} COP`;

              // Buscar historial de pedidos del cliente para ver si tiene direcciones registradas
              const pastOrderFilters = buildWhatsappIdVariants([from]).map((variant) => ({
                whatsapp_id: variant
              }));
              const pastOrders = await strapi.db.query("api::order.order").findMany({
                where: {
                  $or: pastOrderFilters
                },
                orderBy: { createdAt: "desc" },
                limit: 50
              });

              const uniqueAddresses = [];
              const seenAddresses = new Set();
              for (const order of pastOrders) {
                if (order.shipping_address) {
                  const normalized = order.shipping_address.trim().toLowerCase();
                  if (!seenAddresses.has(normalized)) {
                    seenAddresses.add(normalized);
                    uniqueAddresses.push({
                      address: order.shipping_address,
                      latitude: Number(order.shipping_latitude),
                      longitude: Number(order.shipping_longitude),
                      notes: order.shipping_notes || ""
                    });
                    if (uniqueAddresses.length >= 5) break;
                  }
                }
              }

              user.kira_score = {
                ...user.kira_score,
                active_cart: {
                  items: itemsToSave,
                  subtotal: total,
                  listText: listText
                }
              };

              if (uniqueAddresses.length > 0) {
                // Guardar las direcciones temporales y esperar selección por chat
                user.kira_score.temp_addresses = uniqueAddresses;
                user.kira_score.checkout_state = "AWAITING_ADDRESS_SELECTION";
                
                await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                  data: { kira_score: user.kira_score }
                });

                const addressOptions = uniqueAddresses.map((addr, idx) => `${idx + 1}️⃣ **${addr.address}**`).join("\n");
                systemInteractiveResponse = `¡Recibí tu pedido! 🛒\n\n¿A qué dirección lo enviamos?\n\n${addressOptions}\n\nResponde con el número de la dirección (ej. 1), o escribe **"Nueva"** para enviar a otra dirección.`;
                isSystemInteractive = true;

                setImmediate(async () => {
                  await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                });
              } else {
                // No hay direcciones previas, enviar el Flow de una vez
                user.kira_score.checkout_state = "AWAITING_FLOW_SUBMISSION";
                
                await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                  data: { kira_score: user.kira_score }
                });

                const flowId = process.env.WHATSAPP_FLOW_ID;
                if (flowId) {
                  systemInteractiveResponse = `¡Recibí tu pedido! 🛒\n\nPor favor, completa tus datos de entrega presionando el botón "Confirmar Entrega" aquí abajo.`;
                  isSystemInteractive = true;

                  setImmediate(async () => {
                    try {
                      const targetFrom = String(from).trim();
                      const isBSUID = /^[a-zA-Z]{2}\./.test(targetFrom);
                      const flowPayload = {
                        messaging_product: "whatsapp",
                        recipient_type: "individual",
                        type: "interactive",
                        interactive: {
                          type: "flow",
                          header: {
                            type: "text",
                            text: "Confirmar Pedido"
                          },
                          body: {
                            text: `Detalles de tu compra:\n${listText}\nTotal: $${total.toLocaleString('es-CO')} COP`
                          },
                          footer: {
                            text: "Koky Food"
                          },
                          action: {
                            name: "flow",
                            parameters: {
                              flow_message_version: "3",
                              flow_token: `cart_${Date.now()}`,
                              flow_id: flowId,
                              flow_cta: "Confirmar Entrega",
                              flow_action: "navigate",
                              mode: process.env.WHATSAPP_FLOW_MODE || "published",
                              flow_action_payload: {
                                screen: "DELIVERY_SCREEN",
                                data: {
                                cart_total_text: `Subtotal de comida: $${total.toLocaleString('es-CO')} COP`,
                                items_summary: `Detalles de tus productos:\n${listText}`
                                }
                              }
                            }
                          }
                        }
                      };

                      if (isBSUID) {
                        flowPayload.recipient = targetFrom;
                      } else {
                        flowPayload.to = targetFrom.replace(/\D/g, '');
                      }

                      await axios({
                        method: "POST",
                        url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
                        data: flowPayload,
                        headers: {
                          Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                          "Content-Type": "application/json"
                        }
                      });
                    } catch (err) {
                      console.error("❌ Error enviando Flow:", err.response?.data || err.message);
                    }
                  });
                } else {
                  systemInteractiveResponse = `¡Recibí tu pedido! 🛒\n\nPronto te contactaremos por aquí para confirmar la entrega. ¡Gracias por elegir Koky! 🥦`;
                  isSystemInteractive = true;

                  setImmediate(async () => {
                    await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                  });
                }
              }
            }
            // 2. Procesar respuestas de WhatsApp Flows
            else if (message.type === "interactive" && message.interactive?.type === "nfm_reply") {
              skipStateMachine = true;
              const flowReply = message.interactive.nfm_reply;
              try {
                const responseData = JSON.parse(flowReply.response_json);
                console.log("📥 Flow Response Data:", responseData);

                // --- PROCESAR RESPUESTA DE EDICIÓN DE DIRECCIÓN / APARTAMENTO ---
                if (responseData.order_id || responseData.flow_type === "edit_address_details") {
                  const orderId = responseData.order_id;
                  const newNotes = responseData.shipping_notes || "";
                  const newAddress = responseData.shipping_address || "";

                  // Buscar la orden en la base de datos de Strapi
                  const order = await strapi.entityService.findOne("api::order.order", orderId);
                  if (order) {
                    await strapi.entityService.update("api::order.order", order.id, {
                      data: {
                        shipping_notes: newNotes || order.shipping_notes,
                        shipping_address: newAddress || order.shipping_address
                      }
                    });

                    // Enviar confirmación al cliente por WhatsApp
                    const confirmMsg = `✅ *¡Datos actualizados con éxito!*\n\nHemos actualizado tus detalles de entrega para la orden *#${orderId}*:\n\n📍 *Dirección:* ${newAddress || order.shipping_address}\n🏢 *Notas/Apto:* ${newNotes || "Ninguno"}\n\nTu pedido sigue su curso normal. ¡Gracias!`;
                    await this.sendWhatsAppMessage(phone_number_id, from, confirmMsg);

                    // Registrar en la colección de chats para la bandeja omnicanal
                    await strapi.entityService.create("api::chat.chat", {
                      data: {
                        sender: "Kira",
                        message: confirmMsg,
                        timestamp: new Date(),
                        publishedAt: new Date(),
                        users_permissions_user: user.id
                      }
                    });

                    // Emitir actualización por websocket para refrescar la vista al operador al instante
                    if (strapi.io) {
                      strapi.io.emit("new_chat_message", {
                        sender: "Kira",
                        message: confirmMsg,
                        timestamp: new Date(),
                        whatsapp_id: from
                      });
                    }
                  } else {
                    console.error(`❌ Orden #${orderId} no encontrada al procesar Flow de edición.`);
                  }
                  return;
                }
                
                const name = responseData.customer_name || waName;
                const address = responseData.shipping_address;
                const notes = responseData.shipping_notes || "";
                const paymentMethod = "wompi"; // Forzar pago con Wompi

                const activeCart = user.kira_score?.active_cart;
                if (!activeCart) {
                  throw new Error("No hay un carrito activo para este usuario.");
                }

                // 1. Geocodificar la dirección usando Google Maps exclusivamente para obtener lat/lng
                let lat = 4.6976;
                let lng = -74.0617;
                let isAddressReal = true;

                try {
                  const geocoded = await geocodeAddress(address);
                  if (geocoded.success) {
                    lat = geocoded.lat;
                    lng = geocoded.lng;
                  } else {
                    isAddressReal = false;
                  }
                } catch (geocodeErr) {
                  console.error("Error de red/sistema en geocodeAddress:", geocodeErr.message);
                }

                if (!isAddressReal) {
                  // Activar flujo de tolerancia por localidad
                  user.kira_score.checkout_state = "AWAITING_LOCALITY";
                  user.kira_score.temp_checkout = {
                    customer_name: name,
                    shipping_address: address, // Conservamos la dirección tal cual la escribió
                    shipping_notes: notes,
                    latitude: 4.6976, // Ubicación temporal de Bogotá Centro
                    longitude: -74.0617,
                    manual_address: true,
                    active_cart: {
                      items: activeCart.items,
                      subtotal: activeCart.subtotal,
                      listText: activeCart.listText
                    }
                  };
                  
                  await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                    data: { kira_score: user.kira_score }
                  });

                  const localityMsg = buildSectorListMessage(
                    "📍 No pudimos ubicar tu dirección automáticamente. Elige el sector más cercano:"
                  );
                  await this.sendWhatsAppMessage(phone_number_id, from, localityMsg);
                  systemInteractiveResponse = `Dirección no geocodificada. Preguntando localidad al usuario en chat.`;
                  isSystemInteractive = true;
                  return;
                }

                // Guardar los datos en el checkout temporal conservando la dirección exacta del cliente
                user.kira_score.temp_checkout = {
                  customer_name: name,
                  shipping_address: address,
                  latitude: Number(lat),
                  longitude: Number(lng),
                  shipping_notes: notes,
                  active_cart: {
                    items: activeCart.items,
                    subtotal: activeCart.subtotal,
                    listText: activeCart.listText
                  }
                };

                // Detección inteligente de apartamento/casa en el texto de dirección escrito
                let displayAddress = address;
                if (notes && !displayAddress.toLowerCase().includes(notes.toLowerCase())) {
                  displayAddress = `${address} (${notes})`;
                }

                const cleanAddress = `${address} ${notes}`.toLowerCase();
                const hasApartmentInfo = /\b(apt|apto|apartamento|dep|depto|casa\s*\d+|casa\s*[a-z]|torre|bloque|interior|int|conjunto|edificio|edif)\b/i.test(cleanAddress);

                if (hasApartmentInfo) {
                  user.kira_score.checkout_state = "AWAITING_SIMPLE_CONFIRMATION";
                  await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                    data: { kira_score: user.kira_score }
                  });
                  await this.sendHousingConfirmation(phone_number_id, from, displayAddress, true);
                } else {
                  user.kira_score.checkout_state = "AWAITING_HOUSING_TYPE";
                  await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                    data: { kira_score: user.kira_score }
                  });
                  await this.sendHousingConfirmation(phone_number_id, from, displayAddress, false);
                }

                systemInteractiveResponse = `Dirección recibida: ${displayAddress}. Esperando confirmación del cliente en chat.`;
                isSystemInteractive = true;
              } catch (e) {
                console.error("❌ Error en nfm_reply:", e.message);
                rawText = `📋 [Formulario completado (Error al procesar pedido)]`;
              }
            }

            const msgText = rawText.toLowerCase().trim();

            console.log("🔍 Procesando mensaje de:", phone_number_id);

            try {
              // 3. Máquina de estados para selección de dirección y pago en chat
              if (!skipStateMachine && user.kira_score && user.kira_score.checkout_state) {
                const checkoutState = user.kira_score.checkout_state;

                if (checkoutState === "AWAITING_LOCALITY") {
                  const sectorReply = parseSectorReply(rawText);
                  if (!sectorReply) {
                    const retryMsg = `❌ No reconocimos ese sector. Por favor escribe el *número* de la lista o el nombre de tu barrio.`;
                    await this.sendWhatsAppMessage(phone_number_id, from, retryMsg);
                    return;
                  }

                  // Zona ambigua: varios sectores de la misma localidad → pedir que aclare
                  if (sectorReply.ambiguous) {
                    const opts = sectorReply.ambiguous;
                    const retryMsg = buildSectorListMessage(
                      `Hay varios sectores en esa localidad. Por favor elige el tuyo:`,
                      opts
                    );
                    await this.sendWhatsAppMessage(phone_number_id, from, retryMsg);
                    return;
                  }

                  const selectedZone = sectorReply.zone;
                  const temp = user.kira_score.temp_checkout;
                  if (!temp) {
                    throw new Error("No se encontraron detalles temporales del checkout.");
                  }

                  // Guardar datos del sector en el checkout temporal
                  const zoneC = zoneCenter(selectedZone);
                  temp.latitude = zoneC ? zoneC.lat : DeliveryQuote.KITCHEN.lat;
                  temp.longitude = zoneC ? zoneC.lon : DeliveryQuote.KITCHEN.lon;
                  temp.delivery_cost = selectedZone.price;
                  temp.manual_address = true;
                  temp.locality_name = selectedZone.label;
                  user.kira_score.temp_checkout = temp;

                  // Formatear dirección para confirmación
                  const formattedAddress = `${temp.shipping_address} (${selectedZone.label})`;
                  const confirmMsg = `📍 Dirección registrada: *${formattedAddress}*\nEnvío aprox.: *$${selectedZone.price.toLocaleString("es-CO")} COP*`;
                  
                  const cleanAddressLoc = temp.shipping_address.toLowerCase();
                  const hasApartmentInfoLoc = /\b(apt|apto|apartamento|dep|depto|casa\s*\d+|casa\s*[a-z]|torre|bloque|interior|int|conjunto|edificio|edif)\b/i.test(cleanAddressLoc);

                  if (hasApartmentInfoLoc) {
                    user.kira_score.checkout_state = "AWAITING_SIMPLE_CONFIRMATION";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });
                    
                    await this.sendWhatsAppMessage(phone_number_id, from, confirmMsg);
                    await this.sendHousingConfirmation(phone_number_id, from, formattedAddress, true);
                  } else {
                    user.kira_score.checkout_state = "AWAITING_HOUSING_TYPE";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });
                    
                    await this.sendWhatsAppMessage(phone_number_id, from, confirmMsg);
                    await this.sendHousingConfirmation(phone_number_id, from, formattedAddress, false);
                  }

                  systemInteractiveResponse = `📍 Sector seleccionado: ${selectedZone.label}. Preguntando tipo de vivienda.`;
                  isSystemInteractive = true;
                  return;
                } else if (checkoutState === "AWAITING_ADDRESS_SELECTION") {
                  if (msgText.includes("nueva") || msgText.includes("otra") || msgText.includes("cambiar")) {
                    const flowId = process.env.WHATSAPP_FLOW_ID;
                    const activeCart = user.kira_score.active_cart;

                    user.kira_score.checkout_state = "AWAITING_FLOW_SUBMISSION";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    systemInteractiveResponse = `¡Entendido! Completemos tus nuevos datos de entrega y método de pago en el formulario de abajo.`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      try {
                        await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                        
                        const targetFrom = String(from).trim();
                        const isBSUID = /^[a-zA-Z]{2}\./.test(targetFrom);
                        const flowPayload = {
                          messaging_product: "whatsapp",
                          recipient_type: "individual",
                          type: "interactive",
                          interactive: {
                            type: "flow",
                            header: {
                              type: "text",
                              text: "Confirmar Pedido"
                            },
                            body: {
                              text: `Detalles de tu compra:\n${activeCart.listText}\nTotal: $${activeCart.subtotal.toLocaleString('es-CO')} COP`
                            },
                            footer: {
                              text: "Koky Food"
                            },
                            action: {
                              name: "flow",
                              parameters: {
                                flow_message_version: "3",
                                flow_token: `cart_${Date.now()}`,
                                flow_id: flowId,
                                flow_cta: "Confirmar Entrega",
                                flow_action: "navigate",
                                mode: process.env.WHATSAPP_FLOW_MODE || "published",
                                flow_action_payload: {
                                  screen: "DELIVERY_SCREEN",
                                  data: {
                                    cart_total_text: `Subtotal de comida: $${activeCart.subtotal.toLocaleString('es-CO')} COP`,
                                    items_summary: `Detalles de tus productos:\n${activeCart.listText}`
                                  }
                                }
                              }
                            }
                          }
                        };

                        if (isBSUID) {
                          flowPayload.recipient = targetFrom;
                        } else {
                          flowPayload.to = targetFrom.replace(/\D/g, '');
                        }

                        await axios({
                          method: "POST",
                          url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
                          data: flowPayload,
                          headers: {
                            Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                            "Content-Type": "application/json"
                          }
                        });
                      } catch (err) {
                        console.error("❌ Error enviando Flow:", err.response?.data || err.message);
                      }
                    });
                  } else {
                    const selectionIdx = parseInt(msgText) - 1;
                    if (!isNaN(selectionIdx) && selectionIdx >= 0 && user.kira_score.temp_addresses && selectionIdx < user.kira_score.temp_addresses.length) {
                      const selected = user.kira_score.temp_addresses[selectionIdx];
                      
                      const activeCart = user.kira_score.active_cart;

                      const resolvedHistoric = await resolveCheckoutDeliveryCost({
                        lat: selected.latitude,
                        lon: selected.longitude,
                      });
                      if (!resolvedHistoric) {
                        await this.sendWhatsAppMessage(phone_number_id, from, "❌ No pudimos calcular el costo de envío para esa dirección. Por favor intenta con otra dirección.");
                        return;
                      }
                      const deliveryCost = resolvedHistoric.cost;

                      const totalAmount = activeCart.subtotal + deliveryCost;

                      const ref = `WA_${Date.now()}`;
                      const newOrder = await strapi.entityService.create("api::order.order", {
                        data: {
                          whatsapp_id: String(from),
                          customer_name: user.username || "Cliente WhatsApp",
                          total_amount: Number(totalAmount),
                          wompi_reference: ref,
                          source: "whatsapp",
                          items: activeCart.items,
                          payment_method: "CARD",
                          shipping_address: selected.address,
                          shipping_latitude: Number(selected.latitude),
                          shipping_longitude: Number(selected.longitude),
                          shipping_notes: selected.notes || "",
                          users_permissions_users: [user.id]
                        }
                      });

                      user.kira_score.checkout_state = null;
                      user.kira_score.active_cart = null;
                      user.kira_score.selected_address = null;
                      user.kira_score.temp_addresses = null;
                      await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                        data: { kira_score: user.kira_score }
                      });

                      let messageBody = `¡Pedido confirmado! 🥦 (Orden #${newOrder.id})\n\n`;
                      messageBody += `📋 **Detalles del Pedido:**\n${activeCart.listText}\n\n`;
                      messageBody += `🛵 **Envío:** $${deliveryCost.toLocaleString('es-CO')} COP\n`;
                      messageBody += `💰 **Total Final:** $${totalAmount.toLocaleString('es-CO')} COP\n\n`;
                      messageBody += `📍 **Dirección:** ${selected.address}\n\n`;

                      const checkoutUrl = getWompiCheckoutUrl(totalAmount, ref);
                      messageBody += `💳 Completa tu pago seguro con Wompi (Nequi, Daviplata, PSE, Tarjeta) haciendo clic en el botón de abajo.`;
                      systemInteractiveResponse = messageBody + `\n\n[Botón de Pago enviado: ${checkoutUrl}]`;
                      isSystemInteractive = true;

                      setImmediate(async () => {
                        try {
                          const targetFrom = String(from).trim();
                          const isBSUID = /^[a-zA-Z]{2}\./.test(targetFrom);
                          const ctaPayload = {
                            messaging_product: "whatsapp",
                            recipient_type: "individual",
                            type: "interactive",
                            interactive: {
                              type: "cta_url",
                              header: {
                                type: "text",
                                text: "Pago Seguro 💳"
                              },
                              body: {
                                text: messageBody
                              },
                              footer: {
                                text: "Koky Food"
                              },
                              action: {
                                name: "cta_url",
                                parameters: {
                                  display_text: "Pagar con Wompi",
                                  url: checkoutUrl
                                }
                              }
                            }
                          };

                          if (isBSUID) {
                            ctaPayload.recipient = targetFrom;
                          } else {
                            ctaPayload.to = targetFrom.replace(/\D/g, '');
                          }

                          await axios({
                            method: "POST",
                            url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,
                            data: ctaPayload,
                            headers: {
                              Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                              "Content-Type": "application/json"
                            }
                          });
                        } catch (err) {
                          console.error("❌ Error enviando CTA URL de Wompi (Histórico):", err.response?.data || err.message);
                          await this.sendWhatsAppMessage(phone_number_id, from, messageBody + `\n\nEnlace de pago: ${checkoutUrl}`);
                        }
                      });
                    } else {
                      systemInteractiveResponse = `Por favor, responde con el número de la dirección que prefieras (ej. 1) o escribe **"Nueva"** para usar otra dirección.`;
                      isSystemInteractive = true;

                      setImmediate(async () => {
                        await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                      });
                    }
                  }
                } else if (checkoutState === "AWAITING_FLOW_SUBMISSION") {
                  const activeCart = user.kira_score.active_cart;
                  const wordsCount = rawText.trim().split(/\s+/).length;
                  const isAddressPattern = /\d+/.test(rawText) || /\b(calle|carrera|cll|cra|diag|diagonal|trans|transversal|av|avenida|norte|sur|este|oeste)\b/i.test(rawText);

                  if (activeCart && wordsCount >= 2 && isAddressPattern) {
                    skipStateMachine = true;

                    let lat = 4.6976;
                    let lng = -74.0617;
                    let isAddressReal = true;

                    try {
                      const geocoded = await geocodeAddress(rawText);
                      if (geocoded.success) {
                        lat = geocoded.lat;
                        lng = geocoded.lng;
                      } else {
                        isAddressReal = false;
                      }
                    } catch (geocodeErr) {
                      console.error("Error de red/sistema en geocodeAddress (texto):", geocodeErr.message);
                    }

                    if (!isAddressReal) {
                      const errorMsg = `No logramos ubicar la dirección *"${rawText}"*. Por favor, asegúrate de escribir tu dirección completa con calle y número o confírmala en el botón de abajo.`;
                      await this.sendWhatsAppMessage(phone_number_id, from, errorMsg);
                      await this.sendDeliveryFlow(phone_number_id, from, activeCart.listText, activeCart.subtotal);
                      return;
                    }

                    // Guardar los datos en el checkout temporal conservando la dirección exacta del cliente
                    user.kira_score.temp_checkout = {
                      customer_name: waName,
                      shipping_address: rawText,
                      latitude: Number(lat),
                      longitude: Number(lng),
                      shipping_notes: "",
                      active_cart: {
                        items: activeCart.items,
                        subtotal: activeCart.subtotal,
                        listText: activeCart.listText
                      }
                    };

                    const cleanAddress = rawText.toLowerCase();
                    const hasApartmentInfo = /\b(apt|apto|apartamento|dep|depto|casa\s*\d+|casa\s*[a-z]|torre|bloque|interior|int|conjunto|edificio|edif)\b/i.test(cleanAddress);

                    if (hasApartmentInfo) {
                      user.kira_score.checkout_state = "AWAITING_SIMPLE_CONFIRMATION";
                      await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                        data: { kira_score: user.kira_score }
                      });
                      await this.sendHousingConfirmation(phone_number_id, from, rawText, true);
                    } else {
                      user.kira_score.checkout_state = "AWAITING_HOUSING_TYPE";
                      await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                        data: { kira_score: user.kira_score }
                      });
                      await this.sendHousingConfirmation(phone_number_id, from, rawText, false);
                    }

                    systemInteractiveResponse = `Dirección recibida (texto): ${rawText}. Esperando confirmación del cliente en chat.`;
                    isSystemInteractive = true;
                  }
                } else if (checkoutState === "AWAITING_SIMPLE_CONFIRMATION") {
                  const temp = user.kira_score.temp_checkout;
                  if (buttonId === "btn_si" || msgText.includes("si") || msgText.includes("sí") || msgText === "1") {
                    if (!temp) {
                      throw new Error("No se encontraron detalles temporales del checkout.");
                    }

                    const resolvedSimple = await resolveCheckoutDeliveryCost({
                      lat: temp.latitude,
                      lon: temp.longitude,
                      manualPrice: temp.manual_address ? temp.delivery_cost : null,
                    });
                    if (!resolvedSimple) {
                      await this.sendWhatsAppMessage(phone_number_id, from, "❌ No pudimos calcular el costo de envío. Por favor intenta de nuevo o escríbenos tu sector.");
                      return;
                    }
                    const deliveryCost = resolvedSimple.cost;

                    const totalAmount = temp.active_cart.subtotal + deliveryCost;
                    const ref = `WA_${Date.now()}`;

                    const shippingNotes = temp.manual_address 
                      ? `[Dirección manual - Localidad: ${temp.locality_name || "Desconocida"}] ${temp.shipping_notes || ""}` 
                      : (temp.shipping_notes || "");

                    const newOrder = await strapi.entityService.create("api::order.order", {
                      data: {
                        whatsapp_id: String(from),
                        customer_name: temp.customer_name,
                        total_amount: Number(totalAmount),
                        wompi_reference: ref,
                        source: "whatsapp",
                        items: temp.active_cart.items,
                        payment_method: "CARD",
                        shipping_address: temp.shipping_address,
                        shipping_latitude: Number(temp.latitude),
                        shipping_longitude: Number(temp.longitude),
                        shipping_notes: shippingNotes,
                        users_permissions_users: [user.id]
                      }
                    });

                    user.kira_score.checkout_state = null;
                    user.kira_score.active_cart = null;
                    user.kira_score.temp_checkout = null;
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    const checkoutUrl = getWompiCheckoutUrl(totalAmount, ref);
                    systemInteractiveResponse = `¡Pedido confirmado! Enlace de pago enviado.`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      await this.sendWompiPaymentLink(
                        phone_number_id,
                        from,
                        newOrder.id,
                        temp.active_cart.listText,
                        deliveryCost,
                        totalAmount,
                        temp.shipping_address,
                        temp.shipping_notes,
                        checkoutUrl
                      );
                    });
                  } else if (buttonId === "btn_corregir" || msgText.includes("corregir") || msgText.includes("no") || msgText === "2") {
                    const activeCart = user.kira_score.active_cart;
                    user.kira_score.checkout_state = "AWAITING_FLOW_SUBMISSION";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    systemInteractiveResponse = `¡Entendido! Vamos a corregir tus datos de entrega en el formulario de abajo.`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                      await this.sendDeliveryFlow(phone_number_id, from, activeCart.listText, activeCart.subtotal);
                    });
                  } else {
                    systemInteractiveResponse = `Por favor confirma si tu dirección es correcta presionando los botones (*Sí* o *Corregir*).`;
                    isSystemInteractive = true;
                    setImmediate(async () => {
                      await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                    });
                  }
                } else if (checkoutState === "AWAITING_HOUSING_TYPE") {
                  const temp = user.kira_score.temp_checkout;
                  if (buttonId === "btn_casa" || msgText.includes("casa") || msgText === "1") {
                    if (!temp) {
                      throw new Error("No se encontraron detalles temporales del checkout.");
                    }

                    const resolvedHousing = await resolveCheckoutDeliveryCost({
                      lat: temp.latitude,
                      lon: temp.longitude,
                      manualPrice: temp.manual_address ? temp.delivery_cost : null,
                    });
                    if (!resolvedHousing) {
                      await this.sendWhatsAppMessage(phone_number_id, from, "❌ No pudimos calcular el costo de envío. Por favor intenta de nuevo o escríbenos tu sector.");
                      return;
                    }
                    const deliveryCost = resolvedHousing.cost;

                    const totalAmount = temp.active_cart.subtotal + deliveryCost;
                    const ref = `WA_${Date.now()}`;

                    const shippingNotes = temp.manual_address 
                      ? `[Dirección manual - Localidad: ${temp.locality_name || "Desconocida"}] ${temp.shipping_notes || ""}` 
                      : (temp.shipping_notes || "");

                    const newOrder = await strapi.entityService.create("api::order.order", {
                      data: {
                        whatsapp_id: String(from),
                        customer_name: temp.customer_name,
                        total_amount: Number(totalAmount),
                        wompi_reference: ref,
                        source: "whatsapp",
                        items: temp.active_cart.items,
                        payment_method: "CARD",
                        shipping_address: temp.shipping_address,
                        shipping_latitude: Number(temp.latitude),
                        shipping_longitude: Number(temp.longitude),
                        shipping_notes: shippingNotes,
                        users_permissions_users: [user.id]
                      }
                    });

                    user.kira_score.checkout_state = null;
                    user.kira_score.active_cart = null;
                    user.kira_score.temp_checkout = null;
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    const checkoutUrl = getWompiCheckoutUrl(totalAmount, ref);
                    systemInteractiveResponse = `¡Pedido confirmado! Enlace de pago enviado.`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      await this.sendWompiPaymentLink(
                        phone_number_id,
                        from,
                        newOrder.id,
                        temp.active_cart.listText,
                        deliveryCost,
                        totalAmount,
                        temp.shipping_address,
                        temp.shipping_notes,
                        checkoutUrl
                      );
                    });
                  } else if (buttonId === "btn_apto" || msgText.includes("apartamento") || msgText.includes("apto") || msgText === "2") {
                    user.kira_score.checkout_state = "AWAITING_APARTMENT_DETAILS";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    systemInteractiveResponse = `🏢 Entendido. Por favor, escribe aquí tu número de torre, apartamento o interior (ejemplo: **Torre 3, Apto 502**):`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                    });
                  } else if (buttonId === "btn_corregir" || msgText.includes("corregir") || msgText === "3") {
                    const activeCart = user.kira_score.active_cart;
                    user.kira_score.checkout_state = "AWAITING_FLOW_SUBMISSION";
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });

                    systemInteractiveResponse = `¡Entendido! Vamos a corregir tus datos de entrega en el formulario de abajo.`;
                    isSystemInteractive = true;

                    setImmediate(async () => {
                      await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                      await this.sendDeliveryFlow(phone_number_id, from, activeCart.listText, activeCart.subtotal);
                    });
                  } else {
                    systemInteractiveResponse = `Por favor, responde seleccionando uno de los botones (*Casa*, *Apartamento*, *Corregir*) o escribe tu respuesta directamente.`;
                    isSystemInteractive = true;
                    setImmediate(async () => {
                      await this.sendWhatsAppMessage(phone_number_id, from, systemInteractiveResponse);
                    });
                  }
                } else if (checkoutState === "AWAITING_APARTMENT_DETAILS") {
                  const temp = user.kira_score.temp_checkout;
                  if (!temp) {
                    throw new Error("No se encontraron detalles temporales del checkout.");
                  }

                  const apartmentDetails = rawText.trim();
                  let finalAddress = temp.shipping_address;
                  if (apartmentDetails && !finalAddress.toLowerCase().includes(apartmentDetails.toLowerCase())) {
                    finalAddress = `${temp.shipping_address} - Apto/Torre: ${apartmentDetails}`;
                  }

                  let finalNotes = temp.shipping_notes 
                    ? `${temp.shipping_notes} | Apto/Torre: ${apartmentDetails}`
                    : `Apto/Torre: ${apartmentDetails}`;
                  if (temp.manual_address) {
                    finalNotes = `[Dirección manual - Localidad: ${temp.locality_name || "Desconocida"}] ${finalNotes}`;
                  }

                  const resolvedApto = await resolveCheckoutDeliveryCost({
                    lat: temp.latitude,
                    lon: temp.longitude,
                    manualPrice: temp.manual_address ? temp.delivery_cost : null,
                  });
                  if (!resolvedApto) {
                    await this.sendWhatsAppMessage(phone_number_id, from, "❌ No pudimos calcular el costo de envío. Por favor intenta de nuevo o escríbenos tu sector.");
                    return;
                  }
                  const deliveryCost = resolvedApto.cost;

                  const totalAmount = temp.active_cart.subtotal + deliveryCost;
                  const ref = `WA_${Date.now()}`;

                  const newOrder = await strapi.entityService.create("api::order.order", {
                    data: {
                      whatsapp_id: String(from),
                      customer_name: temp.customer_name,
                      total_amount: Number(totalAmount),
                      wompi_reference: ref,
                      source: "whatsapp",
                      items: temp.active_cart.items,
                      payment_method: "CARD",
                      shipping_address: finalAddress,
                      shipping_latitude: Number(temp.latitude),
                      shipping_longitude: Number(temp.longitude),
                      shipping_notes: finalNotes,
                      users_permissions_users: [user.id]
                    }
                  });

                  user.kira_score.checkout_state = null;
                  user.kira_score.active_cart = null;
                  user.kira_score.temp_checkout = null;
                  await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                    data: { kira_score: user.kira_score }
                  });

                  const checkoutUrl = getWompiCheckoutUrl(totalAmount, ref);
                  systemInteractiveResponse = `¡Pedido confirmado! Enlace de pago enviado.`;
                  isSystemInteractive = true;

                  setImmediate(async () => {
                    await this.sendWompiPaymentLink(
                      phone_number_id,
                      from,
                      newOrder.id,
                      temp.active_cart.listText,
                      deliveryCost,
                      totalAmount,
                      finalAddress,
                      finalNotes,
                      checkoutUrl
                    );
                  });
                }
              } else if (!skipStateMachine && isKiraActive && isOrderLogisticsConfirmation(rawText)) {
                const latestOrder = await findLatestOrderForUser(from, user);
                const orderLabel = latestOrder ? ` de tu orden #${latestOrder.id}` : "";
                const customerGreeting = waName && waName !== "Cliente Koky" ? `, ${waName}` : "";
                const confirmMsg = `¡Perfecto${customerGreeting}! Tus datos de entrega${orderLabel} quedaron confirmados para programar tu despacho sin inconvenientes. ¡Muchas gracias por tu compra!`;
                systemInteractiveResponse = confirmMsg;
                isSystemInteractive = true;
                await this.sendWhatsAppMessage(phone_number_id, from, confirmMsg);
              } else if (!skipStateMachine && isKiraActive && isRescheduleAcceptance(rawText)) {
                const latestOrder = await findLatestOrderForUser(from, user);
                const nextBiz = getNextBusinessDayInfo(new Date());
                if (latestOrder?.id) {
                  try {
                    await strapi.db.query("api::order.order").update({
                      where: { id: latestOrder.id },
                      data: { delivery_date: nextBiz.dateStr },
                    });
                    strapi.log.info(
                      `[WhatsApp Reschedule] Cliente confirmó reprogramación. Orden #${latestOrder.id} movida a delivery_date=${nextBiz.dateStr}`
                    );
                  } catch (reschedErr) {
                    strapi.log.error(`[WhatsApp Reschedule] Error actualizando delivery_date de orden #${latestOrder.id}: ${reschedErr.message}`);
                  }
                }
                const orderLabel = latestOrder ? `Tu orden #${latestOrder.id}` : "Tu pedido";
                const customerGreeting = waName && waName !== "Cliente Koky" ? `, ${waName}` : "";
                const reschedMsg = `¡Muchas gracias por tu comprensión${customerGreeting}! ${orderLabel} quedó reservada con prioridad para entregarse recién hecha ${nextBiz.formatted}. Te avisaremos en cuanto salga a despacho.`;
                systemInteractiveResponse = reschedMsg;
                isSystemInteractive = true;
                await this.sendWhatsAppMessage(phone_number_id, from, reschedMsg);
              } else if (!skipStateMachine && isKiraActive && isPartialDeliveryAcceptance(rawText)) {
                const nextBiz = getNextBusinessDayInfo(new Date());
                const customerGreeting = waName && waName !== "Cliente Koky" ? `, ${waName}` : "";
                const partialMsg = `¡Muchas gracias por tu comprensión${customerGreeting}! Confirmado: te enviaremos el producto pendiente recién hecho ${nextBiz.formatted}, sin costo de envío. Te avisaremos en cuanto salga a despacho.`;
                systemInteractiveResponse = partialMsg;
                isSystemInteractive = true;
                await this.sendWhatsAppMessage(phone_number_id, from, partialMsg);
              }


              const textoBotonRegistro = "registrarme aquí";

              const vieneDeWeb = msgText.includes(
                "acabo de registrarme como miembro fundador de koky desde la web",
              );

              if (
                (msgText === textoBotonRegistro || vieneDeWeb) &&
                !user.is_founder
              ) {
                user = await strapi.entityService.update(
                  "plugin::users-permissions.user",

                  user.id,

                  {
                    data: { is_founder: true, whatsapp_id: from },
                  },
                );
              }

              const chatMsg = await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: from,

                  message: rawText,

                  timestamp: new Date(),

                  publishedAt: new Date(),

                  users_permissions_user: user.id,
                },
              });

              if (mediaAttachmentId) {
                setImmediate(async () => {
                  try {
                    const mediaInfo = await downloadWhatsAppMedia(mediaAttachmentId);
                    await saveAndUploadToStrapi(
                      mediaInfo.buffer,
                      mediaInfo.mimeType,
                      mediaInfo.fileName,
                      chatMsg.id
                    );
                    if (strapi["io"]) {
                      strapi["io"].emit("new_message", { userId: user.id });
                    }
                  } catch (err) {
                    console.error("❌ Error descargando/subiendo adjunto de WhatsApp:", err.message);
                  }
                });
              }


              if (isSystemInteractive && systemInteractiveResponse) {
                await strapi.entityService.create("api::chat.chat", {
                  data: {
                    sender: "Kira",

                    message: systemInteractiveResponse,

                    timestamp: new Date(),

                    publishedAt: new Date(),

                    users_permissions_user: user.id,
                  },
                });

                if (strapi["io"]) {
                  strapi["io"].emit("new_message", { userId: user.id });
                }
              }

              const currentScore = Number(user.kira_score?.curiosity) || 0;

              const newScore = calculateScore(msgText, currentScore);

              user = await strapi.entityService.update(
                "plugin::users-permissions.user",

                user.id,

                {
                  data: {
                    kira_score: {
                      ...user.kira_score,

                      curiosity: Number(newScore),
                    },
                  },
                },
              );

              const userScore = Number(newScore);

              const scoreInfo = { total: userScore };

              // Consultar nuevamente el estado de la base de datos para asegurar el último valor
              const freshDbUser = await strapi.db.query("plugin::users-permissions.user").findOne({
                where: { id: user.id }
              });

              if (freshDbUser && freshDbUser.kira_active !== false && freshDbUser.kira_active !== 0 && freshDbUser.kira_active !== '0' && !isSystemInteractive) {
                const history = await strapi.entityService.findMany(
                  "api::chat.chat",

                  {
                    filters: { users_permissions_user: { id: user.id } },

                    sort: { timestamp: "desc" },

                    limit: 6,
                  },
                );

                const chatContext = history

                  .reverse()

                  .map(
                    (h) =>
                      `${h.sender === from ? "Cliente" : "Kira"}: ${h.message}`,
                  )

                  .join("\n");

                const productList = await ProductService.getProductsContext();

                // Nueva fecha: 15 de julio de 2026
                const fechaLanzamiento = new Date("2026-07-15T00:00:00-05:00");
                const ahora = new Date();

                const diff = fechaLanzamiento - ahora;

                const dias = Math.floor(diff / (1000 * 60 * 60 * 24));

                const horas = Math.floor(
                  (diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
                );

                const infoPreventa = `IMPORTANTE: Estamos en preventa de Miembros Fundadores. Quedan exactamente ${dias} días y ${horas} horas para cerrar inscripciones.`;

                const { rulesStr, faqsStr } = await getDynamicPromptsData();
                const orderContext = await getOrderContextForUser(from, user);
                const deliveryInfo = calculateNextDeliveryDate();

                // Cotización de domicilio previa: si el cliente mencionó barrio/localidad/dirección,
                // la calculamos ANTES de llamar a Kira y la inyectamos en el prompt.
                let deliveryQuoteText = "";
                try {
                  const sharedLoc = message?.location
                    ? { lat: message.location.latitude, lon: message.location.longitude, name: message.location.name, address: message.location.address }
                    : null;
                  const lastBotMsg = [...history].reverse().find((h) => h.sender !== from)?.message || "";
                  const askedForLocation = /\b(barrio|direcci[oó]n|ubicaci[oó]n|sector|d[oó]nde\s+est[aá]s|d[oó]nde\s+vives|en\s+qu[eé]\s+zona)\b/i.test(lastBotMsg);
                  const chatQuote = await quoteForChat(rawText, sharedLoc, { askedForLocation });
                  deliveryQuoteText = buildQuotePromptText(chatQuote, deliveryInfo?.formatted);

                  // Si el mensaje contiene una dirección identificable (calle, carrera, número o geocodificada),
                  // guardarla en kira_score para que el cliente no tenga que repetirla.
                  const detectedAddr = DeliveryQuote.detectAddress(rawText);
                  if (detectedAddr) {
                    const addressToSave = (chatQuote && chatQuote.type === "exact" && chatQuote.label)
                      ? chatQuote.label
                      : rawText.trim();
                    user.kira_score = user.kira_score || {};
                    user.kira_score.pending_address = addressToSave;
                    await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                      data: { kira_score: user.kira_score }
                    });
                    console.log(`📍 Dirección pre-llenada guardada para ${from}: "${addressToSave}"`);
                  }
                } catch (qErr) {
                  console.error("⚠️ Error en cotización previa de Kira:", qErr.message);
                }

                const systemPrompt = KiraPrompts.PROMPT_WA(
                  waName,
                  user.is_founder,
                  chatContext,
                  rawText,
                  scoreInfo,
                  productList,
                  infoPreventa,
                  rulesStr,
                  faqsStr,
                  orderContext,
                  deliveryInfo,
                  deliveryQuoteText
                );

                const result = await generateContentWithRetry(systemPrompt);

                const aiResponse = result.response.text();
                
                // --- CAPA 2: Interceptador de Handoff Humano por IA (WhatsApp) ---
                if (aiResponse.includes("[ACTION: human_takeover]")) {
                  console.log(`⚠️ Gemini solicitó handoff humano para el cliente ${from}. Pausando bot Kira.`);

                  user = await strapi.entityService.update(
                    "plugin::users-permissions.user",
                    user.id,
                    { data: { kira_active: false } }
                  );

                  // NOTIFICACIÓN AL ADMINISTRADOR
                  const alertMsg = `🚨 *Solicitud de Atención Humana (IA)*\n\nKira determinó que el cliente *${waName}* (${from}) necesita ayuda humana.\n\n*Último mensaje:* "${rawText}"\n\n_Kira ha sido pausada en este chat. Por favor, asume la conversación._`;
                  await this.notifyAdmins(phone_number_id, from, alertMsg);

                  const transferMessage = getTransferMessage();
                  await this.sendWhatsAppMessage(phone_number_id, from, transferMessage);

                  await strapi.entityService.create("api::chat.chat", {
                    data: {
                      sender: "Kira",
                      message: transferMessage,
                      timestamp: new Date(),
                      publishedAt: new Date(),
                      users_permissions_user: user.id,
                    },
                  });

                  if (strapi["io"]) {
                    strapi["io"].emit("new_message", { userId: user.id });
                  }

                  return;
                }

                let messageToSave = aiResponse;

                 // Detectar acción de creación de carrito generada por la IA
                 let actionMatch = aiResponse.match(/\[ACTION:\s*create_cart\s*({.*})\]/s);
                 let parsedCart = null;
                 if (actionMatch) {
                   try {
                     const actionData = JSON.parse(actionMatch[1]);
                     if (actionData.items && actionData.items.length > 0) {
                       parsedCart = await this.buildCartFromNames(actionData.items);
                     }
                   } catch (parseErr) {
                     console.error("❌ Error parseando acción de carrito de la IA:", parseErr.message);
                   }
                   messageToSave = aiResponse.replace(/\[ACTION:\s*create_cart\s*({.*})\]/gs, "").trim();
                 } else {
                   messageToSave = messageToSave.trim();
                 }

                 // Limpiar cualquier 'de nada' o redundancia en agradecimientos
                 messageToSave = sanitizeKiraCourtesy(messageToSave);

                 // Sello distintivo de IA al final de la respuesta conversacional de Kira
                 if (messageToSave && !messageToSave.includes("_IA ✨_")) {
                   messageToSave = `${messageToSave}\n\n_IA ✨_`;
                 }

                if (parsedCart) {
                  user.kira_score = {
                    ...user.kira_score,
                    active_cart: parsedCart,
                    checkout_state: "AWAITING_FLOW_SUBMISSION"
                  };
                  await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                    data: { kira_score: user.kira_score }
                  });
                }

                const quiereEntrarYa =
                  msgText.includes("fundador") ||
                  msgText.includes("registrar") ||
                  msgText.includes("miembro") ||
                  msgText.includes("invitación") ||
                  msgText.includes("unirme");

                const kiraInvita =
                  aiResponse.toLowerCase().includes("invit") ||
                  aiResponse.toLowerCase().includes("video") ||
                  aiResponse.toLowerCase().includes("fundador");

                if (
                  false // Desactivado permanentemente: ya finalizó la preventa de Miembro Fundador
                ) {
                  messageToSave =
                    "📋 [Invitación enviada: Plantilla de Miembro Fundador]";

                  await axios({
                    method: "POST",

                    url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,

                    data: {
                      messaging_product: "whatsapp",

                      to: from,

                      type: "template",

                      template: {
                        name: "invitation",

                        language: { code: "es" },

                        components: [
                          {
                            type: "header",

                            parameters: [
                              {
                                type: "video",

                                video: {
                                  link: "https://storage.googleapis.com/koky_food/KiraInvitation2.5.mp4",
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },

                    headers: {
                      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                    },
                  });
                } else {
                  const targetFrom = String(from).trim();
                  const isBSUID = /^[a-zA-Z]{2}\./.test(targetFrom);
                  const replyPayload = {
                    messaging_product: "whatsapp",
                    recipient_type: "individual",
                    text: { body: messageToSave },
                  };

                  if (isBSUID) {
                    replyPayload.recipient = targetFrom;
                  } else {
                    replyPayload.to = targetFrom.replace(/\D/g, '');
                  }

                  await axios({
                    method: "POST",

                    url: `https://graph.facebook.com/v22.0/${phone_number_id}/messages`,

                    data: replyPayload,

                    headers: {
                      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
                    },
                  });

                  if (parsedCart) {
                    // Pasar la pending_address al Flow si el cliente ya dio su dirección completa antes
                    const pendingAddr = user.kira_score?.pending_address || null;
                    await this.sendDeliveryFlow(phone_number_id, from, parsedCart.listText, parsedCart.subtotal, pendingAddr);
                    // Limpiar la dirección guardada después de usarla (ya está en el formulario)
                    if (pendingAddr) {
                      user.kira_score.pending_address = null;
                      await strapi.entityService.update("plugin::users-permissions.user", user.id, {
                        data: { kira_score: user.kira_score }
                      });
                    }
                  }
                }

                await strapi.entityService.create("api::chat.chat", {
                  data: {
                    sender: "Kira",

                    message: messageToSave,

                    timestamp: new Date(),

                    publishedAt: new Date(),

                    users_permissions_user: user.id,
                  },
                });

                if (strapi["io"]) {
                  console.log(
                    "📡 Emitiendo evento al socket para el usuario:",
                    user.id,
                  );

                  strapi["io"].emit("new_message", { userId: user.id });
                }
              }
            } catch (error) {
              console.error("❌ Error WA Internal:", error.message);
            }
          }
        }

        // ==========================================

        // ECOISTEMA 2: MESSENGER (FB) E INSTAGRAM

        // ==========================================
        else if (body.object === "page" || body.object === "instagram") {
          const entry = body.entry?.[0];

          // ----------------------------------------------------
          // 1. MANEJO DE COMENTARIOS Y MENCIONES (INSTAGRAM / FEED)
          // ----------------------------------------------------
          const changes = entry?.changes?.[0];
          if (changes) {
            // Caso A: Comentario o Mencion en Instagram
            if (changes.field === "comments" || changes.field === "mentions") {
              const commentValue = changes.value;
              if (commentValue && commentValue.id) {
                const commentId = commentValue.id;
                if (processedCommentIds.has(commentId)) return;
                processedCommentIds.add(commentId);
                if (processedCommentIds.size > 2000) {
                  const oldest = processedCommentIds.values().next().value;
                  processedCommentIds.delete(oldest);
                }

                const commenterUsername = commentValue.from?.username || "";
                const commenterId = commentValue.from?.id;
                const commentText = (commentValue.text || "").trim();

                // Evitar responder a publicaciones propias de Koky
                if (
                  (commenterUsername && commenterUsername.toLowerCase() === "koky.food") ||
                  (commenterId && commenterId === entry.id)
                ) {
                  return;
                }

                console.log(`[Instagram Comentario] Detectado comentario de @${commenterUsername || commenterId} (ID: ${commentId}): "${commentText}"`);

                // Registro siempre en base de datos para trazabilidad en KokyAdmin
                let user = null;
                try {
                  user = await this.getOrCreateUser(
                    commenterId || commenterUsername || commentId,
                    commenterUsername ? `@${commenterUsername}` : "Seguidor Instagram",
                    "instagram",
                    null,
                    commenterUsername ? `@${commenterUsername}` : null
                  );

                  await strapi.entityService.create("api::chat.chat", {
                    data: {
                      sender: commenterId || commenterUsername || "Cliente",
                      message: `[Comentario en Instagram]: "${commentText}"`,
                      timestamp: new Date(),
                      publishedAt: new Date(),
                      users_permissions_user: user.id
                    }
                  });

                  if (strapi["io"]) {
                    strapi["io"].emit("new_message", { userId: user.id });
                  }
                } catch (dbErr) {
                  console.error("[Instagram Comentario] Error registrando comentario en chat:", dbErr.message);
                }

                // Filtrar: Solo responder con recetario si el comentario es una solicitud de recetas o contiene palabras clave
                if (!isRecipeRequest(commentText)) {
                  console.log(`[Instagram Comentario] Comentario "${commentText}" no coincide con solicitud de recetas. Omitiendo envio automatico de recetario.`);
                  return;
                }

                console.log(`[Instagram Comentario] Solicitud de receta confirmada ("${commentText}"). Enviando DM y respuesta publica.`);
                const privateReplyText = getRandomRecipePrivateReply(commenterUsername);
                const publicReplyText = getRandomRecipePublicReply(commenterUsername);

                // Enviar DM privado (Comment-to-DM)
                try {
                  await strapi.service("api::whatsapp.whatsapp").replyCommentPrivate(commentId, privateReplyText);
                  console.log(`[Instagram Comentario] DM enviado exitosamente a comentario ID: ${commentId}`);
                } catch (dmErr) {
                  console.error("[Instagram Comentario] Error enviando DM privado:", dmErr.response?.data || dmErr.message);
                }

                // Enviar respuesta publica en el hilo del comentario
                try {
                  await strapi.service("api::whatsapp.whatsapp").replyCommentPublic(commentId, publicReplyText);
                  console.log(`[Instagram Comentario] Respuesta publica enviada a comentario ID: ${commentId}`);
                } catch (pubErr) {
                  console.log("[Instagram Comentario] Respuesta publica omitida:", pubErr.response?.data?.error?.message || pubErr.message);
                }

                // Registrar la respuesta de Kira en el chat
                if (user) {
                  try {
                    await strapi.entityService.create("api::chat.chat", {
                      data: {
                        sender: "Kira",
                        message: privateReplyText,
                        timestamp: new Date(),
                        publishedAt: new Date(),
                        users_permissions_user: user.id
                      }
                    });

                    if (strapi["io"]) {
                      strapi["io"].emit("new_message", { userId: user.id });
                    }
                  } catch (e) {
                    // ignore
                  }
                }

                return;
              }
            }

            // Caso B: Comentario en Publicacion de Pagina Facebook (feed)
            if (changes.field === "feed" && changes.value?.item === "comment" && changes.value?.verb === "add") {
              const commentId = changes.value.comment_id;
              if (commentId && !processedCommentIds.has(commentId)) {
                processedCommentIds.add(commentId);
                const commenterName = changes.value.from?.name || "amigo";
                const commentText = changes.value.message || "";
                const replyMsg = getRandomRecipePrivateReply(commenterName);

                try {
                  await strapi.service("api::whatsapp.whatsapp").replyCommentPrivate(commentId, replyMsg);
                } catch (fbErr) {
                  console.error("[Facebook Comentario] Error enviando respuesta privada:", fbErr.response?.data || fbErr.message);
                }
                return;
              }
            }
          }

          // ----------------------------------------------------
          // 2. MANEJO DE MENSAJES DIRECTOS (DMs)
          // ----------------------------------------------------
          const messaging = entry?.messaging?.[0];

          if (
            !messaging ||
            messaging.read ||
            messaging.delivery ||
            messaging.message?.is_echo
          )
            return;

          const from = messaging.sender.id;

          // Ignorar mensajes enviados por la propia cuenta de Koky o pagina (evitar bucles/ecos)
          const kokyPageId = "799666596554539";
          const kokyIgId = "17841476077618408";
          if (from === kokyPageId || from === kokyIgId || from === entry.id) {
            return;
          }

          let rawText =
            messaging.message?.text || messaging.postback?.title || "";

          const fbAttachments = messaging.message?.attachments;
          let metaAttachmentsToUpload = [];
          if (fbAttachments && fbAttachments.length > 0) {
            metaAttachmentsToUpload = fbAttachments;
            if (!rawText) {
              const firstAttType = fbAttachments[0].type;
              const typeLabels = {
                image: "[Imagen]",
                audio: "[Audio]",
                video: "[Video]",
                file: "[Archivo]"
              };
              rawText = typeLabels[firstAttType] || "[Archivo adjunto]";
            }
          }

          const msgText = rawText.toLowerCase().trim();

          try {
            const plataformaKey =
              body.object === "instagram" ? "instagram" : "facebook";

            const profile = await strapi
              .service("api::whatsapp.whatsapp")
              .getUserProfile(from, plataformaKey);

            let metaName = profile?.name || "Cliente";

            const metaAvatar = profile?.avatar_url || null;

            let metaHandle = null;

            if (plataformaKey === "instagram") {
              try {
                const tokenSocial = process.env.MESSENGER_PAGE_TOKEN;

                const urlUser = `https://graph.facebook.com/v21.0/${from}?fields=username&access_token=${tokenSocial}`;

                const resUser = await axios.get(urlUser);

                if (resUser.data?.username) {
                  metaHandle = `@${resUser.data.username}`;
                }
              } catch (e) {
                console.log("⚠️ No se pudo obtener @handle.");
              }
            }

            let user = await this.getOrCreateUser(
              from,
              metaName,
              plataformaKey,
              metaAvatar,
              metaHandle,
            );
            user = await strapi.entityService.update(
              "plugin::users-permissions.user",
              user.id,
              { data: { unread: true } }
            );

            const trimmedText = rawText.trim();

            // Obtener el estado real del usuario de la base de datos para verificar si la IA está activa
            const dbUser = await strapi.db.query("plugin::users-permissions.user").findOne({
              where: { id: user.id }
            });
            const isKiraActive = dbUser && dbUser.kira_active !== false && dbUser.kira_active !== 0 && dbUser.kira_active !== '0';

            // --- CAPA 1: Interceptador de Handoff Humano por Código (Meta) ---
            if (isKiraActive && shouldTakeoverHuman(rawText)) {
              console.log(`⚠️ Cliente Meta ${from} solicita hablar con un humano. Pausando bot Kira.`);

              user = await strapi.entityService.update(
                "plugin::users-permissions.user",
                user.id,
                { data: { kira_active: false } }
              );

              // NOTIFICACIÓN AL ADMINISTRADOR POR WHATSAPP
              const defaultPhoneId = process.env.ID_PHONE_WS || "1037050959491352";
              const platformLabel = body.object === "instagram" ? "Instagram" : "Facebook Messenger";
              const alertMsg = `🚨 *Solicitud de Atención Humana (${platformLabel})*\n\nEl cliente *${metaName}* (${from}) solicita hablar con un humano en ${platformLabel}.\n\n*Último mensaje:* "${rawText}"\n\n_Kira ha sido pausada en este chat. Por favor, asume la conversación._`;
              await this.notifyAdmins(defaultPhoneId, from, alertMsg);

              const chatMsg = await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: from,
                  message: rawText,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              if (metaAttachmentsToUpload.length > 0) {
                setImmediate(async () => {
                  try {
                    for (const att of metaAttachmentsToUpload) {
                      if (att.payload && att.payload.url) {
                        const mediaInfo = await downloadMetaAttachment(att.payload.url);
                        await saveAndUploadToStrapi(
                          mediaInfo.buffer,
                          mediaInfo.mimeType,
                          mediaInfo.fileName,
                          chatMsg.id
                        );
                      }
                    }
                    if (strapi["io"]) {
                      strapi["io"].emit("new_message", { userId: user.id });
                    }
                  } catch (err) {
                    console.error("❌ Error descargando/subiendo adjunto de Meta:", err.message);
                  }
                });
              }


              const transferMessage = getTransferMessage();

              await axios.post(
                `https://graph.facebook.com/v21.0/me/messages`,
                {
                  recipient: { id: from },
                  message: { text: transferMessage },
                },
                {
                  headers: {
                    Authorization: `Bearer ${process.env.MESSENGER_PAGE_TOKEN}`,
                  },
                }
              );

              await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: "Kira",
                  message: transferMessage,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              if (strapi["io"]) {
                strapi["io"].emit("new_message", { userId: user.id });
              }

              return;
            }

            // --- CAPA 1.5: Interceptador de Solicitud de Recetas (Instagram / Meta) ---
            if (isKiraActive && isRecipeRequest(rawText)) {
              console.log(`[Instagram DM] Cliente ${from} solicita recetas. Enviando enlace oficial de recetario.`);

              const displayName = metaHandle ? metaHandle.replace('@', '') : metaName;
              const recipeMsg = getRandomRecipePrivateReply(displayName);

              await strapi.service("api::whatsapp.whatsapp").sendDirectMessage(from, recipeMsg);

              await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: from,
                  message: rawText,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: "Kira",
                  message: recipeMsg,
                  timestamp: new Date(),
                  publishedAt: new Date(),
                  users_permissions_user: user.id,
                },
              });

              if (strapi["io"]) {
                strapi["io"].emit("new_message", { userId: user.id });
              }

              return;
            }

            // Flujo de registro por número telefónico internacional (+...) recibido por redes sociales

            if (trimmedText.startsWith("+")) {
              try {
                const phoneNumber = phoneUtil.parseAndKeepRawInput(trimmedText);

                if (phoneUtil.isValidNumber(phoneNumber)) {
                  const formattedPhone = phoneUtil.format(phoneNumber, 1);

                  if (!user.is_founder) {
                    user = await strapi.entityService.update(
                      "plugin::users-permissions.user",

                      user.id,

                      {
                        data: { is_founder: true, whatsapp_id: formattedPhone },
                      },
                    );

                    const confirmMsg =
                      "¡Listo! Ya eres Miembro Fundador de Koky 🎉 ese delivery gratis al mes es tuyo de por vida 👀";

                    await axios.post(
                      `https://graph.facebook.com/v21.0/me/messages`,

                      {
                        recipient: { id: from },

                        message: { text: confirmMsg },
                      },

                      {
                        headers: {
                          Authorization: `Bearer ${process.env.MESSENGER_PAGE_TOKEN}`,
                        },
                      },
                    );

                    await strapi.entityService.create("api::chat.chat", {
                      data: {
                        sender: "Kira",

                        message: confirmMsg,

                        timestamp: new Date(),

                        publishedAt: new Date(),

                        users_permissions_user: user.id,
                      },
                    });

                    if (strapi["io"]) {
                      console.log(
                        "📡 Emitiendo evento al socket para el usuario:",
                        user.id,
                      );

                      strapi["io"].emit("new_message", { userId: user.id });
                    }

                    return;
                  } else {
                    const yaEsMiembroMsg =
                      "ese número ya está registrado como Miembro Fundador 🥦 tu delivery gratis ya es tuyo.";

                    await axios.post(
                      `https://graph.facebook.com/v21.0/me/messages`,

                      {
                        recipient: { id: from },

                        message: { text: yaEsMiembroMsg },
                      },

                      {
                        headers: {
                          Authorization: `Bearer ${process.env.MESSENGER_PAGE_TOKEN}`,
                        },
                      },
                    );

                    await strapi.entityService.create("api::chat.chat", {
                      data: {
                        sender: "Kira",

                        message: yaEsMiembroMsg,

                        timestamp: new Date(),

                        publishedAt: new Date(),

                        users_permissions_user: user.id,
                      },
                    });

                    if (strapi["io"]) {
                      console.log(
                        "📡 Emitiendo evento al socket para el usuario:",
                        user.id,
                      );

                      strapi["io"].emit("new_message", { userId: user.id });
                    }

                    return;
                  }
                }
              } catch (e) {
                console.log("🚫 Error formato.");
              }
            }

            const chatMsg = await strapi.entityService.create("api::chat.chat", {
              data: {
                sender: from,

                message: rawText,

                timestamp: new Date(),

                publishedAt: new Date(),

                users_permissions_user: user.id,
              },
            });

            if (metaAttachmentsToUpload.length > 0) {
              setImmediate(async () => {
                try {
                  for (const att of metaAttachmentsToUpload) {
                    if (att.payload && att.payload.url) {
                      const mediaInfo = await downloadMetaAttachment(att.payload.url);
                      await saveAndUploadToStrapi(
                        mediaInfo.buffer,
                        mediaInfo.mimeType,
                        mediaInfo.fileName,
                        chatMsg.id
                      );
                    }
                  }
                  if (strapi["io"]) {
                    strapi["io"].emit("new_message", { userId: user.id });
                  }
                } catch (err) {
                  console.error("❌ Error descargando/subiendo adjunto de Meta:", err.message);
                }
              });
            }


            const metaScoreActual = Number(user.kira_score?.curiosity) || 0;

            const metaScoreNuevo = calculateScore(msgText, metaScoreActual);

            user = await strapi.entityService.update(
              "plugin::users-permissions.user",

              user.id,

              {
                data: {
                  kira_score: {
                    ...user.kira_score,

                    curiosity: Number(metaScoreNuevo),
                  },
                },
              },
            );

            const userScore = Number(metaScoreNuevo);

            const scoreInfo = { total: userScore };

            // Consultar nuevamente el estado de la base de datos para asegurar el último valor
            const freshDbUser = await strapi.db.query("plugin::users-permissions.user").findOne({
              where: { id: user.id }
            });

            if (freshDbUser && freshDbUser.kira_active !== false && freshDbUser.kira_active !== 0 && freshDbUser.kira_active !== '0') {
              const history = await strapi.entityService.findMany(
                "api::chat.chat",

                {
                  filters: { users_permissions_user: { id: user.id } },

                  sort: { timestamp: "desc" },

                  limit: 6,
                },
              );

              const chatContext = history

                .reverse()

                .map(
                  (h) =>
                    `${h.sender === from ? "Cliente" : "Kira"}: ${h.message}`,
                )

                .join("\n");

              const productListMeta = await ProductService.getProductsContext();

              const fechaLanzamientoMeta = new Date(
                "2026-06-29T00:00:00-05:00",
              );

              const ahoraMeta = new Date();

              const diffMeta = fechaLanzamientoMeta - ahoraMeta;

              const diasMeta = Math.floor(diffMeta / (1000 * 60 * 60 * 24));

              const horasMeta = Math.floor(
                (diffMeta % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60),
              );

              const infoPreventaMeta = `IMPORTANTE: Quedan exactamente ${diasMeta} días y ${horasMeta} horas de preventa.`;

              const { rulesStr, faqsStr } = await getDynamicPromptsData();
              const orderContextMeta = await getOrderContextForUser(from, user);
              const deliveryInfoMeta = calculateNextDeliveryDate();

              let deliveryQuoteTextMeta = "";
              try {
                const lastBotMsgMeta = [...history].reverse().find((h) => h.sender !== from)?.message || "";
                const askedForLocationMeta = /\b(barrio|direcci[oó]n|ubicaci[oó]n|sector|d[oó]nde\s+est[aá]s|d[oó]nde\s+vives|en\s+qu[eé]\s+zona)\b/i.test(lastBotMsgMeta);
                const chatQuoteMeta = await quoteForChat(rawText, null, { askedForLocation: askedForLocationMeta });
                deliveryQuoteTextMeta = buildQuotePromptText(chatQuoteMeta, deliveryInfoMeta?.formatted);
              } catch (qMetaErr) {
                console.error("⚠️ Error en cotización previa de Kira (Meta):", qMetaErr.message);
              }

              const systemPrompt = KiraPrompts.PROMPT_META(
                user.username,
                user.is_founder,
                chatContext,
                rawText,
                scoreInfo,
                productListMeta,
                infoPreventaMeta,
                rulesStr,
                faqsStr,
                orderContextMeta,
                deliveryInfoMeta,
                deliveryQuoteTextMeta
              );

              const result = await generateContentWithRetry(systemPrompt);

              const aiResponse = result.response.text();

              // --- CAPA 2: Interceptador de Handoff Humano por IA (Meta) ---
              if (aiResponse.includes("[ACTION: human_takeover]")) {
                console.log(`⚠️ Gemini solicitó handoff humano para el cliente Meta ${from}. Pausando bot Kira.`);

                user = await strapi.entityService.update(
                  "plugin::users-permissions.user",
                  user.id,
                  { data: { kira_active: false } }
                );

                // NOTIFICACIÓN AL ADMINISTRADOR POR WHATSAPP
                const defaultPhoneId = process.env.ID_PHONE_WS || "1037050959491352";
                const platformLabel = body.object === "instagram" ? "Instagram" : "Facebook Messenger";
                const alertMsg = `🚨 *Solicitud de Atención Humana - IA (${platformLabel})*\n\nKira determinó que el cliente *${metaName}* (${from}) en ${platformLabel} necesita ayuda humana.\n\n*Último mensaje:* "${rawText}"\n\n_Kira ha sido pausada en este chat. Por favor, asume la conversación._`;
                await this.notifyAdmins(defaultPhoneId, from, alertMsg);

                const transferMessage = getTransferMessage();

                await axios.post(
                  `https://graph.facebook.com/v21.0/me/messages`,
                  {
                    recipient: { id: from },
                    message: { text: transferMessage },
                  },
                  {
                    headers: {
                      Authorization: `Bearer ${process.env.MESSENGER_PAGE_TOKEN}`,
                    },
                  }
                );

                await strapi.entityService.create("api::chat.chat", {
                  data: {
                    sender: "Kira",
                    message: transferMessage,
                    timestamp: new Date(),
                    publishedAt: new Date(),
                    users_permissions_user: user.id,
                  },
                });

                if (strapi["io"]) {
                  strapi["io"].emit("new_message", { userId: user.id });
                }

                return;
              }

              let metaMessageToSave = sanitizeKiraCourtesy(aiResponse.trim());
              if (metaMessageToSave && !metaMessageToSave.includes("_IA ✨_")) {
                metaMessageToSave = `${metaMessageToSave}\n\n_IA ✨_`;
              }

              await axios.post(
                `https://graph.facebook.com/v21.0/me/messages`,

                {
                  recipient: { id: from },

                  message: { text: metaMessageToSave },
                },

                {
                  headers: {
                    Authorization: `Bearer ${process.env.MESSENGER_PAGE_TOKEN}`,
                  },
                },
              );

              await strapi.entityService.create("api::chat.chat", {
                data: {
                  sender: "Kira",

                  message: metaMessageToSave,

                  timestamp: new Date(),

                  publishedAt: new Date(),

                  users_permissions_user: user.id,
                },
              });

              if (strapi["io"]) {
                console.log(
                  "📡 Emitiendo evento al socket para el usuario:",
                  user.id,
                );

                strapi["io"].emit("new_message", { userId: user.id });
              }
            }
          } catch (e) {
            console.error("❌ Error Proceso Redes:", e.message);
          }
        }
      } catch (globalError) {
        console.error("❌ Error Crítico Webhook:", globalError.message);
      }
    });
  },

  async improveMessage(ctx) {
    try {
      const { text } = ctx.request.body;
      if (!text || !text.trim()) {
        return ctx.badRequest("El texto no puede estar vacío");
      }

      const prompt = `Eres un asistente de redacción experto para Koky (ventas de tofu artesanal). 
Tu tarea es corregir la ortografía, mejorar la gramática y optimizar la redacción del siguiente borrador escrito por un asesor de soporte humano.
El mensaje debe sonar muy profesional, amable y cálido, pero manteniendo el mensaje original del asesor y su intención.

Borrador del asesor:
"${text}"

Devuelve ÚNICAMENTE el mensaje mejorado final. No incluyas explicaciones, no incluyas introducciones como "Aquí tienes la corrección", no uses comillas alrededor de la respuesta final y no agregues notas adicionales.`;

      const result = await generateContentWithRetry(prompt);
      const improvedText = result.response.text().trim();

      return { improvedText };
    } catch (error) {
      console.warn("⚠️ Aviso al mejorar mensaje con Gemini (usando texto original):", error.message);
      return { improvedText: ctx.request.body?.text || "" };
    }
  },

  async sendTemplate(ctx) {
    try {
      let { 
        to, 
        templateName = 'novedad_pedido_devolucion', 
        languageCode = 'es_CO', 
        parameters = [], 
        buttonParameters = null,
        headerMedia = null,
        orderId, 
        userId,
        customMessageText 
      } = ctx.request.body;

      if (!to) {
        return ctx.badRequest('El destinatario (to) es obligatorio.');
      }

      // Si es la plantilla oficial de entrega con recetario y no viene headerMedia, asignar imagen oficial
      if (templateName === 'entrega_pedido_recetas' || templateName === 'pedido_entregado_recetas') {
        headerMedia = headerMedia || 'https://koky-backend-production.up.railway.app/pedido_llegado_banner.jpg';
      }

      // Auto-actualización transparente de plantillas legadas de Marketing a la nueva plantilla UTILITY aprobada
      if (templateName === 'recordatorio_carrito_8pm' || templateName === 'recordatorio_carrito_9pm' || templateName === 'aviso_produccion_pedido') {
        strapi.log.info(`🔄 [WHATSAPP AUTO-UPGRADE] Transformando ${templateName} a plantilla UTILITY 'aviso_produccion_pedido'`);
        templateName = 'preparacion_pedido_fresco';
        const clientName = parameters[0] || 'Cliente';
        const productsSummary = parameters[1] || 'su solicitud';
        const rawPaymentUrl = parameters[2] || '';
        
        let queryPart = rawPaymentUrl;
        const qIdx = rawPaymentUrl.indexOf('?');
        if (qIdx !== -1) {
          queryPart = rawPaymentUrl.slice(qIdx);
        }
        
        parameters = [clientName, productsSummary];
        if (!buttonParameters || buttonParameters.length === 0) {
          buttonParameters = [queryPart];
        }
      }

      const normalizedTarget = normalizeWhatsAppTarget(to);
      if (!normalizedTarget) {
        return ctx.badRequest('El destinatario (to) no es un número ni BSUID válido.');
      }
      if (isOwnBusinessPhone(normalizedTarget)) {
        return ctx.badRequest(
          `El número ${normalizedTarget} es el WhatsApp oficial de Koky Food, no el del cliente. Corrige el teléfono del cliente en la orden antes de enviar.`
        );
      }

      // Auto-completar siguiente día hábil dinámico si se envía reprogramacion_produccion_pedido o novedad_producto_entrega_reembolso sin fecha en parameters[2]
      if (templateName === 'reprogramacion_produccion_pedido') {
        const nextBiz = getNextBusinessDayInfo(new Date());
        parameters = [
          parameters[0] || 'Cliente',
          parameters[1] || String(orderId || ''),
          parameters[2] || nextBiz.formatted,
        ];
      } else if (templateName === 'novedad_producto_entrega_reembolso') {
        const nextBiz = getNextBusinessDayInfo(new Date());
        parameters = [
          parameters[0] || 'Cliente',
          parameters[1] || 'un producto',
          parameters[2] || nextBiz.formatted,
        ];
      }

      // 1. Enviar la plantilla vía WhatsApp Meta Graph API
      const result = await strapi.service('api::whatsapp.whatsapp').sendTemplate(
        normalizedTarget,
        templateName,
        parameters,
        languageCode,
        buttonParameters,
        headerMedia
      );

      // 2. Reconstruir texto representativo del mensaje para guardarlo en el chat
      let messageRecordText = customMessageText;
      if (!messageRecordText) {
        if (templateName === 'novedad_pedido_devolucion' || templateName === 'novedad_pedido_reembolso') {
          const [cliente = 'Cliente', asesor = 'Asesor', producto = 'un producto'] = parameters;
          messageRecordText = `Estimado/a ${cliente}, le saluda ${asesor} de Koky.\n\nLamentamos informarle que nos ha surgido un inconveniente con ${producto} de su pedido. Por factores imprevistos en nuestros tiempos de producción, no nos es posible realizar la entrega en la fecha prevista, por lo que le ofrecemos nuestras más sinceras disculpas.\n\nPara no retrasarle más, procederemos con el reembolso del valor correspondiente. Por favor, ¿podría indicarnos por este medio cuál método de reembolso le resulta más conveniente para coordinarlo de inmediato?\n\nAgradecemos enormemente su comprensión y paciencia.`;
        } else if (templateName === 'preparacion_pedido_fresco' || templateName === 'aviso_produccion_pedido') {
          const [cliente = 'Cliente', productos = 'tu pedido'] = parameters;
          messageRecordText = `¡Hola, ${cliente}! Recibe un abrazo de parte del equipo de Koky Food. 👋\n\nNos preocupamos por que mañana tengas en tu mesa tu pedido de ${productos} recién preparado. 🌱\n\nComo cocinamos todo fresco en la noche para tu entrega de mañana, entramos a cocina hoy a las 8:00 PM.\n\nPara alcanzar a preparar tu pedido en la tanda de hoy, puedes confirmar los detalles en el botón de abajo antes de las 8:00 PM.\n\nSi necesitas cambiar algo o prefieres para otro día, escríbenos con toda tranquilidad. ¡Estamos aquí para ayudarte! 😊`;
        } else if (templateName === 'entrega_pedido_recetas' || templateName === 'pedido_entregado_recetas' || templateName === 'pedido_entregado_fresco') {
          const [cliente = 'Cliente', productos = 'tu pedido', detalle = 'en tu dirección'] = parameters;
          messageRecordText = `¡Tu pedido Koky ya fue entregado, ${cliente}!\n\nDetalle: ${detalle}\nConsejo: Recuerda refrigerarlo al recibirlo para conservar toda su frescura artesanal.\n\nLlevamos a tu mesa: ${productos}.\n\nMuchas gracias de corazón por permitirnos cocinar para ti. En el botón de abajo te compartimos ideas deliciosas para prepararlo. ¡Que lo disfrutes mucho!\n\n[🔘 Recetario Koky (https://koky.food/recetas)]`;
        } else if (templateName === 'confirmacion_pedido_logistica') {
          const [cliente = 'Cliente', ordenId = '', direccion = 'tu dirección registrada'] = parameters;
          messageRecordText = `¡Pedido confirmado!\n\nHola ${cliente}, recibimos tu orden #${ordenId} en Koky Food y entra a nuestra cocina esta noche para prepararse fresca. 👨‍🍳\n\nPara programar el despacho de mañana a tu dirección (${direccion}) sin inconvenientes, por favor confírmanos tocando un botón abajo si los datos están bien o si debemos ajustar algún detalle.\n\n[🔘 Sí, todo correcto] [🔘 Tengo una indicación]`;
        } else if (templateName === 'reprogramacion_produccion_pedido') {
          const [cliente = 'Cliente', ordenId = '', fechaEntrega = getNextBusinessDayInfo(new Date()).formatted] = parameters;
          messageRecordText = `Aviso importante\n\nHola ${cliente}, te escribimos con total sinceridad sobre tu orden #${ordenId}.\n\nPor una causa externa ajena a nuestra cocina, hoy no pudimos sacar la producción con la frescura que mereces. Te ofrecemos una sincera disculpa.\n\nTú decides cómo prefieres que lo resolvamos: te entregamos tu pedido prioritario y recién hecho ${fechaEntrega}, o te hacemos el reintegro inmediato de tu dinero.\n\nSi no alcanzas a responder, lo reservamos para ese día.\n\n[🔘 ✅ Sí, recibir ese día] [🔘 Solicitar reintegro]`;
        } else if (templateName === 'novedad_producto_entrega_reembolso') {
          const [cliente = 'Cliente', producto = 'un producto', fechaEntrega = getNextBusinessDayInfo(new Date()).formatted] = parameters;
          messageRecordText = `Importante sobre tu entrega\n\nHola ${cliente}, te escribimos desde Koky.\n\nTe avisamos con total sinceridad: tuvimos un imprevisto en producción con ${producto} de tu pedido y hoy no pudimos despachar esa parte con la frescura que mereces. Te ofrecemos una sincera disculpa.\n\nTú decides cómo prefieres que lo resolvamos:\n• Te hacemos la entrega recién hecha ${fechaEntrega} (sin costo de envío).\n• O te hacemos el reembolso inmediato del valor correspondiente.\n\nToca un botón abajo para coordinarlo de inmediato.\n\nAgradecemos mucho tu comprensión.\n\n[🔘 Recibir ese día] [🔘 Solicitar reembolso]`;
        } else if (templateName === 'orden_en_cocina' || templateName === 'pedido_en_cocina') {
          const [cliente = 'Cliente', ordenId = ''] = parameters;
          messageRecordText = `👨‍🍳 ¡Tu pedido va rumbo a la cocina!\n\nHola ${cliente}, ¡esperamos que estés muy bien! 👨‍🍳\n\nTe confirmamos que tu orden #${ordenId} ya se encuentra en manos de nuestro equipo en cocina para ser preparada fresca esta noche. 🥣\n\nMañana hacia el mediodía te avisaremos cuando tu pedido recién elaborado salga de cocina y se programe su despacho hacia tu dirección. ¡Muchas gracias por tu confianza!`;
        } else if (templateName === 'recordatorio_carrito_8pm' || templateName === 'recordatorio_carrito_9pm') {
          const [cliente = 'Cliente', productos = 'tu pedido', link = ''] = parameters;
          const hora = templateName.includes('9pm') ? '9:00 PM' : '8:00 PM';
          messageRecordText = `¡Hola, ${cliente}! ¿Cómo estás? Un abrazo de parte del equipo de Koky Food. 👋\n\nQueremos asegurarnos de que tengas tu comida saludable y fresca a tiempo para mañana. 🌱✨\n\nA las ${hora} pasamos a cocina tu pedido de ${productos} para elaborarlo fresco esta noche. Si deseas recibirlo mañana, puedes completar tu pago aquí antes de las ${hora}:\n👉 ${link}\n\n¡Con el mayor gusto lo sumamos a la tanda de hoy! 😊`;
        } else {
          messageRecordText = `[Plantilla WhatsApp: ${templateName}] ${parameters.join(' | ')}`;
        }
      }

      // 3. Buscar (o crear) usuario unificado en Omnicanal
      const metaWaId = result?.contacts?.[0]?.wa_id ? String(result.contacts[0].wa_id).trim() : null;
      const resolvedUser = await resolveOrCreateWhatsAppUser(strapi, {
        phone: metaWaId || normalizedTarget,
        bsuid: isBSUID(normalizedTarget) ? normalizedTarget : null,
        name: typeof parameters?.[0] === 'string' ? parameters[0] : null,
        orderId,
        preferredUserId: userId || null,
      });
      const targetUserId = resolvedUser?.id || (userId ? Number(userId) : null);

      // 4. Guardar en api::chat.chat con sent_to_meta: true (chat/lifecycles.js emitirá 'new_message' con userId)
      let chatEntry = null;
      const templateWamid = result?.messages?.[0]?.id || null;

      if (targetUserId) {
        chatEntry = await strapi.entityService.create('api::chat.chat', {
          data: {
            sender: 'Agent',
            message: messageRecordText,
            sent_to_meta: true,
            wamid: templateWamid,
            delivery_status: 'sent',
            timestamp: new Date(),
            publishedAt: new Date(),
            users_permissions_user: targetUserId
          }
        });
      }

      return ctx.send({
        success: true,
        metaResponse: result,
        chatEntry
      });
    } catch (error) {
      console.error('❌ Error en sendTemplate controller:', error.response?.data || error.message);
      return ctx.badRequest(
        error.response?.data?.error?.message || error.message || 'Error enviando plantilla de WhatsApp'
      );
    }
  },
};

