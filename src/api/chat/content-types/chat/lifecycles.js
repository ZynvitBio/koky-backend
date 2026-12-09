// @ts-nocheck
'use strict';

const {
  isBSUID,
  normalizeWhatsAppTarget,
  isOwnBusinessPhone,
} = require('../../../../utils/whatsapp-identity');

module.exports = {
  async afterCreate(event) {
    const { result } = event;

    // 1. NOTIFICACIÓN EN TIEMPO REAL: Emitimos por socket para actualizar el dashboard de inmediato
    try {
      const chatConUsuario = await strapi.entityService.findOne('api::chat.chat', result.id, {
        populate: ['users_permissions_user'],
      });
      const usuario = chatConUsuario ? chatConUsuario['users_permissions_user'] : null;
      if (usuario && strapi.io) {
        strapi.io.emit('new_message', { 
          id: result.id,
          userId: usuario.id,
          wamid: result.wamid || '',
          message: result.message,
          sender: result.sender,
          createdAt: result.createdAt,
          delivery_status: result.delivery_status || 'sending'
        });
      }
    } catch (socketErr) {
      console.error('❌ Error emitiendo socket en lifecycles:', socketErr.message);
    }

    // 2. SEGURIDAD: Solo procesamos mensajes escritos por el 'Agent' (tú o Kira)
    // y evitamos envíos duplicados.
    if (result.sender !== 'Agent') return;
    if (result.sent_to_meta === true) return;

    // 2. BUSCAMOS AL USUARIO Y ADJUNTOS: Necesitamos saber a qué número o ID enviar el mensaje.
    const chatCompleto = await strapi.entityService.findOne('api::chat.chat', result.id, {
      populate: ['users_permissions_user', 'attachments'],
    });

    const usuario = chatCompleto ? chatCompleto['users_permissions_user'] : null;
    const adjuntos = chatCompleto ? chatCompleto['attachments'] : [];
    if (!usuario) return;

    // Apagar el bot Kira automáticamente ya que el agente humano está interactuando
    if (usuario.kira_active !== false && usuario.kira_active !== 0) {
      await strapi.entityService.update('plugin::users-permissions.user', usuario.id, {
        data: { kira_active: false },
      });
    }

    // --- LIMPIEZA: Se eliminó el bloque de obtención de avatar para WhatsApp ---
    // Esto evita errores 400 innecesarios y hace el envío más rápido.

    // 3. MARCACIÓN: Marcamos como enviado para que Strapi no lo procese dos veces.
    await strapi.entityService.update('api::chat.chat', result.id, {
      // @ts-ignore
      data: { sent_to_meta: true },
    });

    const mensajeTexto = result.message;
    const emailUser = String(usuario.email || '').trim().toLowerCase();
    const isSocialNetworkChannel =
      emailUser.includes('@instagram.koky') || emailUser.includes('@facebook.koky');

    try {
      // 3. Determinamos el canal de destino explícitamente (Redes Sociales vs WhatsApp)
      if (isSocialNetworkChannel) {
        const socialTarget = emailUser.split('@')[0] || usuario.social_id || '';
        if (mensajeTexto && socialTarget) {
          await strapi.service('api::whatsapp.whatsapp').sendDirectMessage(socialTarget, mensajeTexto);
        }
      } else if (emailUser.includes('@koky.food') || emailUser.includes('@wa.koky') || usuario.whatsapp_id) {
        // Priorizar siempre el teléfono real (no-BSUID) sobre un BSUID legado en email o social_id
        const emailPrefix = (emailUser.includes('@koky.food') || emailUser.includes('@wa.koky'))
          ? String(usuario.email).trim().split('@')[0]
          : '';
        const candidates = [
          usuario.whatsapp_id,
          emailPrefix,
          usuario.social_id,
          usuario.username,
        ]
          .map((c) => normalizeWhatsAppTarget(c))
          .filter((c) => c && !isOwnBusinessPhone(c));

        const realPhoneCandidate = candidates.find((c) => !isBSUID(c));
        const idDestino = realPhoneCandidate || candidates[0] || '';

        if (idDestino) {
          let metaResponse = null;
          // Enviar mensaje de texto si existe
          if (mensajeTexto) {
            metaResponse = await strapi.service('api::whatsapp.whatsapp').sendText(idDestino, mensajeTexto);
          }
          // Enviar adjuntos si existen
          if (adjuntos && adjuntos.length > 0) {
            for (const file of adjuntos) {
              const fileUrl = file.url.startsWith('http') 
                ? file.url 
                : `https://koky-backend-production.up.railway.app${file.url}`;
              metaResponse = await strapi.service('api::whatsapp.whatsapp').sendMedia(idDestino, fileUrl, file.mime, file.name);
            }
          }

          const wamid = metaResponse?.messages?.[0]?.id;
          if (wamid) {
            try {
              await strapi.entityService.update('api::chat.chat', result.id, {
                data: { wamid: wamid, delivery_status: 'sent' }
              });
              if (strapi.io) {
                strapi.io.emit('message_status_update', {
                  chatId: result.id,
                  wamid: wamid,
                  status: 'sent',
                  userId: usuario.id
                });
              }
            } catch (wamidErr) {
              console.warn('⚠️ No se pudo asociar wamid al chat:', wamidErr.message);
            }
          }
        } else {
          console.warn('⚠️ Intentando enviar WhatsApp pero el ID de destino quedó vacío o es inválido.');
        }
      } else if (usuario.social_id) {
        if (mensajeTexto) {
          await strapi.service('api::whatsapp.whatsapp').sendDirectMessage(usuario.social_id, mensajeTexto);
        }
      }
    } catch (error) {
      console.error('❌ Error en el envío a Meta:', error.message);
      try {
        const errorDesc = error.response?.data?.error?.message || error.message || 'Error desconocido';
        await strapi.entityService.update('api::chat.chat', result.id, {
          data: { delivery_status: 'failed', delivery_error: errorDesc }
        });
        if (strapi.io) {
          strapi.io.emit('message_status_update', {
            chatId: result.id,
            status: 'failed',
            error: errorDesc,
            userId: usuario?.id
          });
        }
      } catch (saveErr) {}
    }
  },
};