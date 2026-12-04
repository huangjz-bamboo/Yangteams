import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const output = new URL('../dist/', import.meta.url);
const source = new URL('../static/', import.meta.url);

const shortHash = text => createHash('sha256').update(text).digest('hex').slice(0, 10);
const minifyCss = css => css
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\s+/g, ' ')
  .replace(/\s*([{}:;,>])\s*/g, '$1')
  .replace(/;}/g, '}')
  .trim();

await rm(output, { recursive: true, force: true });
await mkdir(new URL('static/', output), { recursive: true });

const staticFiles = [
  'style.css', 'main.js', 'store.js', 'views.js', 'extensions.js', 'emoji.js', 'ui.js',
  'commands.js', 'sidebar-width.js', 'fluent-icons.js', 'fluent-icons-LICENSE.txt',
  'modules.js', 'i18n.js'
];
for (const name of staticFiles) {
  await copyFile(new URL(name, source), new URL('static/' + name, output));
}
await cp(new URL('emoji/', source), new URL('static/emoji/', output), { recursive: true });
await cp(new URL('covers/', source), new URL('static/covers/', output), { recursive: true });

// Build content-hashed immutable production bundles
const rawCss = await readFile(new URL('style.css', source), 'utf8');
const minCss = minifyCss(rawCss);
const cssHash = shortHash(minCss);
const cssOutName = `style.imm.${cssHash}.css`;
await writeFile(new URL('static/' + cssOutName, output), minCss, 'utf8');

const spritesCss = await readFile(new URL('emoji/sprites.css', source), 'utf8');
const catalogJs = await readFile(new URL('emoji/catalog.js', source), 'utf8');
const spritesHash = shortHash(spritesCss);
const catalogHash = shortHash(catalogJs);

const i18nSrc = await readFile(new URL('i18n.js', source), 'utf8');
const i18nHash = shortHash(i18nSrc);
const i18nOutName = `i18n.imm.${i18nHash}.js`;
await writeFile(new URL('static/' + i18nOutName, output), i18nSrc, 'utf8');

const rawEmoji = await readFile(new URL('emoji.js', source), 'utf8');
const builtEmoji = rawEmoji
  .replace("from './i18n.js'", `from './${i18nOutName}'`)
  .replace("from './emoji/catalog.js'", `from './emoji/catalog.js?v=${catalogHash}'`);
const emojiHash = shortHash(builtEmoji);
const emojiOutName = `emoji.imm.${emojiHash}.js`;
await writeFile(new URL('static/' + emojiOutName, output), builtEmoji, 'utf8');

const bundleOrder = [
  'fluent-icons.js',
  'modules.js',
  'sidebar-width.js',
  'store.js',
  'ui.js',
  'extensions.js',
  'views.js',
  'commands.js',
  'main.js'
];
const chunks = [`import {locale, setLocale, t, replyCount, apiError} from './${i18nOutName}';`];
for (const name of bundleOrder) {
  let code = await readFile(new URL(name, source), 'utf8');
  code = code
    .replace(/^\s*import\s+\{[^}]+\}\s+from\s+['"]\.\/[^'"]+['"];?\s*$/gm, '')
    .replace(/^(\s*)export\s+(const|let|async\s+function|function)\b/gm, '$1$2')
    .replace("import('./emoji.js')", `import('./${emojiOutName}')`)
    .replace("'/static/emoji/sprites.css'", `'/static/emoji/sprites.css?v=${spritesHash}'`);
  chunks.push(`// --- ${name} ---\n` + code.trim());
}
const appBundle = chunks.join('\n\n') + '\n';
const appHash = shortHash(appBundle);
const appOutName = `app.imm.${appHash}.js`;
const appOutUrl = new URL('static/' + appOutName, output);
await writeFile(appOutUrl, appBundle, 'utf8');

// Syntax-check generated bundles with Node
for (const fileUrl of [appOutUrl, new URL('static/' + emojiOutName, output), new URL('static/' + i18nOutName, output)]) {
  execFileSync(process.execPath, ['--check', fileURLToPath(fileUrl)]);
}

const rawHtml = await readFile(new URL('index.html', source), 'utf8');
const prodHtml = rawHtml
  .replace('<link rel="stylesheet" href="/static/style.css">', `<link rel="stylesheet" href="/static/${cssOutName}">`)
  .replace(/\s*<link rel="modulepreload" href="\/static\/[^"]+">/g, '')
  .replace(
    '<script type="module" src="/static/main.js"></script>',
    `<link rel="modulepreload" href="/static/${i18nOutName}"><script type="module" src="/static/${appOutName}"></script>`
  );
await writeFile(new URL('index.html', output), prodHtml, 'utf8');

console.log(`Built dist/: ${cssOutName} (${Buffer.byteLength(minCss)}B), ${appOutName} (${Buffer.byteLength(appBundle)}B), lazy ${emojiOutName}`);
