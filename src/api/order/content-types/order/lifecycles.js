"use strict";

const axios = require("axios");
const {
  isBSUID,
  normalizeWhatsAppTarget,
  isOwnBusinessPhone,
  sanitizeTemplateText,
  resolveOrCreateWhatsAppUser,
} = require("../../../../utils/whatsapp-identity");

module.exports = {
  async beforeCreate(event) {
    const { data } = event.params;
    
    // Asignar automáticamente la fecha de entrega (delivery_date) si no viene definida
    if (!data.delivery_date) {
      data.delivery_date = calculateDeliveryDate(new Date());
      strapi.log.info(`[Lifecycle Order] Fecha de entrega calculada en beforeCreate: ${data.delivery_date}`);
    }
  },

  async beforeUpdate(event) {
    const { data, where } = event.params;
    
    // Si se está actualizando el estado de la orden o las notas, guardamos el estado actual como "anterior"
    if (data && (data.order_status !== undefined || data.shipping_notes !== undefined || data.delivery_window !== undefined)) {
      try {
        let existingOrder = null;
        const docId = where?.documentId || where?.document_id;

        // 1. Intentar obtener el documento oficial vía Document Service (Strapi v5)
        if (docId) {
          try {
            existingOrder = await strapi.documents("api::order.order").findOne({
              documentId: docId,
              populate: ["users_permissions_users"],
            });
          } catch (docErr) {}
        }

        // 2. Fallback de seguridad: buscar en base de datos ordenando por ID descendente
        if (!existingOrder) {
          existingOrder = await strapi.db.query("api::order.order").findOne({
            where,
            orderBy: { id: "desc" },
            populate: ["users_permissions_users"],
          });
        }

        if (existingOrder) {
          const effectiveWhatsappId =
            data.whatsapp_id !== undefined ? data.whatsapp_id : existingOrder.whatsapp_id;
          const effectiveCustomerName =
            data.customer_name !== undefined ? data.customer_name : existingOrder.customer_name;
          const linkedUserId = existingOrder.users_permissions_users?.[0]?.id || null;

          let userId = null;
          let resolvedTarget = normalizeWhatsAppTarget(effectiveWhatsappId);

          if (resolvedTarget && !isOwnBusinessPhone(resolvedTarget)) {
            const dbUser = await resolveOrCreateWhatsAppUser(strapi, {
              phone: resolvedTarget,
              name: effectiveCustomerName,
              orderId: existingOrder.id,
              preferredUserId: linkedUserId,
            });
            if (dbUser) {
              userId = dbUser.id;
              // Si el usuario unificado ya tiene teléfono real y la orden tenía un BSUID, preferir el teléfono real
              const userNormalizedWa = normalizeWhatsAppTarget(dbUser.whatsapp_id);
              if (userNormalizedWa && !isBSUID(userNormalizedWa) && !isOwnBusinessPhone(userNormalizedWa)) {
                resolvedTarget = userNormalizedWa;
              }
            }
          } else if (resolvedTarget && isOwnBusinessPhone(resolvedTarget)) {
            strapi.log.error(
              `[Lifecycle Order] La orden #${existingOrder.id} tiene guardado el número propio de Koky (${resolvedTarget}) en whatsapp_id. Corrige el teléfono del cliente en la orden.`
            );
          }

          event.state = {
            previousStatus: existingOrder.order_status,
            whatsappId: resolvedTarget || effectiveWhatsappId,
            customerName: effectiveCustomerName,
            orderId: existingOrder.id,
            shippingAddress: existingOrder.shipping_address,
            shippingNotes: existingOrder.shipping_notes,
            deliveryWindow: existingOrder.delivery_window,
            userId: userId,
          };
        }
      } catch (err) {
        strapi.log.error(`[Lifecycle Order] Error en beforeUpdate: ${err.message}`);
      }
    }
  },

  async afterUpdate(event) {
    try {
      const { result, params, state } = event;
      const { data } = params;

      // Detectamos si el pago fue aprobado (o si se asigna cabify_parcel_id) y el stock no se ha descontado aún
      const isApproved = (data && data.payment_status === "APPROVED") || (result && result.payment_status === "APPROVED");
      const hasCabify = (data && data.cabify_parcel_id) || (result && result.cabify_parcel_id);

      if ((isApproved || hasCabify) && !result.stock_deducted) {
        try {
          strapi.log.info(`[Lifecycle Order] Descontando stock para la orden ID: ${result.id}`);
          await deductOrderStock(result);

          // Marcamos la orden con stock_deducted = true para no repetir el proceso
          await strapi.documents("api::order.order").update({
            documentId: result.documentId,
            data: {
              stock_deducted: true,
            },
          });
          strapi.log.info(`[Lifecycle Order] Stock marcado como descontado para la orden ID: ${result.id}`);
        } catch (err) {
          strapi.log.error(`[Lifecycle Order] Error al descontar stock en afterUpdate: ${err.message}`);
        }
      }

      // --- ENVÍO DE NOTIFICACIONES WHATSAPP POR CAMBIO DE ESTADO ---
      if (state && data && data.order_status && data.order_status !== state.previousStatus) {
        const newStatus = data.order_status;
        const to = normalizeWhatsAppTarget(state.whatsappId);
        const safeCustomerName = sanitizeTemplateText(state.customerName, "Cliente");
        const orderId = state.orderId;

        if (to && isOwnBusinessPhone(to)) {
          strapi.log.error(
            `[Lifecycle Order] Envío abortado para la orden #${orderId}: whatsapp_id (${to}) corresponde al número propio de Koky.`
          );
        } else if (to) {
          const whatsapp_token = process.env.WHATSAPP_TOKEN;

          if (whatsapp_token) {
            try {
              const waService = strapi.service("api::whatsapp.whatsapp");
              let messageText = "";
              let metaResponse = null;

              if (newStatus === "PREPARING") {
                const rawAddress = data.shipping_address !== undefined ? data.shipping_address : state.shippingAddress;
                const rawNotes = data.shipping_notes !== undefined ? data.shipping_notes : state.shippingNotes;
                const cleanAddress = buildFullCustomerAddress(rawAddress, rawNotes);

                try {
                  strapi.log.info(`[Lifecycle Order] Estado cambió a PREPARING. Enviando plantilla confirmacion_pedido_logistica a ${to} (dir: ${cleanAddress})...`);
                  metaResponse = await waService.sendTemplate(
                    to,
                    "confirmacion_pedido_logistica",
                    [safeCustomerName, String(orderId), cleanAddress],
                    "es_CO"
                  );

                  messageText = `¡Pedido confirmado!\n\nHola ${safeCustomerName}, recibimos tu orden #${orderId} en Koky Food y entra a nuestra cocina esta noche para prepararse fresca. 👨‍🍳\n\nPara programar el despacho de mañana a tu dirección (${cleanAddress}) sin inconvenientes, por favor confírmanos tocando un botón abajo si los datos están bien o si debemos ajustar algún detalle.\n\n[🔘 Sí, todo correcto] [🔘 Tengo una indicación]`;
                } catch (confirmErr) {
                  strapi.log.warn(`[Lifecycle Order] Falló confirmacion_pedido_logistica (${confirmErr.response?.data?.error?.message || confirmErr.message}). Respaldo a orden_en_cocina...`);
                  metaResponse = await waService.sendTemplate(
                    to,
                    "orden_en_cocina",
                    [safeCustomerName, String(orderId)],
                    "es_CO"
                  );

                  messageText = `👨‍🍳 ¡Tu pedido va rumbo a la cocina!\n\nHola ${safeCustomerName}, ¡esperamos que estés muy bien! 👨‍🍳\n\nTe confirmamos que tu orden #${orderId} ya se encuentra en manos de nuestro equipo en cocina para ser preparada fresca esta noche. 🥣\n\nMañana hacia el mediodía te avisaremos cuando tu pedido recién elaborado salga de cocina y se programe su despacho hacia tu dirección. ¡Muchas gracias por tu confianza!`;
                }
              } else if (newStatus === "READY") {
                // Calcular saludo según la hora de Bogotá (UTC-5)
                const formatter = new Intl.DateTimeFormat("en-US", {
                  timeZone: "America/Bogota",
                  hour: "numeric",
                  hour12: false
                });
                const hour = parseInt(formatter.format(new Date()), 10);
                const greeting = hour < 12 ? "¡buenos días!" : "¡buenas tardes!";

                strapi.log.info(`[Lifecycle Order] Estado cambió a READY. Enviando plantilla simple pedido_listo_cocina a ${to}...`);
                metaResponse = await waService.sendTemplate(
                  to,
                  "pedido_listo_cocina",
                  [safeCustomerName, greeting, String(orderId)],
                  "es_CO"
                );

                messageText = `¡Tu pedido está listo y fresco! 🥦\n\nHola ${safeCustomerName}, ${greeting} Queremos contarte que tu tofu artesanal ya está recién preparado y ha salido de nuestra cocina. 🧑‍🍳\n\nTu pedido #${orderId} será despachado en el transcurso de esta tarde. Tan pronto como el conductor vaya en camino hacia tu dirección, te enviaremos un nuevo mensaje con la hora estimada de llegada para que puedas programarte para recibirlo.\n\n¡Gracias por elegir lo fresco y natural!`;
              } else if (newStatus === "SHIPPED") {
                const rawWindow = data.delivery_window !== undefined ? data.delivery_window : state.deliveryWindow;
                const deliveryWindow = sanitizeTemplateText(rawWindow, "en el transcurso de la tarde");
                strapi.log.info(`[Lifecycle Order] Estado cambió a SHIPPED. Enviando plantilla pedido_en_camino a ${to} con ventana: ${deliveryWindow}...`);
                metaResponse = await waService.sendTemplate(
                  to,
                  "pedido_en_camino",
                  [safeCustomerName, String(orderId), deliveryWindow],
                  "es_CO"
                );

                messageText = `🛵 Pedido en Camino\n\nHola ${safeCustomerName}, ¡tu pedido de Koky Food ya va en camino hacia tu dirección! 🚀\n\nTu entrega #${orderId} llegará aproximadamente ${deliveryWindow}.\n\n*Recomendación:* Recuerda que nuestro tofu es artesanal y fresco, por lo que te sugerimos refrigerarlo tan pronto como lo recibas para conservar su frescura intacta. 🧊\n\nSi tienes alguna duda o necesitas dar indicaciones adicionales al conductor, puedes responder directamente a este mensaje.`;
              }

              // Guardar registro en la base de datos de chat si se envió el mensaje
              if (messageText) {
                const templateWamid = metaResponse?.messages?.[0]?.id || null;
                let targetUserId = state.userId;

                if (!targetUserId) {
                  const metaWaId = metaResponse?.contacts?.[0]?.wa_id || null;
                  const fallbackUser = await resolveOrCreateWhatsAppUser(strapi, {
                    phone: metaWaId || to,
                    bsuid: isBSUID(to) ? to : null,
                    name: safeCustomerName,
                    orderId,
                  });
                  targetUserId = fallbackUser?.id || null;
                }

                if (targetUserId) {
                  const createdChat = await strapi.entityService.create("api::chat.chat", {
                    data: {
                      sender: "Kira",
                      message: messageText,
                      sent_to_meta: true,
                      wamid: templateWamid,
                      delivery_status: "sent",
                      timestamp: new Date(),
                      publishedAt: new Date(),
                      users_permissions_user: targetUserId
                    }
                  });
                  strapi.log.info(`[Lifecycle Order] Plantilla guardada en Omnicanal (chat ID: ${createdChat?.id}, userId: ${targetUserId}, wamid: ${templateWamid})`);
                } else {
                  strapi.log.error(`[Lifecycle Order] No se pudo resolver usuario de Omnicanal para guardar la plantilla enviada a ${to} (orden #${orderId}).`);
                }
              }
            } catch (wsErr) {
              strapi.log.error(`[Lifecycle Order] Error enviando plantilla de WhatsApp a ${to}: ${wsErr.response?.data ? JSON.stringify(wsErr.response.data) : wsErr.message}`);
            }
          } else {
            strapi.log.warn("[Lifecycle Order] WHATSAPP_TOKEN no configurado. Se omite envío de plantilla.");
          }
        }
      }
    } catch (globalErr) {
      strapi.log.error(`[Lifecycle Order Global Error] Error en afterUpdate: ${globalErr.message}`);
    }
  },

  async afterCreate(event) {
    const { result } = event;

    strapi.log.info(
      `[Lifecycle Order] afterCreate ejecutado para la orden ID: ${result.id}, DocumentID: ${result.documentId}`
    );
  },
};

/**
 * Calcula la fecha de entrega según las reglas de negocio de Koky:
 * - Despachos de lunes a viernes.
 * - Sábado y Domingo no hay entregas, todos los pedidos de viernes, sábado y domingo se entregan el lunes.
 * - Lunes a Jueves: pedidos antes de las 20:00 (8:00 PM) se entregan mañana (D+1). Pedidos después de las 20:00 se entregan el día después (D+2). Si cae en sábado, se pasa al lunes.
 */
function calculateDeliveryDate(createdAtDate) {
  // Convertir a la hora de Bogotá para asegurar consistencia
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  
  const parts = formatter.formatToParts(new Date(createdAtDate));
  const year = parseInt(parts.find(p => p.type === 'year').value);
  const month = parseInt(parts.find(p => p.type === 'month').value) - 1;
  const day = parseInt(parts.find(p => p.type === 'day').value);
  const hour = parseInt(parts.find(p => p.type === 'hour').value);

  const bogotaDate = new Date(year, month, day, hour);
  const dayOfWeek = bogotaDate.getDay(); // 0 = Dom, 1 = Lun, ...

  const KOKY_VACATION_DATES = new Set([
    '2026-12-31',
    '2027-01-01',
    '2027-01-02',
    '2027-01-03',
    '2027-01-04',
    '2027-01-05',
    '2027-01-06',
  ]);

  const isHoliday = (dateToCheck) => {
    const y = dateToCheck.getFullYear();
    const holidays = getColombianHolidays(y);
    const m = String(dateToCheck.getMonth() + 1).padStart(2, '0');
    const d = String(dateToCheck.getDate()).padStart(2, '0');
    const dateStr = `${y}-${m}-${d}`;
    return holidays.has(dateStr) || KOKY_VACATION_DATES.has(dateStr);
  };

  const isWeekend = (dateToCheck) => {
    const d = dateToCheck.getDay();
    return d === 0 || d === 6;
  };

  let targetDate = new Date(bogotaDate);

  // Determinamos la ventana del fin de semana largo (Jueves 8:00 PM al Domingo 8:00 PM)
  const isWeekendWindow = 
    (dayOfWeek === 4 && hour >= 20) || // Jueves después de las 8 PM
    (dayOfWeek === 5) ||               // Viernes todo el día
    (dayOfWeek === 6) ||               // Sábado todo el día
    (dayOfWeek === 0 && hour < 20);    // Domingo antes de las 8 PM

  if (isWeekendWindow) {
    // Pedidos en ventana de fin de semana se entregan el lunes inicialmente
    const daysToAdd = dayOfWeek === 4 ? 4 : (dayOfWeek === 5 ? 3 : (dayOfWeek === 6 ? 2 : 1));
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

  const yyyy = targetDate.getFullYear();
  const mm = String(targetDate.getMonth() + 1).padStart(2, '0');
  const dd = String(targetDate.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Descuenta el stock de los productos incluidos en la orden.
 * Si el item indica que fue comprado como "Disponible Hoy" (availableToday), descuenta de immediateDeliveryStock.
 * De lo contrario, descuenta de stock regular.
 */
async function deductOrderStock(order) {
  if (!order || !order.items) return;

  let items = order.items;
  if (typeof items === "string") {
    try {
      items = JSON.parse(items);
    } catch (e) {
      strapi.log.error(`[Stock Deduction] Error al parsear items: ${e.message}`);
      return;
    }
  }

  if (!Array.isArray(items)) return;

  for (const item of items) {
    if (!item.id) continue;

    try {
      // Buscar el producto por id numérico usando db.query
      const product = await strapi.db.query("api::product.product").findOne({
        where: {
          id: item.id,
        },
      });

      if (product) {
        const qty = Number(item.quantity) || 0;
        let updateData = {};

        if (item.availableToday === true) {
          // Descontar de Tofu Express (Disponible Hoy)
          const newImmediateStock = Math.max(0, (product.immediateDeliveryStock || 0) - qty);
          updateData = { 
            immediateDeliveryStock: newImmediateStock,
            availableToday: newImmediateStock > 0
          };
          strapi.log.info(
            `[Stock] Producto ${product.name} (Express) stock anterior: ${product.immediateDeliveryStock}, nuevo: ${newImmediateStock}, availableToday: ${newImmediateStock > 0}`
          );
        } else {
          // Descontar de stock regular
          const newStock = Math.max(0, (product.stock || 0) - qty);
          updateData = { stock: newStock };
          strapi.log.info(
            `[Stock] Producto ${product.name} regular stock anterior: ${product.stock}, nuevo: ${newStock}`
          );
        }

        // Actualizar en Strapi
        await strapi.documents("api::product.product").update({
          documentId: product.documentId,
          data: updateData,
        });
        await strapi.documents("api::product.product").publish({
          documentId: product.documentId,
        });
      }
    } catch (err) {
      strapi.log.error(
        `[Stock Deduction] Error al descontar stock del producto id ${item.id}: ${err.message}`
      );
    }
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

async function sendWhatsAppTemplate(phone_number_id, token, to, templateName, bodyParameters, buttonParameters = null, headerMedia = null) {
  try {
    const components = [
      {
        type: "body",
        parameters: bodyParameters
      }
    ];

    if (headerMedia) {
      components.unshift({
        type: "header",
        parameters: [
          {
            type: "image",
            image: { link: headerMedia }
          }
        ]
      });
    }

    if (buttonParameters) {
      components.push({
        type: "button",
        sub_type: "flow",
        index: 0,
        parameters: buttonParameters
      });
    }

    const target = String(to).trim();
    const isBSUID = /^[a-zA-Z]{2}\./.test(target);
    const templatePayload = {
      messaging_product: "whatsapp",
      type: "template",
      template: {
        name: templateName,
        language: { code: "es_CO" },
        components: components
      }
    };

    if (isBSUID) {
      templatePayload.recipient = target;
    } else {
      templatePayload.to = target.replace(/\D/g, '');
    }

    const response = await axios({
      method: "POST",
      url: `https://graph.facebook.com/v21.0/${phone_number_id}/messages`,
      data: templatePayload,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json"
      }
    });
    const sentWamid = response?.data?.messages?.[0]?.id || null;
    strapi.log.info(`[Lifecycle Order] Plantilla de WhatsApp ${templateName} enviada con éxito a ${to}. (wamid: ${sentWamid || "N/A"})`);
    return response.data;
  } catch (err) {
    strapi.log.error(
      `[Lifecycle Order] Error en API de Meta al enviar plantilla ${templateName}:`,
      err.response?.data || err.message
    );
    throw err;
  }
}

/**
 * Combina shipping_address + shipping_notes (torre, apto, conjunto, portería) para mostrar la dirección completa
 * en confirmacion_pedido_logistica, eliminando etiquetas internas entre corchetes ([...]) y evitando duplicados.
 */
function buildFullCustomerAddress(rawAddress, rawNotes) {
  const baseAddress = sanitizeTemplateText(rawAddress, "tu dirección registrada");
  const strippedInternalTags = String(rawNotes || "")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/^[\s\-|:]+|[\s\-|:]+$/g, "");
  const cleanNotes = sanitizeTemplateText(strippedInternalTags, "");

  if (!cleanNotes) {
    return baseAddress;
  }

  const normAddr = baseAddress.toLowerCase();
  const normNotes = cleanNotes.toLowerCase();
  const notesWithoutLabel = normNotes.replace(/^apto\/torre:\s*/i, "").trim();

  if (normAddr.includes(normNotes) || (notesWithoutLabel && normAddr.includes(notesWithoutLabel))) {
    return baseAddress;
  }

  return sanitizeTemplateText(`${baseAddress} - ${cleanNotes}`, baseAddress);
}
