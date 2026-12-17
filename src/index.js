'use strict';

module.exports = {
  register(/*{ strapi }*/) {},

  bootstrap({ strapi }) {
    // 1. MANTENEMOS TUS CONFIGURACIONES ACTUALES (No tocar)
    strapi.contentType('plugin::users-permissions.user').attributes.whatsapp_id.configurable = true;
    strapi.contentType('plugin::users-permissions.user').attributes.is_founder.configurable = true;

    // 2. AGREGAMOS EL MOTOR DE SOCKETS PARA EL OMNICHANNEL
    const { Server } = require('socket.io');

    // Usamos process.nextTick para asegurar que el servidor HTTP ya inició
    process.nextTick(() => {
      const io = new Server(strapi.server.httpServer, {
        cors: {
          origin: "*",
          methods: ["GET", "POST"],
          credentials: true
        }
      });

      strapi.io = io;

      io.on('connection', (socket) => {
        console.log('✅ Dashboard Koky conectado (Socket ID):', socket.id);
        socket.on('disconnect', () => {
          console.log('❌ Dashboard Koky desconectado');
        });
      });
    });

    // 3. SEED INITIAL GOOGLE REVIEWS IF EMPTY
    process.nextTick(async () => {
      try {
        const count = await strapi.documents('api::google-review.google-review').count({
          status: 'published'
        });
        
        if (count === 0) {
          strapi.log.info('🌱 No google reviews found. Seeding initial 4 reviews...');
          const initialReviews = [
            {
              author: 'Sara Arias',
              comment: 'Brutal el tofu ahumado de Kökÿ! Textura firme, sabor increíble y la proteína limpia perfecta para recuperarme después de entrenar.',
              rating: 5,
              relative_time: 'Hace unos días',
              avatar_color: '#EA4335',
              avatar_initials: 'SA',
              featured: true,
              publishedAt: new Date()
            },
            {
              author: 'Camila Isabel Abonce Giraldo',
              comment: 'Siempre le había tenido pereza al tofu artesanal porque los que probaba antes me quedaban simples o con una textura extraña. Pero el de Koky Food es otra cosa. Súper fresco, con la consistencia perfecta y delicioso. ¡Se nota la diferencia desde el primer bocado!',
              rating: 5,
              relative_time: 'Hace unos días',
              avatar_color: '#FBBC05',
              avatar_initials: 'CA',
              featured: true,
              publishedAt: new Date()
            },
            {
              author: 'Carlos Caripe',
              comment: 'El tofu es muy fresco y fácil de preparar.',
              rating: 5,
              relative_time: 'Hace unos días',
              avatar_color: '#34A853',
              avatar_initials: 'CC',
              featured: true,
              publishedAt: new Date()
            },
            {
              author: 'Asoonaz Etransfer',
              comment: 'Buen tofu. El servicio de entrega en Bogotá fue de diez.',
              rating: 5,
              relative_time: 'Hace unos días',
              avatar_color: '#4285F4',
              avatar_initials: 'AE',
              featured: true,
              publishedAt: new Date()
            }
          ];

          for (const review of initialReviews) {
            await strapi.documents('api::google-review.google-review').create({
              data: review,
              status: 'published'
            });
          }
          strapi.log.info('🌱 Successfully seeded 4 google reviews.');
        }
      } catch (err) {
        strapi.log.error('❌ Error seeding google reviews:', err.message);
      }
    });

    // 4. SEED INITIAL FAQS IF EMPTY
    process.nextTick(async () => {
      try {
        const existingFaq = await strapi.documents('api::faq.faq').findFirst({
          filters: { topic: 'Contenido de proteína de los tofus y leche de soya' },
          status: 'published'
        });
        
        if (!existingFaq) {
          strapi.log.info('🌱 Protein FAQ missing. Seeding it...');
          await strapi.documents('api::faq.faq').create({
            data: {
              topic: 'Contenido de proteína de los tofus y leche de soya',
              information: 'Aquí tienes el contenido de proteína de nuestros productos artesanales por cada 100g:\n- Tofu Firme: 15g de proteína por cada 100g.\n- Tofu Semiduro: 12g de proteína por cada 100g.\n- Tofú Seco Ahumado: 16g de proteína por cada 100g.\n- Tofú Hoja: 18g de proteína por cada 100g.\n- Nata de Soya (Yuba): 22g de proteína por cada 100g.\n- Leche de Soya: 4g de proteína por cada 100ml.\nTodos nuestros productos son 100% de origen vegetal, libres de gluten, lactosa y conservantes.',
              active: true,
              publishedAt: new Date()
            },
            status: 'published'
          });
          strapi.log.info('🌱 Successfully seeded Protein FAQ.');
        }
      } catch (err) {
        strapi.log.error('❌ Error seeding FAQs:', err.message);
      }
    });

    // 5. UNIFICAR USUARIOS DUPLICADOS DE WHATSAPP (BSUID + TELÉFONO REAL)
    process.nextTick(async () => {
      try {
        const { isBSUID, isOwnBusinessPhone } = require('./utils/whatsapp-identity');
        const allWaUsers = await strapi.db.query("plugin::users-permissions.user").findMany({
          where: {
            whatsapp_id: { $notNull: true }
          }
        });
        const bsuidUsers = (allWaUsers || []).filter((u) => isBSUID(u.whatsapp_id));

        if (bsuidUsers.length > 0) {
          for (const bsuidU of bsuidUsers) {
            if (!bsuidU.username) continue;
            const candidates = await strapi.db.query("plugin::users-permissions.user").findMany({
              where: {
                id: { $ne: bsuidU.id },
                username: bsuidU.username
              }
            });
            const realPhoneUser = (candidates || []).find(
              (c) => c.whatsapp_id && !isBSUID(c.whatsapp_id) && !isOwnBusinessPhone(c.whatsapp_id)
            );

            if (realPhoneUser) {
              strapi.log.info(`[Bootstrap Migration] Unificando BSUID ${bsuidU.id} (${bsuidU.username}) con usuario real ${realPhoneUser.id} (${realPhoneUser.whatsapp_id})...`);
              
              const oldChats = await strapi.db.query("api::chat.chat").findMany({
                where: { users_permissions_user: bsuidU.id }
              });
              for (const chat of oldChats) {
                await strapi.db.query("api::chat.chat").update({
                  where: { id: chat.id },
                  data: { users_permissions_user: realPhoneUser.id }
                });
              }

              await strapi.entityService.update("plugin::users-permissions.user", realPhoneUser.id, {
                data: { social_id: bsuidU.whatsapp_id }
              });

              await strapi.entityService.delete("plugin::users-permissions.user", bsuidU.id);
              strapi.log.info(`[Bootstrap Migration] Unificación completada exitosamente para ${bsuidU.username}.`);
            }
          }
        }
      } catch (unifyErr) {
        strapi.log.error('❌ Error unificando usuarios BSUID duplicados:', unifyErr.message);
      }
    });

    // 6. SINCRONIZAR FAQ DE CONSERVACIÓN Y REGLA #27 DE KIRA (SOLO TOFU SEMIDURO EN AGUA)
    process.nextTick(async () => {
      try {
        const updatedConservationFaq = [
          'Nuestro tofu es 100% artesanal, fresco y libre de conservantes artificiales. La forma de conservarlo en nevera depende de la variedad (el ÚNICO que se guarda sumergido en agua es el Tofu Semiduro):',
          '- Tofu Semiduro: Mantenlo siempre refrigerado en un recipiente cerrado (tupper) sumergido en agua limpia, cambiando el agua cada 1 o 2 días. Dura hasta 6 días fresco. También se puede congelar hasta por 2 a 3 meses para obtener una textura más firme y esponjosa, ideal para absorber marinados y salsas.',
          '- Tofu Firme, Tofú Firme Ahumado y Tofú Rollo Ahumado: Guárdalos refrigerados en un recipiente hermético o bolsa sellada, TOTALMENTE SECOS (nunca los sumerjas en agua para no alterar su sabor ni firmeza). Duran de 5 a 6 días en nevera y también se pueden congelar en porciones.',
          '- Tofú Frito: Guárdalo refrigerado en un recipiente hermético seco (sin agua). Dura de 4 a 5 días en nevera y no se recomienda congelar; puedes calentarlo en airfryer o sartén para recuperar su textura crocante.',
          '- Tofú Hoja: Guárdalo refrigerado en un recipiente hermético o bolsa sellada, en seco (sin agua). Dura de 5 a 6 días en nevera y sí se puede congelar.',
          '- Nata de Soya (Yuba): Por ser deshidratada se conserva fuera de la nevera, a temperatura ambiente en un lugar fresco y seco (alacena o despensa), bien cerrada y protegida de la humedad (no refrigerar). Dura varios meses.'
        ].join('\n');

        const conservationFaq = await strapi.documents('api::faq.faq').findFirst({
          filters: { topic: 'Conservación y duración del tofu' },
          status: 'published'
        });

        if (
          conservationFaq &&
          conservationFaq.information &&
          (!conservationFaq.information.includes('TOTALMENTE SECO') ||
            /nata de soya.*en nevera/i.test(conservationFaq.information))
        ) {
          await strapi.documents('api::faq.faq').update({
            documentId: conservationFaq.documentId,
            data: { information: updatedConservationFaq }
          });
          await strapi.documents('api::faq.faq').publish({
            documentId: conservationFaq.documentId
          });
          strapi.log.info('🌱 FAQ "Conservación y duración del tofu" actualizada con reglas exactas por producto.');
        }

        const updatedConservationRule = [
          'Cuando un cliente pregunte cómo conservar el tofu, cuánto dura o si se puede congelar, explícale según el producto (el ÚNICO que se conserva sumergido en agua es el Tofu Semiduro):',
          '1. TOFU SEMIDURO / BLANDO (Tofus blancos frescos):',
          '- Conservación en nevera: En recipiente cerrado (tupper) SUMERGIDO EN AGUA LIMPIA, cambiando el agua cada 1 o 2 días. Dura hasta 6 días fresco.',
          '- TIP DE CONGELACIÓN (¡Súper recomendado!):',
          '  * Sí se puede congelar y dura hasta 2-3 meses.',
          '  * ¡El cambio de textura es genial! Al congelarse y descongelarse, el agua crea microcavidades y el tofu adquiere una textura más firme, carnosa y esponjosa (tipo "pechuga/carne vegetal").',
          '  * Gran ventaja: En esta textura absorbe marinados, salsas y especias como una esponja, haciéndolo ultra jugoso al dorarlo en sartén o airfryer.',
          '2. TOFÚ FIRME, TOFÚ FIRME AHUMADO Y TOFÚ ROLLO AHUMADO:',
          '- Conservación: Refrigerado en recipiente hermético o bolsa sellada, TOTALMENTE SECO (NUNCA sumergir en agua para no alterar el sabor ni la firmeza).',
          '- Duración: 5 a 6 días en nevera. También se puede congelar en porciones.',
          '3. TOFÚ FRITO:',
          '- Conservación: Refrigerado en recipiente hermético SECO (sin agua). No se recomienda congelar.',
          '- Tip: Calentar en airfryer o sartén para recuperar su textura crocante.',
          '- Duración: 4 a 5 días en nevera.',
          '4. TOFÚ HOJA:',
          '- Conservación: Refrigerado en recipiente hermético o bolsa sellada, en SECO (sin agua).',
          '- Duración: 5 a 6 días en nevera. Sí se puede congelar.',
          '5. NATA DE SOYA (YUBA):',
          '- Conservación: Por ser deshidratada se conserva FUERA de la nevera, a temperatura ambiente en un lugar fresco y seco (alacena o despensa), bien cerrada y protegida de la humedad (NO guardar en nevera, porque la nevera genera humedad). Dura varios meses.',
          '6. LECHE DE SOYA:',
          '- Entrega recién hecha (sin ruptura de cadena de frío): Sale directo de nuestra cocina a tu mesa sin pre-refrigerar, por eso puede llegar a temperatura ambiente o ligeramente tibia (nunca se rompió ninguna cadena de frío; solo refrigérala al recibirla).',
          '- Conservación: Una vez refrigerada, dura 4 a 5 días en nevera.',
          '- Tip para alargar su vida útil: Hervirla y mezclarla en proporción 3 a 1 con agua, así se alarga de 4 a 5 días más refrigerada.'
        ].join('\n');

        const conservationRule = await strapi.documents('api::kira-rule.kira-rule').findFirst({
          filters: { description: { $containsi: 'Instrucciones de conservación' } },
          status: 'published'
        });

        if (
          conservationRule &&
          conservationRule.instruction &&
          (/TOF[UÚ]\s+SECO/i.test(conservationRule.instruction) ||
            /nata de soya[\s\S]{0,140}en nevera/i.test(conservationRule.instruction) ||
            !/cadena de fr[ií]o/i.test(conservationRule.instruction))
        ) {
          await strapi.documents('api::kira-rule.kira-rule').update({
            documentId: conservationRule.documentId,
            data: { instruction: updatedConservationRule }
          });
          await strapi.documents('api::kira-rule.kira-rule').publish({
            documentId: conservationRule.documentId
          });
          strapi.log.info('🌱 Regla de Kira de conservación actualizada (5 a 6 días, en seco).');
        }
      } catch (consErr) {
        strapi.log.error('❌ Error sincronizando FAQ/Regla de conservación:', consErr.message);
      }
    });

    // 7. POBLAR CAMPOS shelfLife Y conservation EN PRODUCTOS SI ESTÁN VACÍOS
    process.nextTick(async () => {
      try {
        const productConservationDefaults = {
          'tofu-semiduro-bogota': {
            shelfLife: 'Hasta 6 días en nevera (en agua limpia) · Congelable (2 a 3 meses)',
            conservation: 'Conservación en nevera (hasta 6 días): Guárdalo siempre refrigerado dentro de un recipiente cerrado (tupper) completamente sumergido en agua limpia, cambiando el agua cada 1 o 2 días. Es el único de nuestros tofus que se conserva sumergido en agua.\n\nTip de congelación: Puedes congelarlo hasta por 2 a 3 meses. Al descongelarse adquiere una textura más firme, carnosa y esponjosa, ideal para absorber marinados y salsas antes de dorarlo en sartén o airfryer.'
          },
          'tofu-firme-bogota': {
            shelfLife: '5 a 6 días en nevera (en seco, sin agua) · Congelable en porciones',
            conservation: 'Conservación en nevera (5 a 6 días): Guárdalo refrigerado en un recipiente hermético o bolsa bien sellada, totalmente seco. Nunca lo sumerjas en agua, ya que alteraría su textura prensada y su firmeza.\n\nCongelación: También puedes congelarlo en porciones bien selladas para extender su duración.'
          },
          'tofu-firme-ahumado-bogota': {
            shelfLife: '5 a 6 días en nevera (en seco, sin agua) · Congelable en porciones',
            conservation: 'Conservación en nevera (5 a 6 días): Guárdalo refrigerado en un recipiente hermético o bolsa sellada, totalmente seco. Nunca lo sumerjas en agua para no perder su sabor ahumado artesanal ni alterar su firmeza.\n\nCongelación: También se puede congelar en porciones bien selladas.'
          },
          'tofu-rollo-ahumado-bogota': {
            shelfLife: '5 a 6 días en nevera (en seco, sin agua) · Congelable en porciones',
            conservation: 'Conservación en nevera (5 a 6 días): Consérvalo refrigerado en un recipiente hermético o bolsa bien sellada, totalmente seco. Nunca lo sumerjas en agua para proteger su marinado de especias, su aroma ahumado y su textura firme.\n\nCongelación: Puedes cortarlo y congelarlo en porciones bien selladas.'
          },
          'tofu-frito-bogota': {
            shelfLife: '4 a 5 días en nevera (en seco, sin agua) · No se recomienda congelar',
            conservation: 'Conservación en nevera (4 a 5 días): Mantenlo refrigerado en un recipiente hermético seco (sin agua). No se recomienda congelar para preservar su textura original.\n\nTip de preparación: Antes de servir, caliéntalo unos minutos en la airfryer o en un sartén caliente para recuperar su textura dorada y crocante.'
          },
          'tofu-hoja-bogota': {
            shelfLife: '5 a 6 días en nevera (en seco, sin agua) · Sí se puede congelar',
            conservation: 'Conservación en nevera (5 a 6 días): Guárdalo refrigerado en un recipiente hermético o bolsa bien sellada, en seco (sin agua).\n\nCongelación: Sí se puede congelar bien sellado si deseas conservarlo por más tiempo.'
          },
          'nata-de-soya-yuba-bogota': {
            shelfLife: 'Varios meses en lugar fresco y seco (producto deshidratado · No refrigerar)',
            conservation: 'Conservación en lugar fresco y seco (varios meses): Al ser un producto deshidratado, nuestra Nata de Soya (Yuba) debe guardarse fuera de la nevera, a temperatura ambiente en un lugar fresco y seco (alacena o despensa), dentro de su empaque o en un recipiente hermético bien cerrado.\n\nImportante: No guardes la yuba en la nevera, ya que la humedad propia de la refrigeración puede humedecerla y afectar su conservación.'
          },
          'leche-de-soya-bogota': {
            shelfLife: '4 a 5 días en nevera · Directo de cocina (sin pre-refrigerar) · Refrigerar al recibir',
            conservation: 'Entrega recién hecha (sin ruptura de cadena de frío): Nuestra Leche de Soya no se almacena ni se pre-refrigera: sale recién elaborada directo de nuestra cocina a tu mesa. Por eso puede llegar a temperatura ambiente o ligeramente tibia; nunca se rompió la cadena de frío, es señal de que está recién salida del taller. Solo refrigérala apenas la recibas.\n\nConservación en nevera (4 a 5 días): Una vez refrigerada en su envase bien cerrado, consúmela en un plazo de 4 a 5 días. Agítala suavemente antes de servir.\n\nTip para alargar su vida útil (+4 a 5 días adicionales): Si deseas extender su duración, puedes hervirla y mezclarla en proporción 3 a 1 con agua (3 partes de leche de soya por 1 parte de agua). Una vez fría, refrigérala nuevamente bien tapada y te durará de 4 a 5 días más.'
          }
        };

        for (const [slug, defaults] of Object.entries(productConservationDefaults)) {
          try {
            const product = await strapi.documents('api::product.product').findFirst({
              filters: { slug },
              status: 'published'
            });

            const needsYubaDryFix =
              slug === 'nata-de-soya-yuba-bogota' &&
              product &&
              /en nevera/i.test(`${product.shelfLife || ''} ${product.conservation || ''}`);

            const needsSoyMilkFreshFix =
              slug === 'leche-de-soya-bogota' &&
              product &&
              !/cadena de fr[ií]o/i.test(`${product.shelfLife || ''} ${product.conservation || ''}`);

            if (product && ((!product.shelfLife && !product.conservation) || needsYubaDryFix || needsSoyMilkFreshFix)) {
              await strapi.documents('api::product.product').update({
                documentId: product.documentId,
                data: {
                  shelfLife: defaults.shelfLife,
                  conservation: defaults.conservation
                }
              });
              await strapi.documents('api::product.product').publish({
                documentId: product.documentId
              });
              strapi.log.info(`🌱 Campos de conservación inicializados para producto: ${product.name} (${slug})`);
            }
          } catch (prodErr) {
            strapi.log.error(`❌ Error inicializando conservación de ${slug}:`, prodErr.message);
          }
        }
      } catch (seedProdErr) {
        strapi.log.error('❌ Error en inicialización de conservación de productos:', seedProdErr.message);
      }
    });

    // 8. CORREGIR SILENCIOSAMENTE ORDEN DE JOSE ANTONIO (573019447660 -> CA.1835747517350727) Y LIMPIAR USUARIO FANTASMA (SIN ENVIAR MENSAJES)
    process.nextTick(async () => {
      try {
        const { isOwnBusinessPhone } = require('./utils/whatsapp-identity');

        // 8a. Actualizar solo whatsapp_id en órdenes de Jose Antonio que tengan guardado el número propio de Koky
        const joseOrders = await strapi.db.query('api::order.order').findMany({
          where: {
            customer_name: { $containsi: 'Jose Antonio' }
          }
        });

        for (const ord of (joseOrders || [])) {
          if (ord.whatsapp_id && isOwnBusinessPhone(ord.whatsapp_id)) {
            await strapi.db.query('api::order.order').update({
              where: { id: ord.id },
              data: { whatsapp_id: 'CA.1835747517350727' }
            });
            strapi.log.info(
              `[Bootstrap Fix] Orden #${ord.id} (${ord.customer_name}) actualizada silenciosamente: whatsapp_id ${ord.whatsapp_id} -> CA.1835747517350727 (sin envío de mensajes).`
            );
          }
        }

        // 8b. Eliminar usuario fantasma creado con el número propio de Koky (573019447660)
        const allUsers = await strapi.db.query('plugin::users-permissions.user').findMany({
          where: {
            $or: [
              { whatsapp_id: { $containsi: '3019447660' } },
              { email: '573019447660@koky.food' },
              { email: '3019447660@koky.food' }
            ]
          }
        });

        for (const ghost of (allUsers || [])) {
          if (ghost.email === 'admin@koky.food') continue;
          if (isOwnBusinessPhone(ghost.whatsapp_id) || ghost.email === '573019447660@koky.food' || ghost.email === '3019447660@koky.food') {
            await strapi.db.query('api::chat.chat').deleteMany({
              where: { users_permissions_user: ghost.id }
            });
            await strapi.db.query('plugin::users-permissions.user').delete({
              where: { id: ghost.id }
            });
            strapi.log.info(
              `[Bootstrap Fix] Eliminado usuario fantasma #${ghost.id} (${ghost.username} / ${ghost.whatsapp_id}) creado con el número propio de Koky.`
            );
          }
        }
      } catch (fixJoseErr) {
        strapi.log.error('❌ Error en corrección silenciosa de orden Jose Antonio:', fixJoseErr.message);
      }
    });

    // 9. ASEGURAR ÍNDICES DE BÚSQUEDA EN LA TABLA ORDERS (MYSQL)
    process.nextTick(async () => {
      try {
        const knex = strapi.db?.connection;
        const clientName = String(knex?.client?.config?.client || '').toLowerCase();
        if (!knex || !clientName.includes('mysql')) return;

        const targetIndexes = [
          { name: 'idx_orders_created_at', column: 'created_at' },
          { name: 'idx_orders_delivery_date', column: 'delivery_date' },
          { name: 'idx_orders_whatsapp_id', column: 'whatsapp_id' },
          { name: 'idx_orders_wompi_reference', column: 'wompi_reference' },
          { name: 'idx_orders_payment_status', column: 'payment_status' },
          { name: 'idx_orders_order_status', column: 'order_status' },
        ];

        const [existingRows] = await knex.raw(
          `SELECT DISTINCT INDEX_NAME AS indexName
           FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`
        );
        const existingNames = new Set((existingRows || []).map((r) => r.indexName || r.INDEX_NAME));

        for (const idx of targetIndexes) {
          if (existingNames.has(idx.name)) continue;
          const colExists = await knex.schema.hasColumn('orders', idx.column);
          if (!colExists) continue;
          await knex.raw(`CREATE INDEX \`${idx.name}\` ON \`orders\` (\`${idx.column}\`)`);
          strapi.log.info(`[Bootstrap Orders] Índice creado: ${idx.name} (${idx.column})`);
        }
      } catch (idxErr) {
        strapi.log.warn(`[Bootstrap Orders] No se pudieron verificar/crear índices: ${idxErr.message}`);
      }
    });
  },
};
