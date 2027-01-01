'use strict';

const { runDailyAutoPublish } = require('../src/api/instagram-post/utils/reel-publisher');

module.exports = {
  /**
   * Publica automáticamente 1 Reel de receta al día a las 8:00 PM hora Colombia (America/Bogota).
   * - Nunca repite una receta ya publicada.
   * - Nunca publica dos recetas seguidas de la misma área (ej. dos postres seguidos).
   * - Nunca publica seguido el mismo producto (ej. varios días corridos de Tofú Hoja).
   * - Ignora publicaciones manuales del día para el bloqueo diario (sí publica hoy a las 8 PM
   *   aunque el admin haya publicado manualmente en la mañana), pero sí las toma en cuenta
   *   para no repetir receta, área ni producto.
   * - Controlable en Railway con:
   *     AUTO_PUBLISH_REEL_ENABLED=true|false (default: true)
   *     AUTO_PUBLISH_VIDEO_MODE=original|outro (default: original)
   *     AUTO_PUBLISH_UNTIL=YYYY-MM-DD (opcional)
   */
  dailyInstagramRecipeReel: {
    task: async ({ strapi }) => {
      try {
        strapi.log.info('[Cron 8PM Colombia] Iniciando tarea diaria de publicación de Reel en Instagram...');
        const result = await runDailyAutoPublish(strapi, { dryRun: false });
        strapi.log.info('[Cron 8PM Colombia] Resultado:', JSON.stringify({
          skipped: result.skipped,
          reason: result.reason || null,
          recipeId: result.selection?.id || null,
          title: result.selection?.title || null,
          area: result.selection?.areaLabel || null,
          products: result.selection?.products || null,
          igMediaId: result.publishResult?.igMediaId || null,
        }));
      } catch (err) {
        const metaError = err.response?.data?.error;
        strapi.log.error('[Cron 8PM Colombia] ❌ Error en publicación automática diaria:', metaError || err.message);
      }
    },
    options: {
      rule: '0 20 * * *',
      tz: 'America/Bogota',
    },
  },
};
