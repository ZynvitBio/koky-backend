/**
 * Koky Food - Subida Masiva y Automatizada de las 100 Nuevas Recetas a Cloudinary
 * 
 * Sube los 100 videos de '2dos100' a la cuenta Cloudinary 'jonathan-barrios'.
 * Es reanudable: guarda el progreso en scratch/uploaded_second_100_map.json.
 */

const fs = require('fs');
const path = require('path');
const cloudinary = require('cloudinary').v2;
require('dotenv').config();

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_NAME || 'jonathan-barrios',
  api_key: process.env.CLOUDINARY_KEY,
  api_secret: process.env.CLOUDINARY_SECRET
});

const VIDEOS_DIR = 'C:/Users/a-sap/OneDrive/Escritorio/Koky_full/2dos100';
const MAPPING_FILE = 'C:/Users/a-sap/.gemini/antigravity/brain/42df3f2a-c905-450f-a808-3544bcca965e/scratch/verified_recipe_video_mapping.json';
const PROGRESS_FILE = path.join(__dirname, '..', 'scratch', 'uploaded_second_100_map.json');

function slugify(text) {
  return text
    .toString()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function uploadVideoWithRetry(filePath, publicId, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await cloudinary.uploader.upload(filePath, {
        resource_type: 'video',
        public_id: publicId,
        overwrite: false
      });
      return result;
    } catch (err) {
      if (attempt === maxRetries) throw err;
      console.warn(`   (Reintentando subida intento ${attempt + 1}/${maxRetries} por: ${err.message})...`);
      await sleep(3000 * attempt);
    }
  }
}

async function main() {
  console.log('====================================================');
  console.log('SUBIDA AUTOMATIZADA DE 100 VIDEOS A CLOUDINARY');
  console.log('Cuenta: jonathan-barrios');
  console.log('====================================================\n');

  if (!fs.existsSync(MAPPING_FILE)) {
    console.error('ERROR: Archivo de mapeo no encontrado.');
    process.exit(1);
  }

  const mapping = JSON.parse(fs.readFileSync(MAPPING_FILE, 'utf8'));

  // Cargar progreso previo si existe
  let progress = {};
  if (fs.existsSync(PROGRESS_FILE)) {
    try {
      progress = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
      console.log(`Progreso previo detectado: ${Object.keys(progress).length} videos ya subidos.`);
    } catch (e) {
      progress = {};
    }
  }

  const recipeIds = Object.keys(mapping).sort((a, b) => parseInt(a) - parseInt(b));
  let uploadedCount = 0;
  let skippedCount = 0;

  for (let i = 0; i < recipeIds.length; i++) {
    const id = recipeIds[i];
    const item = mapping[id];
    const indexStr = `[${i + 1}/${recipeIds.length}]`;

    // Si ya fue subido previamente
    if (progress[id] && progress[id].videoUrl) {
      console.log(`${indexStr} Receta #${id}: YA SUBIDO -> ${progress[id].videoUrl}`);
      skippedCount++;
      continue;
    }

    const videoPath = path.join(VIDEOS_DIR, item.video);
    if (!fs.existsSync(videoPath)) {
      console.error(`ERROR: Archivo no encontrado en disco: ${videoPath}`);
      continue;
    }

    // Nombre limpio para public_id en Cloudinary
    const baseSlug = slugify(item.title).substring(0, 45);
    const hash = item.video.match(/_([0-9a-f]{8})_720p/i)?.[1] || '720p';
    const publicId = `${id}_${baseSlug}_720p_${hash}`;

    process.stdout.write(`${indexStr} Subiendo #${id}: "${item.title}"... `);

    try {
      const uploadResult = await uploadVideoWithRetry(videoPath, publicId);
      const videoUrl = uploadResult.secure_url;
      const thumbnailUrl = videoUrl.replace(/\.mp4$/, '.jpg');

      progress[id] = {
        id: parseInt(id),
        title: item.title,
        videoFileName: item.video,
        publicId: uploadResult.public_id,
        videoUrl: videoUrl,
        thumbnailUrl: thumbnailUrl,
        bytes: uploadResult.bytes,
        duration: uploadResult.duration,
        uploadedAt: new Date().toISOString()
      };

      // Guardar progreso atómicamente
      fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf8');

      console.log(` OK (${(uploadResult.bytes / (1024 * 1024)).toFixed(1)} MB)`);
      uploadedCount++;

      // Pausa ligera entre subidas para estabilidad
      await sleep(500);

    } catch (err) {
      console.error(` ERROR: ${err.message}`);
    }
  }

  console.log('\n====================================================');
  console.log('RESUMEN DE LA SUBIDA:');
  console.log(`Nuevos subidos: ${uploadedCount}`);
  console.log(`Ya existían (omitidos): ${skippedCount}`);
  console.log(`Total completados: ${Object.keys(progress).length} / 100`);
  console.log('====================================================\n');
}

main().catch(err => {
  console.error('Error fatal:', err);
  process.exit(1);
});
