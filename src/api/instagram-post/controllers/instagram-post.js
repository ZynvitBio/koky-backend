'use strict';

/**
 * instagram-post controller
 */

const { createCoreController } = require('@strapi/strapi').factories;
const {
  runReelRenderer,
  syncInstagramPostsFromMeta,
  fetchPublishedPostsDesc,
  publishReelCore,
  runDailyAutoPublish,
} = require('../utils/reel-publisher');

module.exports = createCoreController('api::instagram-post.instagram-post', ({ strapi }) => ({
  async renderReel(ctx) {
    try {
      const { recipeId, videoFileName, videoUrl } = ctx.request.body || {};

      if (!recipeId && !videoFileName) {
        return ctx.badRequest('Se requiere recipeId o videoFileName');
      }

      const result = await runReelRenderer({ recipeId, videoFileName, videoUrl });

      const host = ctx.request.header.host || 'localhost:1337';
      const protocol = ctx.request.header['x-forwarded-proto'] || (ctx.request.secure ? 'https' : 'http');
      const serverUrl = process.env.PUBLIC_URL || `${protocol}://${host}`;
      const reelRelativePath = `/uploads/reels/${result.fileName}`;
      const reelUrl = `${serverUrl}${reelRelativePath}`;

      return ctx.send({
        success: true,
        fileName: result.fileName,
        reelUrl,
        duration: result.duration || 18.75,
        sizeMb: result.sizeMb,
        message: 'Reel 9:16 generado con éxito con cierre y audio continuo.',
      });
    } catch (err) {
      strapi.log.error('renderReel Error:', err);
      return ctx.internalServerError(err.message || 'Error procesando el video del Reel.');
    }
  },

  async publishToInstagram(ctx) {
    try {
      const { caption, hashtags, videoUrl, recipeId, videoMode } = ctx.request.body || {};

      if (!videoUrl && !recipeId) {
        return ctx.badRequest('Se requiere la URL del video (videoUrl) o recipeId para publicar el Reel.');
      }

      const result = await publishReelCore(strapi, {
        caption,
        hashtags,
        videoUrl,
        recipeId,
        videoMode,
        autoPublished: false,
      });

      return ctx.send(result);
    } catch (err) {
      const metaError = err.response?.data?.error;
      strapi.log.error('[Instagram Publisher Error]:', metaError || err.message);
      return ctx.badRequest(
        metaError?.message || err.message || 'Error al conectar y publicar en Instagram.'
      );
    }
  },

  async getPublishedRecipes(ctx) {
    try {
      await syncInstagramPostsFromMeta(strapi);
      const posts = await fetchPublishedPostsDesc(strapi);
      return ctx.send({
        success: true,
        data: posts || [],
      });
    } catch (err) {
      strapi.log.error('getPublishedRecipes Error:', err);
      return ctx.send({
        success: true,
        data: [],
      });
    }
  },

  async syncInstagram(ctx) {
    try {
      await syncInstagramPostsFromMeta(strapi, true);
      const posts = await fetchPublishedPostsDesc(strapi);
      return ctx.send({
        success: true,
        message: 'Sincronización con Instagram completada exitosamente.',
        data: posts || [],
      });
    } catch (err) {
      strapi.log.error('syncInstagram Error:', err);
      return ctx.internalServerError(err.message || 'Error sincronizando con Instagram.');
    }
  },

  async autoPublishPreview(ctx) {
    try {
      const preview = await runDailyAutoPublish(strapi, { dryRun: true });
      return ctx.send({
        success: true,
        schedule: 'Todos los días a las 8:00 PM (America/Bogota)',
        ...preview,
      });
    } catch (err) {
      strapi.log.error('autoPublishPreview Error:', err);
      return ctx.internalServerError(err.message || 'Error generando vista previa del auto-publicador.');
    }
  },
}));
