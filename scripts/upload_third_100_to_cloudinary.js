/**
 * Koky Food - Subida Masiva y Automatizada del Tercer Lote (#201-#300) a Cloudinary
 * Reanudable y con concurrencia controlada (4 en paralelo).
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

const VIDEOS_DIR = 'C:/Users/a-sap/OneDrive/Escritorio/Koky_full/recepe_terceros_cien';
const MAPPING_FILE = 'C:/Users/a-sap/.gemini/antigravity/brain/42df3f2a-c905-450f-a808-3544bcca965e/scratch/verified_third_100_mapping.json';
const PROGRESS_FILE = path.join(__dirname, '..', 'scratch', 'uploaded_third_100_map.json');
const CONCURRENCY = 4;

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
      console.warn(`   (Reintentando ${publicId} intento ${attempt + 1}/${maxRetries}: ${err.message})`);
      await sleep(2500 * attempt);
    }
  }
}

async function main() {
  console.log('====================================================');
  console.log('SUBIDA AUTOMATIZADA TERCER LOTE (#201-#300) CLOUDINARY');
  console.log('Cuenta:', process.env.CLOUDINARY_NAME || 'jonathan-barrios');
  console.log('====================================================\n');

  const mapping = JSON.parse(fs.readFileSync(MAPPING_FILE, 'utf8'));
  fs.mkdirSync(path.dirname(PROGRESS_FILE), { recursive: true });

  let progress = {};
  if (fs.existsSync(PROGRESS_FILE)) {
    try {
      progress = JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf8'));
      console.log(`Progreso previo detectado: ${Object.keys(progress).length} videos ya subidos.`);
    } catch {
      progress = {};
    }
  }

  const recipeIds = Object.keys(mapping).sort((a, b) => parseInt(a) - parseInt(b));
  let uploadedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;

  let cursor = 0;
  async function worker() {
    while (cursor < recipeIds.length) {
      const idx = cursor++;
      const id = recipeIds[idx];
      const item = mapping[id];
      const indexStr = `[${idx + 1}/${recipeIds.length}]`;

      if (progress[id] && progress[id].videoUrl) {
        skippedCount++;
        continue;
      }

      const videoPath = path.join(VIDEOS_DIR, item.video);
      if (!fs.existsSync(videoPath)) {
        console.error(`${indexStr} ERROR archivo no encontrado: ${videoPath}`);
        errorCount++;
        continue;
      }

      const baseSlug = slugify(item.title).substring(0, 45);
      const hashMatch = item.video.match(/_([0-9a-f]{8})(?:\s*\(\d+\))?\.mp4$/i);
      const hash = hashMatch ? hashMatch[1] : 'flow';
      const publicId = `${id}_${baseSlug}_${hash}`;

      try {
        const uploadResult = await uploadVideoWithRetry(videoPath, publicId);
        const videoUrl = uploadResult.secure_url;
        const thumbnailUrl = videoUrl.replace(/\.mp4$/, '.jpg');

        progress[id] = {
          id: parseInt(id),
          title: item.title,
          videoFileName: item.video,
          publicId: uploadResult.public_id,
          videoUrl,
          thumbnailUrl,
          bytes: uploadResult.bytes,
          duration: uploadResult.duration,
          uploadedAt: new Date().toISOString()
        };

        fs.writeFileSync(PROGRESS_FILE, JSON.stringify(progress, null, 2), 'utf8');
        uploadedCount++;
        console.log(`${indexStr} OK #${id} (${(uploadResult.bytes / (1024 * 1024)).toFixed(2)} MB) -> ${uploadResult.public_id}`);
      } catch (err) {
        errorCount++;
        console.error(`${indexStr} ERROR #${id}: ${err.message}`);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < CONCURRENCY; w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  console.log('\n====================================================');
  console.log(`Nuevos subidos: ${uploadedCount}`);
  console.log(`Omitidos (ya existían): ${skippedCount}`);
  console.log(`Errores: ${errorCount}`);
  console.log(`Total completados: ${Object.keys(progress).length} / 100`);
  console.log('====================================================');
  if (errorCount > 0 || Object.keys(progress).length < 100) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Error fatal:', err);
  process.exit(1);
});
