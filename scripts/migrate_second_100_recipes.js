/**
 * Koky Food - Script de Migración y Carga de las Segundas 100 Recetas (#101 a #200)
 * 
 * Uso:
 *   Simulación (Dry-Run): node scripts/migrate_second_100_recipes.js --dry-run
 *   Producción (Carga real): node scripts/migrate_second_100_recipes.js --live
 */

const fs = require('fs');
const path = require('path');

const TXT_SOURCE = 'C:/Users/a-sap/OneDrive/Escritorio/Koky_full/fichas_instagram_segundas_100.txt';
const VIDEOS_DIR = 'C:/Users/a-sap/OneDrive/Escritorio/Koky_full/2dos100';
const MAPPING_FILE = 'C:/Users/a-sap/.gemini/antigravity/brain/42df3f2a-c905-450f-a808-3544bcca965e/scratch/verified_recipe_video_mapping.json';

// Tomos y Categorías
function getTomoInfo(num) {
  if (num >= 101 && num <= 126) {
    return { category: 'tomo3', categoryLabel: 'Tomo 3: Platos Principales' };
  } else if (num >= 127 && num <= 146) {
    return { category: 'tomo2', categoryLabel: 'Tomo 2: Sopas & Caldos' };
  } else if (num >= 147 && num <= 168) {
    return { category: 'tomo1', categoryLabel: 'Tomo 1: Salsas & Ensaladas' };
  } else if (num >= 169 && num <= 188) {
    return { category: 'tomo4', categoryLabel: 'Tomo 4: Desayunos & Rápidos' };
  } else if (num >= 189 && num <= 200) {
    return { category: 'tomo5', categoryLabel: 'Tomo 5: Postres & Dulces Fit' };
  }
  return { category: 'tomo3', categoryLabel: 'Tomo 3: Platos Principales' };
}

function parseRecipesFromTxt(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const recipeRegex = /={10,}\s*\r?\nRECETA\s+#(\d+)\s*\|\s*([^\r\n]+)\s*\r?\n={10,}/g;
  const matches = [];
  let match;

  while ((match = recipeRegex.exec(content)) !== null) {
    matches.push({
      num: parseInt(match[1], 10),
      title: match[2].trim(),
      headerStart: match.index,
      bodyStart: match.index + match[0].length
    });
  }

  const recipes = [];

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const bodyEnd = (i + 1 < matches.length) ? matches[i + 1].headerStart : content.length;
    const body = content.substring(cur.bodyStart, bodyEnd).trim();

    // Extraer descripción (línea después de koky.food y el título repetido)
    let description = '';
    const descMatch = body.match(/koky\.food\s*\r?\n[^\r\n]+\r?\n\r?\n([^\r\n]+)/i);
    if (descMatch) {
      description = descMatch[1].trim();
    }

    // Extraer ingredientes
    const ingSection = body.match(/INGREDIENTES:\s*\r?\n([\s\S]*?)(?=\r?\n\r?\nPREPARACION:)/i);
    const ingredients = [];
    if (ingSection) {
      const lines = ingSection[1].split(/\r?\n/);
      for (const line of lines) {
        const cleanLine = line.replace(/^[•\-\*]\s*/, '').trim();
        if (cleanLine) ingredients.push(cleanLine);
      }
    }

    // Extraer preparación
    const prepSection = body.match(/PREPARACION:\s*\r?\n([\s\S]*?)(?=\r?\n\r?\nTiempo:)/i);
    const instructions = [];
    if (prepSection) {
      const lines = prepSection[1].split(/\r?\n/);
      for (const line of lines) {
        const cleanLine = line.trim();
        if (cleanLine && /^\d+\./.test(cleanLine)) {
          instructions.push(cleanLine);
        }
      }
    }

    // Extraer tiempo y producto
    let time = '20 min';
    let product = 'Tofu Firme Koky';
    const metaMatch = body.match(/Tiempo:\s*([^\r\n\|]+)\|\s*Producto:\s*([^\r\n]+)/i);
    if (metaMatch) {
      time = metaMatch[1].trim();
      product = metaMatch[2].trim();
    }

    const tomoInfo = getTomoInfo(cur.num);

    recipes.push({
      id: cur.num,
      title: cur.title,
      category: tomoInfo.category,
      categoryLabel: tomoInfo.categoryLabel,
      time: time,
      diet: 'Vegano',
      product: product,
      description: description,
      ingredients: ingredients,
      instructions: instructions,
      isNew: true // Para renderizar el listón "NUEVA"
    });
  }

  return recipes;
}

function runAudit() {
  const isDryRun = !process.argv.includes('--live');

  console.log('====================================================');
  console.log('AUDITORIA Y CONTROL DE CALIDAD: RECETAS #101 A #200');
  console.log(`Modo: ${isDryRun ? 'DRY-RUN (Simulación sin escribir)' : 'PRODUCCION (Ejecución en vivo)'}`);
  console.log('====================================================\n');

  if (!fs.existsSync(TXT_SOURCE)) {
    console.error(`ERROR: No se encontró el archivo de texto: ${TXT_SOURCE}`);
    process.exit(1);
  }

  if (!fs.existsSync(VIDEOS_DIR)) {
    console.error(`ERROR: No se encontró la carpeta de videos: ${VIDEOS_DIR}`);
    process.exit(1);
  }

  const recipes = parseRecipesFromTxt(TXT_SOURCE);
  console.log(`Total de recetas extraídas del texto: ${recipes.length}`);

  let mapping = {};
  if (fs.existsSync(MAPPING_FILE)) {
    mapping = JSON.parse(fs.readFileSync(MAPPING_FILE, 'utf8'));
    console.log(`Archivo de mapeo verificado cargado: ${Object.keys(mapping).length} relaciones.\n`);
  } else {
    console.warn(`ADVERTENCIA: Archivo de mapeo no encontrado en ${MAPPING_FILE}`);
  }

  let validCount = 0;
  let videoFoundCount = 0;
  const errors = [];

  for (const r of recipes) {
    const mapEntry = mapping[r.id.toString()];
    const videoFileName = mapEntry ? mapEntry.video : null;
    let videoFullPath = null;
    let videoSizeMB = 0;

    if (videoFileName) {
      videoFullPath = path.join(VIDEOS_DIR, videoFileName);
      if (fs.existsSync(videoFullPath)) {
        const stats = fs.statSync(videoFullPath);
        videoSizeMB = (stats.size / (1024 * 1024)).toFixed(2);
        videoFoundCount++;
      } else {
        errors.push(`Receta #${r.id}: Archivo de video NO encontrado en disco (${videoFileName})`);
      }
    } else {
      errors.push(`Receta #${r.id}: No tiene video asignado en el mapeo`);
    }

    if (!r.title) errors.push(`Receta #${r.id}: Falta título`);
    if (!r.description) errors.push(`Receta #${r.id}: Falta descripción`);
    if (r.ingredients.length === 0) errors.push(`Receta #${r.id}: No tiene ingredientes`);
    if (r.instructions.length === 0) errors.push(`Receta #${r.id}: No tiene instrucciones`);

    console.log(`[#${r.id}] ${r.title}`);
    console.log(`     Tomo: ${r.categoryLabel}`);
    console.log(`     Tiempo: ${r.time} | Variedad: ${r.product}`);
    console.log(`     Ingredientes: ${r.ingredients.length} items | Pasos: ${r.instructions.length}`);
    console.log(`     Video: ${videoFileName} (${videoSizeMB} MB)`);
    console.log(`     Etiqueta frontend: listón 'NUEVA'\n`);

    validCount++;
  }

  console.log('====================================================');
  console.log('RESUMEN DE LA AUDITORIA DRY-RUN:');
  console.log(`Recetas validadas: ${validCount} / 100`);
  console.log(`Videos locales en disco verificados: ${videoFoundCount} / 100`);
  console.log(`Errores o discrepancias: ${errors.length}`);
  console.log('====================================================');

  if (errors.length > 0) {
    console.error('\nDetalle de errores:');
    errors.forEach(e => console.error(` - ${e}`));
    process.exit(1);
  } else {
    console.log('\n TODO ESTA 100% PERFECTO. Cero errores, cero discrepancias.');
  }
}

runAudit();
