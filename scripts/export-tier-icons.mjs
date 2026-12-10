// Writes standalone SVG files for each tier badge to public/tiers/ (for sharing / OG images).
import { writeFile, mkdir } from 'node:fs/promises';
globalThis.document ??= undefined;
const { tierSvgFile, TIER_STYLE } = await import('../src/tierIcons.js');
await mkdir(new URL('../public/tiers/', import.meta.url), { recursive: true });
for (const key of Object.keys(TIER_STYLE)) await writeFile(new URL(`../public/tiers/${key}.svg`, import.meta.url), tierSvgFile(key));
console.log('tier icons exported');
