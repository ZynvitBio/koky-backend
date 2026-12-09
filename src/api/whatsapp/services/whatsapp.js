// @ts-nocheck
'use strict';
const axios = require('axios');
const { isBSUID: checkIsBSUID, normalizeWhatsAppTarget } = require('../../../utils/whatsapp-identity');

let cachedPageToken = null;

async function getPageAccessToken() {
  if (cachedPageToken) return cachedPageToken;
  const sysToken = process.env.MESSENGER_PAGE_TOKEN;
  try {
    const res = await axios.get(`https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token&access_token=${sysToken}`);
    if (res.data && res.data.data && res.data.data.length > 0) {
      cachedPageToken = res.data.data[0].access_token;
      return cachedPageToken;
    }
  } catch (e) {
    console.error("[Servicio Social] Error obteniendo Page Token:", e.response ? e.response.data : e.message);
  }
  return sysToken;
}

module.exports = ({ strapi }) => ({
  // 1. ENVIO WHATSAPP (Soporte Dual: Teléfonos Estándar y BSUID Privados)
  async sendTemplate(to, templateName, bodyParameters = [], languageCode = "es_CO", buttonParameters = null, headerMedia = null) {
    const accessToken = process.env.WHATSAPP_TOKEN;
    const phoneNumberId = process.env.ID_PHONE_WS || "1037050959491352";
    const url = `https://graph.facebook.com/v22.0/${phoneNumberId}/messages`;
    const target = normalizeWhatsAppTarget(to);
    const isBSUID = checkIsBSUID(target);

    if (!target) {
      throw new Error(`Destinatario de WhatsApp inválido: ${to}`);
    }

    const components = [
      {
        type: "body",
        parameters: bodyParameters.map(param => (typeof param === 'string' ? { type: "text", text: param } : param))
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

    if (buttonParameters && buttonParameters.length > 0) {
      const isUrlButton = buttonParameters.some(p => typeof p === 'string' && (p.startsWith('http') || p.startsWith('?') || p.includes('=')));
      components.push({
        type: "button",
        sub_type: isUrlButton ? "url" : "quick_reply",
        index: "0",
        parameters: buttonParameters.map(p => (typeof p === 'string' ? { type: "text", text: p } : p))
      });
    }

    const candidateLanguages = [languageCode, 'es', 'es_LA', 'es_ES'].filter((val, idx, self) => self.indexOf(val) === idx);
    let lastError = null;

    for (const lang of candidateLanguages) {
      const payload = {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        type: "template",
        template: {
          name: templateName,
          language: { code: lang },
          components: components
        }
      };

      if (isBSUID) {
        payload.recipient = target;
      } else {
        payload.to = target;
      }

      console.log(
        `📤 [META TEMPLATE SEND] (intentando idioma ${lang})`,
        JSON.stringify({ phoneNumberId, target, isBSUID, payload }, null, 2)
      );

      try {
        const response = await axios({
          method: "POST",
          url: url,
          data: payload,
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          },
        });

        console.log(
          `📤 [META TEMPLATE RESPONSE] Éxito con idioma ${lang}:`,
          JSON.stringify(response.data, null, 2)
        );

        return response.data;
      } catch (error) {
        lastError = error;
        const errData = error.response ? error.response.data : null;
        console.error(`[Servicio WA Template] Error con idioma ${lang}:`, errData || error.message);
        
        // Si el error no es de traducción/idioma (#132001), no seguimos reintentando otros idiomas
        const isTranslationErr = errData?.error?.code === 132001 || 
                                (errData?.error?.message && errData.error.message.includes('translation'));
        if (!isTranslationErr) {
          throw error;
        }
      }
    }

    throw lastError;
  },

  async sendText(to, message) {
    const accessToken = process.env.WHATSAPP_TOKEN;
    const phoneNumberId = process.env.ID_PHONE_WS || "1037050959491352";
    const url = `https://graph.facebook.com/v22.0/${phoneNumberId}/messages`;
    const target = normalizeWhatsAppTarget(to);
    const isBSUID = checkIsBSUID(target);

    if (!target) {
      throw new Error(`Destinatario de WhatsApp inválido: ${to}`);
    }

    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      type: "text",
      text: { preview_url: false, body: message }
    };

    if (isBSUID) {
      payload.recipient = target;
    } else {
      payload.to = target;
    }

    console.log(
      "📤 [META SEND]",
      JSON.stringify({
        phoneNumberId,
        target,
        isBSUID,
        payload
      }, null, 2)
    );

    try {
      const response = await axios({
        method: "POST",
        url: url,
        data: payload,
        headers: { 
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
      });

      console.log(
        "📤 [META SEND RESPONSE]",
        JSON.stringify(response.data, null, 2)
      );

      return response.data;
    } catch (error) {
      console.error("[Servicio WA] Error:", error.response ? error.response.data : error.message);
      throw error;
    }
  },

  async sendMedia(to, mediaUrl, mimeType, filename) {
    const accessToken = process.env.WHATSAPP_TOKEN;
    const phoneNumberId = process.env.ID_PHONE_WS || "1037050959491352";
    const url = `https://graph.facebook.com/v22.0/${phoneNumberId}/messages`;
    const target = normalizeWhatsAppTarget(to);
    const isBSUID = checkIsBSUID(target);

    if (!target) {
      throw new Error(`Destinatario de WhatsApp inválido: ${to}`);
    }

    // Clasificar tipo de archivo
    const isImage = mimeType && mimeType.startsWith('image/');
    const type = isImage ? 'image' : 'document';
    
    const mediaPayload = isImage 
      ? { link: mediaUrl }
      : { link: mediaUrl, filename: filename || 'documento' };

    const payload = {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      type: type,
      [type]: mediaPayload
    };

    if (isBSUID) {
      payload.recipient = target;
    } else {
      payload.to = target;
    }

    try {
      const response = await axios({
        method: "POST",
        url: url,
        data: payload,
        headers: { 
          'Authorization': `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
      });
      return response.data;
    } catch (error) {
      console.error(`[Servicio WA] Error enviando media (${type}):`, error.response ? error.response.data : error.message);
      throw error;
    }
  },

  // 2. ENVIO INSTAGRAM/FACEBOOK DIRECT MESSAGE
  async sendDirectMessage(recipientId, message) {
    const accessToken = await getPageAccessToken();
    const url = `https://graph.facebook.com/v21.0/me/messages`;

    try {
      const response = await axios.post(
        url,
        {
          recipient: { id: recipientId },
          message: { text: message }
        },
        {
          headers: { 
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error("[Servicio Social] Error:", error.response ? error.response.data : error.message);
      throw error;
    }
  },

  // 3. CAPTURA DE PERFIL
  async getUserProfile(externalId, platform) {
    try {
      if (platform === 'whatsapp') return null;

      const igToken = await getPageAccessToken();
      const urlSocial = `https://graph.facebook.com/v21.0/${externalId}?fields=name,profile_pic&access_token=${igToken}`;
      const responseSocial = await axios.get(urlSocial);
      
      return {
        name: responseSocial.data.name || null,
        avatar_url: responseSocial.data.profile_pic || null
      };

    } catch (error) {
      console.log(`[Servicio Social] No se pudo obtener perfil para ${externalId}: ${error.message}`);
      return null;
    }
  },

  // 4. RESPUESTA PRIVADA A UN COMENTARIO DE INSTAGRAM (COMMENT-TO-DM)
  async replyCommentPrivate(commentId, message) {
    const accessToken = await getPageAccessToken();
    const url = `https://graph.facebook.com/v21.0/me/messages`;

    try {
      const response = await axios.post(
        url,
        {
          recipient: { comment_id: commentId },
          message: { text: message }
        },
        {
          headers: { 
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error("[Servicio Social - Reply Private] Error:", error.response ? error.response.data : error.message);
      throw error;
    }
  },

  // 5. RESPUESTA PUBLICA EN EL HILO DEL COMENTARIO DE INSTAGRAM
  async replyCommentPublic(commentId, message) {
    const accessToken = await getPageAccessToken();
    const url = `https://graph.facebook.com/v21.0/${commentId}/replies`;

    try {
      const response = await axios.post(
        url,
        { message },
        {
          headers: { 
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json'
          }
        }
      );
      return response.data;
    } catch (error) {
      console.error("[Servicio Social - Reply Public] Error:", error.response ? error.response.data : error.message);
      throw error;
    }
  }
});