'use strict';

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const axios = require('axios');

const CATALOG_PATH = path.join(__dirname, '../../../data/recipes_catalog.json');
const DEFAULT_IG_BUSINESS_ID = '17841476077618408';

const AREA_LABELS = {
  tomo1: 'Salsas & Ensaladas',
  tomo2: 'Sopas & Caldos',
  tomo3: 'Platos Principales',
  tomo4: 'Desayunos & Rápidos',
  tomo5: 'Postres & Dulces Fit',
};

const PRODUCT_LABELS = {
  tofu_hoja: 'Tofú Hoja',
  nata_soya: 'Nata de Soya (Yuba)',
  rollo_ahumado: 'Tofú Rollo Ahumado',
  tofu_ahumado: 'Tofú Seco / Firme Ahumado',
  tofu_frito: 'Tofú Frito',
  tofu_semiduro: 'Tofú Semi Duro',
  tofu_firme: 'Tofú Firme',
};

let lastSyncTime = 0;
const SYNC_CACHE_MS = 2 * 60 * 1000; // 2 minutos de caché
let isAutoPublishRunning = false;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeText(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

function normalizeLoose(str) {
  return (str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function getBogotaDateString(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function normalizeAreaKey(recipe) {
  return String(recipe?.category || 'sin_area').trim().toLowerCase();
}

function extractProductKeys(productStr) {
  const raw = String(productStr || '').trim();
  if (!raw) return ['otro'];

  // Separar combinaciones como "Tofú Firme Koky & Tofú Semi Duro Koky"
  const parts = raw.split(/\s*(?:&|\+|\/|\by\b)\s*/i).filter(Boolean);
  const keys = new Set();

  for (const part of parts) {
    const clean = normalizeLoose(part);
    if (!clean) continue;

    if (clean.includes('hoja')) {
      keys.add('tofu_hoja');
    } else if (clean.includes('nata') || clean.includes('yuba')) {
      keys.add('nata_soya');
    } else if (clean.includes('rollo')) {
      keys.add('rollo_ahumado');
    } else if (clean.includes('ahumado')) {
      keys.add('tofu_ahumado');
    } else if (clean.includes('frito')) {
      keys.add('tofu_frito');
    } else if (clean.includes('semi duro') || clean.includes('semiduro') || clean.includes('blando')) {
      keys.add('tofu_semiduro');
    } else if (clean.includes('firme')) {
      keys.add('tofu_firme');
    } else {
      keys.add(normalizeText(clean.split('(')[0]) || 'otro');
    }
  }

  return keys.size > 0 ? Array.from(keys) : ['otro'];
}

function loadRecipesCatalog() {
  if (!fs.existsSync(CATALOG_PATH)) {
    throw new Error(`No se encontró recipes_catalog.json en: ${CATALOG_PATH}`);
  }
  return JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
}

function generateRecipeInstagramCaption(recipe) {
  const cleanProduct = recipe.product ? recipe.product.split('(')[0].trim() : 'Tofu Artesanal Koky';
  const ingredientsList = (recipe.ingredients || []).map(ing => '• ' + ing).join('\n');
  const instructionsList = (recipe.instructions || []).map(step => step).join('\n');

  let caption = `${String(recipe.title || '').toUpperCase()}\n\n`;

  if (recipe.description) {
    caption += `${recipe.description}\n\n`;
  }

  if (ingredientsList) {
    caption += `INGREDIENTES:\n${ingredientsList}\n\n`;
  }

  if (instructionsList) {
    caption += `PREPARACION:\n${instructionsList}\n\n`;
  }

  const timeText = recipe.time ? `Tiempo: ${recipe.time} | ` : '';
  caption += `${timeText}Producto: ${cleanProduct}\n\n`;

  if (recipe.isNew) {
    caption += `De nuestra colección de 500 recetas con tofu, acabamos de liberar las terceras 100 (ya son 300 recetas en video) con buscador interactivo paso a paso.\n\n`;
  } else {
    caption += `De nuestra colección de 500 recetas con tofu, ya tienes disponibles 300 recetas con video y buscador interactivo paso a paso.\n\n`;
  }

  caption += `Comenta la palabra RECETA y te enviamos el enlace directo por DM.`;

  const hashtags = '#TofuKoky #RecetasConTofu #TofuColombia #ComidaSaludable #KokyFood #RecetasFaciles #ProteinaVegetal #VeganBogota';

  // Garantizar límite de Instagram (2200 caracteres incluyendo hashtags)
  const maxBodyLen = 2200 - hashtags.length - 4;
  if (caption.length > maxBodyLen) {
    caption = caption.slice(0, maxBodyLen - 3).trimEnd() + '...';
  }

  return { caption, hashtags };
}

function hasOverlap(keys, forbiddenSet) {
  return keys.some(k => forbiddenSet.has(k));
}

/**
 * Selecciona la siguiente receta pendiente garantizando:
 * 1) Nunca repetir una receta ya publicada (manual o automática).
 * 2) Nunca publicar dos recetas seguidas de la misma área (ej. dos postres seguidos).
 * 3) Nunca publicar seguido el mismo producto (ej. varios días corridos de Tofú Hoja).
 * 4) Rotación balanceada dando prioridad a las áreas y productos menos publicados recientemente.
 */
function pickNextRecipeToPublish(catalog, publishedPostsDesc, publishedRecipeIds) {
  const catalogById = new Map(catalog.map(r => [Number(r.id), r]));

  // Construir historial reciente (más reciente primero) incluyendo manuales y automáticos
  const recentHistory = [];
  for (const p of (publishedPostsDesc || [])) {
    const recId = Number(p.recipe_id);
    if (!recId) continue;
    const entry = catalogById.get(recId);
    if (!entry) continue;
    recentHistory.push({
      id: recId,
      title: entry.title,
      area: normalizeAreaKey(entry),
      products: extractProductKeys(entry.product),
      publishedDate: p.published_date || p.createdAt || null,
      autoPublished: Boolean(p.auto_published),
    });
  }

  const last1 = recentHistory[0] || null;
  const last2 = recentHistory.slice(0, 2);

  const last1Area = last1 ? last1.area : null;
  const last2Areas = new Set(last2.map(h => h.area));

  const last1Products = new Set(last1 ? last1.products : []);
  const last2Products = new Set(last2.flatMap(h => h.products));

  // Índice de recencia (más alto = hace más tiempo que no se publica)
  const areaLastSeen = new Map();
  const productLastSeen = new Map();

  recentHistory.forEach((item, idx) => {
    if (!areaLastSeen.has(item.area)) {
      areaLastSeen.set(item.area, idx);
    }
    for (const pk of item.products) {
      if (!productLastSeen.has(pk)) {
        productLastSeen.set(pk, idx);
      }
    }
  });

  const pending = catalog.filter(
    r => !publishedRecipeIds.has(Number(r.id)) && r.video && String(r.video).startsWith('http')
  );

  if (pending.length === 0) {
    return {
      recipe: null,
      tier: null,
      recentHistory: recentHistory.slice(0, 5),
      pendingCount: 0,
    };
  }

  const enrichedPending = pending.map(r => {
    const area = normalizeAreaKey(r);
    const products = extractProductKeys(r.product);
    const areaRecency = areaLastSeen.has(area) ? areaLastSeen.get(area) : 9999;
    const prodRecency = Math.min(
      ...products.map(pk => (productLastSeen.has(pk) ? productLastSeen.get(pk) : 9999))
    );
    return {
      recipe: r,
      area,
      products,
      areaRecency,
      prodRecency,
    };
  });

  const tiers = [
    {
      name: 'tier1_area_and_product_gap2',
      label: 'Área distinta a las últimas 2 y producto distinto a los últimos 2',
      filter: c => !last2Areas.has(c.area) && !hasOverlap(c.products, last2Products),
    },
    {
      name: 'tier2_no_consec_area_and_product_gap2',
      label: 'Área distinta a la última y producto distinto a los últimos 2',
      filter: c => c.area !== last1Area && !hasOverlap(c.products, last2Products),
    },
    {
      name: 'tier3_no_consec_area_and_no_consec_product',
      label: 'Área y producto distintos a la última publicación',
      filter: c => c.area !== last1Area && !hasOverlap(c.products, last1Products),
    },
    {
      name: 'tier4_no_consec_area',
      label: 'Área distinta a la última publicación (fallback)',
      filter: c => c.area !== last1Area,
    },
    {
      name: 'tier5_no_consec_product',
      label: 'Producto distinto a la última publicación (fallback)',
      filter: c => !hasOverlap(c.products, last1Products),
    },
    {
      name: 'tier6_any_pending',
      label: 'Último recurso: cualquier receta pendiente',
      filter: () => true,
    },
  ];

  let chosenTier = null;
  let candidates = [];

  for (const tier of tiers) {
    const matched = enrichedPending.filter(tier.filter);
    if (matched.length > 0) {
      chosenTier = tier;
      candidates = matched;
      break;
    }
  }

  // Ordenar por menos recientemente usados (área + producto) para rotación equilibrada
  candidates.sort((a, b) => {
    const scoreA = Math.min(a.areaRecency, 30) * 3 + Math.min(a.prodRecency, 30) * 2;
    const scoreB = Math.min(b.areaRecency, 30) * 3 + Math.min(b.prodRecency, 30) * 2;
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (b.areaRecency !== a.areaRecency) return b.areaRecency - a.areaRecency;
    if (b.prodRecency !== a.prodRecency) return b.prodRecency - a.prodRecency;
    return Number(a.recipe.id) - Number(b.recipe.id);
  });

  const winner = candidates[0];

  return {
    recipe: winner.recipe,
    area: winner.area,
    areaLabel: AREA_LABELS[winner.area] || winner.recipe.categoryLabel || winner.area,
    products: winner.products,
    productLabels: winner.products.map(pk => PRODUCT_LABELS[pk] || pk),
    tier: chosenTier.name,
    tierLabel: chosenTier.label,
    recentHistory: recentHistory.slice(0, 5),
    pendingCount: pending.length,
  };
}

async function getInstagramBusinessId(token) {
  try {
    const res = await axios.get(
      `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,instagram_business_account&access_token=${token}`
    );
    if (res.data?.data?.[0]?.instagram_business_account?.id) {
      return res.data.data[0].instagram_business_account.id;
    }
  } catch (e) {
    try {
      const pageRes = await axios.get(
        `https://graph.facebook.com/v21.0/me?fields=id,name,instagram_business_account&access_token=${token}`
      );
      if (pageRes.data?.instagram_business_account?.id) {
        return pageRes.data.instagram_business_account.id;
      }
    } catch (e2) {
      // ignore
    }
  }
  return DEFAULT_IG_BUSINESS_ID;
}

function getFfmpegExecutable() {
  try {
    const ffmpegStatic = require('ffmpeg-static');
    if (ffmpegStatic && fs.existsSync(ffmpegStatic)) {
      return ffmpegStatic;
    }
  } catch (e) {
    // ignore
  }
  return 'ffmpeg';
}

async function runReelRenderer({ recipeId, videoFileName, videoUrl }) {
  const publicReelsDir = path.join(process.cwd(), 'public', 'uploads', 'reels');
  const rawCacheDir = path.join(publicReelsDir, 'raw_cache');
  const assetsDir = path.join(process.cwd(), 'public', 'reel-assets');

  fs.mkdirSync(publicReelsDir, { recursive: true });
  fs.mkdirSync(rawCacheDir, { recursive: true });

  const outroPath = path.join(assetsDir, 'videoRecetas.mp4');
  const outroAudioPath = path.join(assetsDir, 'audio1.2.mp3');
  const logoPath = path.join(assetsDir, 'logoBlue20.png');
  const ctaOverlayPath = path.join(assetsDir, 'cta_gradient_overlay.png');

  if (!fs.existsSync(outroPath) || !fs.existsSync(logoPath) || !fs.existsSync(ctaOverlayPath) || !fs.existsSync(outroAudioPath)) {
    throw new Error('Faltan archivos plantilla de Reel en public/reel-assets/');
  }

  let recipeEntry = null;
  if (fs.existsSync(CATALOG_PATH) && recipeId) {
    const catalog = loadRecipesCatalog();
    recipeEntry = catalog.find(r => Number(r.id) === Number(recipeId));
  }

  const paddedId = recipeId ? String(recipeId).padStart(2, '0') : 'custom';
  const outFileName = `recipe_${paddedId}_Reel.mp4`;
  const outPath = path.join(publicReelsDir, outFileName);

  let inputVideoPath = null;

  const localDirs = [
    path.resolve(process.cwd(), '..', 'Koky_Videos_Finales'),
    path.resolve(process.cwd(), '..', '2dos100'),
  ];
  if (recipeId) {
    for (const localRawDir of localDirs) {
      if (!fs.existsSync(localRawDir)) continue;
      const files = fs.readdirSync(localRawDir);
      const matchFile = files.find(
        f => (f.startsWith(`${paddedId}_`) || f.startsWith(`${Number(recipeId)}_`)) && f.endsWith('.mp4')
      );
      if (matchFile) {
        inputVideoPath = path.join(localRawDir, matchFile);
        break;
      }
    }
  }

  if (!inputVideoPath) {
    const remoteSourceUrl = (recipeEntry && recipeEntry.video) || videoUrl;
    if (!remoteSourceUrl || !remoteSourceUrl.startsWith('http')) {
      throw new Error(`No se encontró URL de video origen para la receta #${recipeId || videoFileName}`);
    }

    const cachedRawPath = path.join(rawCacheDir, `raw_${paddedId}.mp4`);
    if (!fs.existsSync(cachedRawPath) || fs.statSync(cachedRawPath).size < 10000) {
      const response = await axios.get(remoteSourceUrl, {
        responseType: 'arraybuffer',
        timeout: 60000,
      });
      fs.writeFileSync(cachedRawPath, Buffer.from(response.data));
    }
    inputVideoPath = cachedRawPath;
  }

  const ffmpegExe = getFfmpegExecutable();
  const filterComplex = [
    '[0:v]fps=30,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,setdar=9/16[v0base];',
    '[2:v]scale=220:-1[logoscale];',
    '[v0base][logoscale]overlay=W-w-50:60[v0];',
    '[0:a]aformat=sample_rates=48000:channel_layouts=stereo[a0];',
    '[1:v]fps=30,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,setdar=9/16[v1base];',
    '[v1base][3:v]overlay=0:0[v1];',
    '[4:a]aformat=sample_rates=48000:channel_layouts=stereo[a1];',
    '[v0][a0][v1][a1]concat=n=2:v=1:a=1[outv][outa]',
  ].join('');

  const ffmpegArgs = [
    '-y',
    '-i', inputVideoPath,
    '-i', outroPath,
    '-i', logoPath,
    '-i', ctaOverlayPath,
    '-i', outroAudioPath,
    '-filter_complex', filterComplex,
    '-map', '[outv]',
    '-map', '[outa]',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '21',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-movflags', '+faststart',
    outPath,
  ];

  await new Promise((resolve, reject) => {
    execFile(ffmpegExe, ffmpegArgs, { maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(stderr ? stderr.slice(-500) : error.message));
      }
      resolve();
    });
  });

  const stats = fs.statSync(outPath);
  const sizeMb = Number((stats.size / (1024 * 1024)).toFixed(2));

  return {
    success: true,
    fileName: outFileName,
    sizeMb,
    duration: 18.75,
  };
}

async function syncInstagramPostsFromMeta(strapi, force = false) {
  const now = Date.now();
  if (!force && (now - lastSyncTime < SYNC_CACHE_MS)) {
    return;
  }

  const token = process.env.MESSENGER_PAGE_TOKEN;
  if (!token) {
    return;
  }

  try {
    if (!fs.existsSync(CATALOG_PATH)) {
      strapi.log.warn('[Instagram Sync] No se encontró recipes_catalog.json en:', CATALOG_PATH);
      return;
    }
    const catalog = loadRecipesCatalog();

    const igUserId = await getInstagramBusinessId(token);
    const mediaList = [];
    let nextUrl = `https://graph.facebook.com/v21.0/${igUserId}/media?fields=id,caption,media_type,timestamp,permalink&limit=100&access_token=${token}`;
    let pageCount = 0;
    while (nextUrl && pageCount < 5) {
      const res = await axios.get(nextUrl, { timeout: 12000 });
      if (Array.isArray(res.data?.data)) {
        mediaList.push(...res.data.data);
      }
      nextUrl = res.data?.paging?.next || null;
      pageCount++;
    }

    let existingPosts = [];
    try {
      existingPosts = await strapi.db.query('api::instagram-post.instagram-post').findMany({
        select: ['id', 'recipe_id', 'instagram_media_id'],
        limit: 1000,
      });
    } catch (e) {
      existingPosts = [];
    }

    const existingRecipeIds = new Set(
      existingPosts.filter(p => p.recipe_id).map(p => Number(p.recipe_id))
    );
    const existingMediaIds = new Set(
      existingPosts.filter(p => p.instagram_media_id).map(p => String(p.instagram_media_id))
    );

    for (const m of mediaList) {
      if (!m.caption) continue;
      const normCaption = normalizeText(m.caption);

      for (const r of catalog) {
        const normTitle = normalizeText(r.title);
        const prefix = normTitle.slice(0, Math.min(20, normTitle.length));

        if (normCaption.includes(normTitle) || (prefix.length >= 10 && normCaption.includes(prefix))) {
          const recId = Number(r.id);
          const mediaId = String(m.id);

          if (!existingRecipeIds.has(recId) && !existingMediaIds.has(mediaId)) {
            try {
              await strapi.db.query('api::instagram-post.instagram-post').create({
                data: {
                  caption: m.caption,
                  hashtags: '',
                  post_status: 'published',
                  published_date: new Date(m.timestamp),
                  recipe_id: recId,
                  instagram_media_id: mediaId,
                  auto_published: false,
                  publishedAt: new Date(m.timestamp),
                  createdAt: new Date(m.timestamp),
                  updatedAt: new Date(),
                },
              });
              existingRecipeIds.add(recId);
              existingMediaIds.add(mediaId);
              strapi.log.info(`[Instagram Sync] Receta #${recId} (${r.title}) sincronizada con IG Media ID ${mediaId}`);
            } catch (errCreate) {
              strapi.log.warn(`[Instagram Sync] Error guardando receta #${recId}:`, errCreate.message);
            }
          }
          break;
        }
      }
    }

    lastSyncTime = Date.now();
  } catch (syncErr) {
    strapi.log.warn('[Instagram Sync] Error al sincronizar con Meta:', syncErr.message);
  }
}

async function fetchPublishedPostsDesc(strapi) {
  let posts = [];
  try {
    posts = await strapi.db.query('api::instagram-post.instagram-post').findMany({
      where: { post_status: 'published' },
      orderBy: { published_date: 'desc' },
      limit: 1000,
    });
  } catch (err1) {
    posts = await strapi.documents('api::instagram-post.instagram-post').findMany({
      filters: { post_status: 'published' },
      limit: 1000,
    });
  }

  return (posts || []).sort((a, b) => {
    const timeA = new Date(a.published_date || a.createdAt || 0).getTime();
    const timeB = new Date(b.published_date || b.createdAt || 0).getTime();
    return timeB - timeA;
  });
}

async function publishReelCore(strapi, { caption, hashtags, videoUrl, recipeId, videoMode, autoPublished = false }) {
  if (!videoUrl && !recipeId) {
    throw new Error('Se requiere la URL del video (videoUrl) o recipeId para publicar el Reel.');
  }

  const fullCaption = `${caption || ''}\n\n${hashtags || ''}`.trim();
  const token = process.env.MESSENGER_PAGE_TOKEN;

  if (!token) {
    throw new Error('No se encontró el token de acceso de Instagram (MESSENGER_PAGE_TOKEN).');
  }

  const igUserId = await getInstagramBusinessId(token);
  strapi.log.info(
    `[Instagram Publisher] Iniciando publicación de Reel hacia IG Business ID: ${igUserId} (Modo: ${videoMode || 'auto'}, Auto: ${autoPublished})`
  );

  const relativePath = (videoUrl || '').replace(/^https?:\/\/[^\/]+/, '');
  const wantsOutroReel = videoMode === 'outro' || (!videoMode && relativePath.includes('/uploads/reels/'));

  let localFilePath = path.join(process.cwd(), 'public', relativePath.startsWith('/') ? relativePath.slice(1) : relativePath);
  let isLocalFile = wantsOutroReel && relativePath.includes('/uploads/reels/') && fs.existsSync(localFilePath) && fs.statSync(localFilePath).isFile();

  if (wantsOutroReel && !isLocalFile && recipeId) {
    strapi.log.info(`[Instagram Publisher] Modo Cierre 9:16 seleccionado. Ensamblando Reel 9:16 (Receta #${recipeId})...`);
    const rendered = await runReelRenderer({ recipeId, videoUrl });
    localFilePath = path.join(process.cwd(), 'public', 'uploads', 'reels', rendered.fileName);
    isLocalFile = fs.existsSync(localFilePath) && fs.statSync(localFilePath).isFile();
  }

  let targetOriginalUrl = videoUrl;
  if (!wantsOutroReel && recipeId && (!targetOriginalUrl || targetOriginalUrl.includes('/uploads/reels/'))) {
    if (fs.existsSync(CATALOG_PATH)) {
      const catalog = loadRecipesCatalog();
      const found = catalog.find(r => Number(r.id) === Number(recipeId));
      if (found && found.video) {
        targetOriginalUrl = found.video;
      }
    }
  }

  let creationId = null;

  if (isLocalFile) {
    const stats = fs.statSync(localFilePath);
    const fileSize = stats.size;
    strapi.log.info(`[Instagram Publisher] Archivo local detectado (${localFilePath}, ${fileSize} bytes). Iniciando subida directa a Meta.`);

    const startRes = await axios.post(
      `https://graph.facebook.com/v21.0/${igUserId}/media`,
      {
        upload_type: 'resumable',
        media_type: 'REELS',
        caption: fullCaption,
        share_to_feed: true,
        access_token: token,
      }
    );

    creationId = startRes.data?.id;
    const uploadUri = startRes.data?.uri;

    if (!creationId || !uploadUri) {
      throw new Error('Meta no devolvió los parámetros de subida directa (id / uri).');
    }

    strapi.log.info(`[Instagram Publisher] Subiendo binario del video a Meta (${uploadUri})...`);
    const videoBuffer = fs.readFileSync(localFilePath);

    await axios.post(uploadUri, videoBuffer, {
      headers: {
        Authorization: `OAuth ${token}`,
        offset: '0',
        file_size: String(fileSize),
        'Content-Type': 'application/octet-stream',
      },
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    });

    strapi.log.info(`[Instagram Publisher] Binario transferido exitosamente a Meta. ID de Contenedor: ${creationId}`);
  } else {
    let publicVideoUrl = targetOriginalUrl || videoUrl;
    if (publicVideoUrl.includes('localhost') || publicVideoUrl.includes('127.0.0.1')) {
      const publicBase = process.env.PUBLIC_URL || 'https://koky-backend-production.up.railway.app';
      publicVideoUrl = publicVideoUrl.replace(/http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/, publicBase);
    }

    strapi.log.info(`[Instagram Publisher] Solicitando a Meta descargar video desde URL: ${publicVideoUrl}`);

    const containerRes = await axios.post(
      `https://graph.facebook.com/v21.0/${igUserId}/media`,
      {
        media_type: 'REELS',
        video_url: publicVideoUrl,
        caption: fullCaption,
        share_to_feed: true,
        access_token: token,
      }
    );

    creationId = containerRes.data?.id;
  }

  if (!creationId) {
    throw new Error('Meta no devolvió un ID de contenedor válido para el Reel.');
  }

  strapi.log.info(`[Instagram Publisher] Contenedor creado en Meta (ID: ${creationId}). Esperando procesamiento...`);

  let status = 'IN_PROGRESS';
  let attempts = 0;
  const maxAttempts = 25;

  while (status === 'IN_PROGRESS' && attempts < maxAttempts) {
    await sleep(4000);
    attempts++;

    try {
      const statusRes = await axios.get(
        `https://graph.facebook.com/v21.0/${creationId}?fields=status_code,status&access_token=${token}`
      );
      status = statusRes.data?.status_code || statusRes.data?.status;
      strapi.log.info(`[Instagram Publisher] Estado del contenedor (${attempts}/${maxAttempts}): ${status}`);
    } catch (statusErr) {
      strapi.log.warn('[Instagram Publisher] Advertencia consultando estado de contenedor:', statusErr.message);
    }
  }

  if (status !== 'FINISHED' && status !== 'READY') {
    if (status === 'ERROR') {
      throw new Error('Meta reportó un error al procesar el archivo de video. Verifica que la URL del video sea accesible públicamente por HTTPS.');
    } else if (status === 'EXPIRED') {
      throw new Error('El contenedor del video expiró en Meta.');
    } else {
      strapi.log.warn(`[Instagram Publisher] El video sigue procesándose en Meta después de ${attempts * 4}s.`);
    }
  }

  strapi.log.info(`[Instagram Publisher] Publicando contenedor ${creationId}...`);
  const publishRes = await axios.post(
    `https://graph.facebook.com/v21.0/${igUserId}/media_publish`,
    {
      creation_id: creationId,
      access_token: token,
    }
  );

  const igMediaId = publishRes.data?.id;
  strapi.log.info(`[Instagram Publisher] ¡Reel publicado con éxito en Instagram! Media ID: ${igMediaId}`);

  let postEntry = null;
  try {
    postEntry = await strapi.db.query('api::instagram-post.instagram-post').create({
      data: {
        caption: fullCaption,
        hashtags: hashtags || '',
        post_status: 'published',
        published_date: new Date(),
        recipe_id: recipeId ? Number(recipeId) : null,
        instagram_media_id: igMediaId || creationId,
        auto_published: Boolean(autoPublished),
        publishedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
  } catch (dbErr) {
    strapi.log.warn('[Instagram Publisher] No se pudo guardar el registro en la base de datos:', dbErr.message);
  }

  return {
    success: true,
    message: '¡Reel publicado exitosamente en tu perfil de Instagram @koky.food!',
    igMediaId,
    postId: postEntry?.id || null,
    recipeId: recipeId ? Number(recipeId) : null,
    autoPublished: Boolean(autoPublished),
  };
}

function isAutoPublishEnabled() {
  const raw = process.env.AUTO_PUBLISH_REEL_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true; // Activo por defecto para empezar hoy a las 8:00 PM
  }
  return !['false', '0', 'no', 'off'].includes(String(raw).trim().toLowerCase());
}

/**
 * Ejecuta (o simula con dryRun: true) la publicación automática diaria de las 8:00 PM hora Colombia.
 * IMPORTANTE: Solo bloquea si ya existió una publicación AUTOMÁTICA (auto_published = true) hoy en Colombia.
 * Las publicaciones manuales del día SÍ se tienen en cuenta para no repetir receta, área ni producto,
 * pero NO bloquean la publicación automática de las 8:00 PM de hoy.
 */
async function runDailyAutoPublish(strapi, { dryRun = false, force = false } = {}) {
  const enabled = isAutoPublishEnabled();
  const todayBogota = getBogotaDateString(new Date());
  const untilDate = (process.env.AUTO_PUBLISH_UNTIL || '').trim();
  const videoMode = (process.env.AUTO_PUBLISH_VIDEO_MODE || 'original').trim().toLowerCase() === 'outro'
    ? 'outro'
    : 'original';

  if (!dryRun && !force) {
    if (!enabled) {
      strapi.log.info('[Auto-Publisher 8PM] Desactivado por AUTO_PUBLISH_REEL_ENABLED=false.');
      return { skipped: true, reason: 'disabled', todayBogota, enabled };
    }
    if (untilDate && todayBogota > untilDate) {
      strapi.log.info(`[Auto-Publisher 8PM] Fecha límite superada (hoy: ${todayBogota}, límite: ${untilDate}).`);
      return { skipped: true, reason: 'past_until_date', todayBogota, untilDate, enabled };
    }
    if (isAutoPublishRunning) {
      strapi.log.warn('[Auto-Publisher 8PM] Ya hay una ejecución en curso; se omite duplicado.');
      return { skipped: true, reason: 'already_running', todayBogota, enabled };
    }
  }

  if (!dryRun) {
    isAutoPublishRunning = true;
  }

  try {
    // 1. Sincronizar con Instagram para conocer la publicación manual más reciente
    await syncInstagramPostsFromMeta(strapi, true);

    // 2. Obtener historial ordenado por fecha descendente
    const publishedPostsDesc = await fetchPublishedPostsDesc(strapi);

    // 3. Verificar solo si el AUTO-PUBLICADOR ya publicó hoy (NO bloquear por publicaciones manuales de hoy)
    const autoPostToday = publishedPostsDesc.find(p => {
      if (!p.auto_published) return false;
      const dt = p.published_date || p.createdAt;
      if (!dt) return false;
      return getBogotaDateString(new Date(dt)) === todayBogota;
    });

    if (autoPostToday && !dryRun && !force) {
      strapi.log.info(
        `[Auto-Publisher 8PM] Ya se publicó automáticamente hoy (${todayBogota}) la receta #${autoPostToday.recipe_id}. Se omite.`
      );
      return {
        skipped: true,
        reason: 'already_auto_published_today',
        todayBogota,
        autoPostToday: {
          id: autoPostToday.id,
          recipeId: autoPostToday.recipe_id,
          publishedDate: autoPostToday.published_date,
        },
        enabled,
      };
    }

    const catalog = loadRecipesCatalog();
    const publishedRecipeIds = new Set(
      publishedPostsDesc.filter(p => p.recipe_id).map(p => Number(p.recipe_id))
    );

    // 4. Seleccionar la siguiente receta respetando área distinta y producto distinto
    const selection = pickNextRecipeToPublish(catalog, publishedPostsDesc, publishedRecipeIds);

    if (!selection.recipe) {
      strapi.log.warn('[Auto-Publisher 8PM] No quedan recetas pendientes por publicar.');
      return {
        skipped: true,
        reason: 'no_pending_recipes',
        todayBogota,
        enabled,
        pendingCount: 0,
      };
    }

    const { caption, hashtags } = generateRecipeInstagramCaption(selection.recipe);

    if (dryRun) {
      return {
        dryRun: true,
        enabled,
        todayBogota,
        untilDate: untilDate || null,
        videoMode,
        alreadyAutoPublishedToday: Boolean(autoPostToday),
        pendingCount: selection.pendingCount,
        nextRecipe: {
          id: selection.recipe.id,
          title: selection.recipe.title,
          area: selection.area,
          areaLabel: selection.areaLabel,
          product: selection.recipe.product,
          productKeys: selection.products,
          productLabels: selection.productLabels,
          video: selection.recipe.video,
          selectionRule: selection.tierLabel,
        },
        recentPublished: selection.recentHistory.map(h => ({
          id: h.id,
          title: h.title,
          area: h.area,
          areaLabel: AREA_LABELS[h.area] || h.area,
          products: h.products,
          publishedDate: h.publishedDate,
          autoPublished: h.autoPublished,
        })),
        captionPreview: caption,
        hashtagsPreview: hashtags,
      };
    }

    strapi.log.info(
      `[Auto-Publisher 8PM] Publicando Receta #${selection.recipe.id} "${selection.recipe.title}" | Área: ${selection.areaLabel} | Producto: ${selection.productLabels.join(', ')} | Regla: ${selection.tierLabel}`
    );

    const publishResult = await publishReelCore(strapi, {
      caption,
      hashtags,
      videoUrl: selection.recipe.video,
      recipeId: selection.recipe.id,
      videoMode,
      autoPublished: true,
    });

    strapi.log.info(
      `[Auto-Publisher 8PM] ✅ Publicación completada: Receta #${selection.recipe.id} | IG Media ID: ${publishResult.igMediaId}`
    );

    return {
      skipped: false,
      todayBogota,
      videoMode,
      selection: {
        id: selection.recipe.id,
        title: selection.recipe.title,
        area: selection.area,
        areaLabel: selection.areaLabel,
        products: selection.products,
        tier: selection.tier,
      },
      publishResult,
    };
  } finally {
    if (!dryRun) {
      isAutoPublishRunning = false;
    }
  }
}

module.exports = {
  AREA_LABELS,
  PRODUCT_LABELS,
  getBogotaDateString,
  normalizeAreaKey,
  extractProductKeys,
  loadRecipesCatalog,
  generateRecipeInstagramCaption,
  pickNextRecipeToPublish,
  getInstagramBusinessId,
  runReelRenderer,
  syncInstagramPostsFromMeta,
  fetchPublishedPostsDesc,
  publishReelCore,
  isAutoPublishEnabled,
  runDailyAutoPublish,
};
