// @ts-nocheck
'use strict';

const BSUID_REGEX = /^[a-zA-Z]{2}\./;
const DEFAULT_BUSINESS_PHONES = ['573019447660'];

function isBSUID(value) {
  if (!value) return false;
  return BSUID_REGEX.test(String(value).trim());
}

function normalizeWhatsAppTarget(raw) {
  if (raw === null || raw === undefined) return '';
  const str = String(raw).trim();
  if (!str || str === 'undefined' || str === 'null') return '';
  if (isBSUID(str)) return str;

  const digits = str.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('3')) {
    return `57${digits}`;
  }
  return digits;
}

function isOwnBusinessPhone(target) {
  const normalized = normalizeWhatsAppTarget(target);
  if (!normalized || isBSUID(normalized)) return false;
  const envPhone = normalizeWhatsAppTarget(process.env.KOKY_BUSINESS_PHONE || '');
  const ownPhones = new Set(DEFAULT_BUSINESS_PHONES);
  if (envPhone) ownPhones.add(envPhone);
  return ownPhones.has(normalized);
}

function buildWhatsappIdVariants(identifiers) {
  const variants = new Set();
  const list = Array.isArray(identifiers) ? identifiers : [identifiers];

  for (const raw of list) {
    if (!raw || raw === 'undefined' || raw === 'null') continue;
    const str = String(raw).trim();
    if (!str) continue;
    variants.add(str);

    if (isBSUID(str)) continue;

    const digits = str.replace(/\D/g, '');
    if (!digits) continue;
    variants.add(digits);
    variants.add(`+${digits}`);

    if (digits.startsWith('57') && digits.length === 12) {
      const local = digits.slice(2);
      variants.add(local);
      variants.add(`+${local}`);
      variants.add(`+57 ${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`);
    } else if (digits.length === 10 && digits.startsWith('3')) {
      variants.add(`57${digits}`);
      variants.add(`+57${digits}`);
      variants.add(`+57 ${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`);
    }
  }

  return Array.from(variants);
}

function sanitizeTemplateText(text, fallback = 'Cliente') {
  const cleaned = String(text || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || fallback;
}

function getLatestChatTimestamp(user) {
  const chats = Array.isArray(user?.chats) ? user.chats : [];
  let maxTs = 0;
  for (const c of chats) {
    const rawDate = c?.timestamp || c?.createdAt;
    if (!rawDate) continue;
    const ts = new Date(rawDate).getTime();
    if (!Number.isNaN(ts) && ts > maxTs) {
      maxTs = ts;
    }
  }
  return maxTs;
}

function pickBestUserMatch(users) {
  if (!Array.isArray(users) || users.length === 0) return null;
  if (users.length === 1) return users[0];

  return [...users].sort((a, b) => {
    const aLatest = getLatestChatTimestamp(a);
    const bLatest = getLatestChatTimestamp(b);
    if (aLatest !== bLatest) return bLatest - aLatest;

    const aCount = Array.isArray(a?.chats) ? a.chats.length : 0;
    const bCount = Array.isArray(b?.chats) ? b.chats.length : 0;
    if (aCount !== bCount) return bCount - aCount;

    const aHasRealPhone = Boolean(a?.whatsapp_id && !isBSUID(a.whatsapp_id));
    const bHasRealPhone = Boolean(b?.whatsapp_id && !isBSUID(b.whatsapp_id));
    if (aHasRealPhone !== bHasRealPhone) return bHasRealPhone ? 1 : -1;

    return Number(a.id) - Number(b.id);
  })[0];
}

function isGenericName(name) {
  if (!name) return true;
  const clean = String(name).trim().toLowerCase();
  return (
    clean.length < 3 ||
    clean === 'cliente' ||
    clean === 'cliente koky' ||
    clean === 'usuario'
  );
}

async function resolveOrCreateWhatsAppUser(
  strapi,
  {
    phone = null,
    bsuid = null,
    name = null,
    orderId = null,
    preferredUserId = null,
    avatarUrl = null,
    handle = null,
    createIfMissing = true,
  } = {}
) {
  const rawPhone = phone ? String(phone).trim() : '';
  const rawBsuid = bsuid ? String(bsuid).trim() : '';

  let normalizedPhone = '';
  let normalizedBsuid = '';

  if (rawPhone) {
    if (isBSUID(rawPhone)) {
      normalizedBsuid = rawPhone;
    } else {
      normalizedPhone = normalizeWhatsAppTarget(rawPhone);
    }
  }
  if (rawBsuid) {
    if (isBSUID(rawBsuid)) {
      normalizedBsuid = rawBsuid;
    } else if (!normalizedPhone) {
      normalizedPhone = normalizeWhatsAppTarget(rawBsuid);
    }
  }

  // Nunca asociar ni crear un usuario de chat con el propio número comercial de Koky
  if (normalizedPhone && isOwnBusinessPhone(normalizedPhone)) {
    strapi.log.warn(
      `[WhatsApp Identity] Se detectó el número propio de Koky (${normalizedPhone}) como destinatario de cliente. Se ignora para evitar auto-envíos y chats fantasma.`
    );
    normalizedPhone = '';
  }

  const primaryIdentifier = normalizedPhone || normalizedBsuid;

  // 1. Verificar usuario preferido si viene explícito (ej. relación en orden o userId en payload)
  let matchedUser = null;
  if (preferredUserId) {
    try {
      const preferred = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { id: Number(preferredUserId) },
        populate: ['chats'],
      });
      if (preferred && !isOwnBusinessPhone(preferred.whatsapp_id)) {
        matchedUser = preferred;
      }
    } catch (e) {
      strapi.log.warn(`[WhatsApp Identity] Error buscando preferredUserId ${preferredUserId}: ${e.message}`);
    }
  }

  // 2. Buscar por todas las variantes de teléfono y BSUID en whatsapp_id, social_id, email y username
  if (!matchedUser) {
    const searchVariants = buildWhatsappIdVariants([rawPhone, rawBsuid, normalizedPhone, normalizedBsuid]);
    if (searchVariants.length > 0) {
      const orConditions = [];
      for (const variant of searchVariants) {
        orConditions.push(
          { whatsapp_id: variant },
          { social_id: variant },
          { email: `${variant}@koky.food` },
          { email: `${variant}@wa.koky` },
          { username: variant }
        );
      }

      const candidates = await strapi.db.query('plugin::users-permissions.user').findMany({
        where: { $or: orConditions },
        populate: ['chats'],
      });

      const validCandidates = (candidates || []).filter(
        (u) => !isOwnBusinessPhone(u.whatsapp_id)
      );
      matchedUser = pickBestUserMatch(validCandidates);
    }
  }

  // 3. Si encontramos usuario, sincronizar teléfono real / BSUID / email / avatar / nombre de forma segura
  if (matchedUser) {
    const updateData = {};

    // Si el usuario tenía BSUID (o estaba vacío) y ahora conocemos su teléfono real, promover al teléfono real
    if (normalizedPhone) {
      const currentWa = String(matchedUser.whatsapp_id || '').trim();
      if (!currentWa || isBSUID(currentWa) || currentWa !== normalizedPhone) {
        if (isBSUID(currentWa) && !matchedUser.social_id) {
          updateData.social_id = currentWa;
        }
        updateData.whatsapp_id = normalizedPhone;
      }

      // Si su email virtual seguía apuntando al BSUID (CO.xxx@koky.food / CA.xxx@koky.food), actualizarlo si está libre
      const currentEmail = String(matchedUser.email || '').trim();
      const targetVirtualEmail = `${normalizedPhone}@koky.food`;
      if (
        currentEmail &&
        (currentEmail.endsWith('@koky.food') || currentEmail.endsWith('@wa.koky')) &&
        isBSUID(currentEmail.split('@')[0]) &&
        currentEmail !== targetVirtualEmail
      ) {
        const emailOwner = await strapi.db.query('plugin::users-permissions.user').findOne({
          where: { email: targetVirtualEmail },
        });
        if (!emailOwner || Number(emailOwner.id) === Number(matchedUser.id)) {
          updateData.email = targetVirtualEmail;
        }
      }
    }

    // Guardar siempre el BSUID en social_id si lo conocemos
    if (normalizedBsuid && matchedUser.social_id !== normalizedBsuid) {
      updateData.social_id = normalizedBsuid;
    }

    if (avatarUrl && matchedUser.avatar_url !== avatarUrl) {
      updateData.avatar_url = avatarUrl;
    }

    if (handle && matchedUser.social_handle !== handle) {
      updateData.social_handle = handle;
    }

    const cleanName = name ? String(name).trim() : '';
    if (cleanName && !isGenericName(cleanName) && matchedUser.username !== cleanName) {
      const nameOwner = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { username: cleanName },
      });
      if (!nameOwner || Number(nameOwner.id) === Number(matchedUser.id)) {
        updateData.username = cleanName;
      }
    }

    if (Object.keys(updateData).length > 0) {
      try {
        matchedUser = await strapi.entityService.update(
          'plugin::users-permissions.user',
          matchedUser.id,
          { data: updateData }
        );
      } catch (updateErr) {
        strapi.log.warn(`[WhatsApp Identity] Error actualizando usuario ${matchedUser.id}: ${updateErr.message}`);
      }
    }

    return matchedUser;
  }

  if (!createIfMissing || !primaryIdentifier) {
    return null;
  }

  // 4. Resolver nombre amigable del cliente (desde la orden si aplica, o parámetro name)
  let resolvedName = name ? String(name).trim() : '';
  if (isGenericName(resolvedName) && orderId) {
    try {
      const orderDoc = /^\d+$/.test(String(orderId))
        ? await strapi.entityService.findOne('api::order.order', Number(orderId))
        : await strapi.db.query('api::order.order').findOne({ where: { documentId: String(orderId) } });
      if (orderDoc?.customer_name) {
        resolvedName = String(orderDoc.customer_name).trim();
      }
    } catch (orderErr) {
      strapi.log.warn(`[WhatsApp Identity] Error consultando orden ${orderId}: ${orderErr.message}`);
    }
  }
  if (!resolvedName || resolvedName.length < 3) {
    resolvedName = 'Cliente Koky';
  }

  // 5. Crear usuario con respaldos de username y email únicos (nunca fallar silenciosamente por colisión)
  const baseEmail = `${primaryIdentifier}@koky.food`;
  const candidateUsernames = Array.from(
    new Set([
      resolvedName,
      `${resolvedName} (${primaryIdentifier})`,
      `Cliente_${primaryIdentifier}`,
      `Cliente_${primaryIdentifier}_${Date.now().toString().slice(-4)}`,
    ])
  );

  for (const candidateUsername of candidateUsernames) {
    try {
      const created = await strapi.plugins['users-permissions'].services.user.add({
        username: candidateUsername,
        email: baseEmail,
        password: 'Password123!',
        confirmed: true,
        is_founder: false,
        whatsapp_id: primaryIdentifier,
        social_id: normalizedBsuid || primaryIdentifier,
        avatar_url: avatarUrl || null,
        social_handle: handle || null,
        kira_active: true,
        unread: false,
      });
      if (created?.id) {
        strapi.log.info(
          `[WhatsApp Identity] Usuario Omnicanal creado: ${created.username} (${primaryIdentifier})`
        );
        return created;
      }
    } catch (createErr) {
      strapi.log.warn(
        `[WhatsApp Identity] Intento creando usuario "${candidateUsername}" (${baseEmail}) falló: ${createErr.message}`
      );
      // Si falló por email duplicado, recuperar el usuario existente con ese email
      const existingByEmail = await strapi.db.query('plugin::users-permissions.user').findOne({
        where: { email: baseEmail },
      });
      if (existingByEmail) {
        return existingByEmail;
      }
    }
  }

  return null;
}

module.exports = {
  BSUID_REGEX,
  isBSUID,
  normalizeWhatsAppTarget,
  isOwnBusinessPhone,
  buildWhatsappIdVariants,
  sanitizeTemplateText,
  pickBestUserMatch,
  resolveOrCreateWhatsAppUser,
};
