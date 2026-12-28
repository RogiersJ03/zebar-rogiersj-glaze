// Adds a small font to the CSS that only has the icons in use, and
// a class for each of them. The full font has over 10,000 icons, and is 1.2 MB. Names are
// the ones of https://www.nerdfonts.com/cheat-sheet, and must be written out in the code.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { convert } from 'fontverter';
import subsetFont from 'subset-font';

const folder = import.meta.dirname;
const fontPath = join(folder, 'resources/fonts/NerdFontsSymbols.woff2');

export function findIcons(sources) {
  return [...new Set(sources.flatMap(source => source.match(/\bnf-[a-z]+-\w+/g) ?? []))].sort();
}

// The characters of a TrueType font by the names of their icons.
function readCharacters(font) {
  const tables = {};
  for (let index = 0; index < font.readUInt16BE(4); index += 1) {
    const entry = 12 + 16 * index;
    tables[font.toString('latin1', entry, entry + 4)] = font.readUInt32BE(entry + 8);
  }

  // The names of the glyphs. Lower numbers are standard names, which no icon has.
  const { post, cmap } = tables;
  const standardNames = 258;
  const glyphCount = font.readUInt16BE(post + 32);
  const names = [];
  for (let offset = post + 34 + 2 * glyphCount; names.length < glyphCount && offset < font.length;) {
    const length = font[offset];
    names.push(font.toString('latin1', offset + 1, offset + 1 + length));
    offset += 1 + length;
  }

  // The part of the character map with every Unicode character has format 12.
  const characters = new Map();
  for (let index = 0; index < font.readUInt16BE(cmap + 2); index += 1) {
    const table = cmap + font.readUInt32BE(cmap + 4 + 8 * index + 4);
    if (font.readUInt16BE(table) !== 12) continue;
    for (let group = 0; group < font.readUInt32BE(table + 12); group += 1) {
      const [first, last, glyph] = [0, 4, 8].map(offset => font.readUInt32BE(table + 16 + 12 * group + offset));
      for (let character = first; character <= last; character += 1) {
        const name = names[font.readUInt16BE(post + 34 + 2 * (glyph + character - first)) - standardNames];
        if (name && !characters.has(name)) characters.set(name, character);
      }
    }
  }
  return characters;
}

export async function createIconCss(icons) {
  const font = readFileSync(fontPath);
  const characters = readCharacters(await convert(font, 'truetype'));
  const missing = icons.filter(icon => !characters.has(icon.slice(3)));
  if (missing.length) throw new Error(`These icons are not in the font: ${missing.join(', ')}`);

  const text = String.fromCodePoint(...icons.map(icon => characters.get(icon.slice(3))));
  const subset = await subsetFont(font, text, { targetFormat: 'woff2' });
  const rules = icons.map(icon => (
    `.${icon}::before { content: "\\${characters.get(icon.slice(3)).toString(16)}"; }`
  ));
  return [
    `@font-face { font-family: "Nerd Icons"; src: url("data:font/woff2;base64,${subset.toString('base64')}") format("woff2"); }`,
    ...rules,
  ].join('\n');
}

// A PostCSS plugin, which runs after Tailwind.
export function nerdIcons() {
  let css;
  return {
    postcssPlugin: 'nerd-icons',
    async Once(root, { parse }) {
      const rule = root.nodes.find(node => node.selector === '.nf');
      if (!rule) throw new Error('There is no `.nf` rule to add the icons to.');
      const files = readdirSync(folder).filter(name => /\.jsx?$/.test(name) && name !== 'icons.js');
      css ??= createIconCss(findIcons(files.map(name => readFileSync(join(folder, name), 'utf8'))));
      rule.before(parse(await css, { from: fontPath }));
    },
  };
}
