/**
 * Which request-detail components are actually mounted — derived from the page template.
 *
 * The old readers globbed `components/**` and concatenated everything, so a component that was
 * never rendered still satisfied assertions (that is how the orphaned `glance-cards` kept
 * `visual-parity` green). Mounting is transitive: a mounted component may render another one.
 */
import { readFileSync, readdirSync } from 'node:fs';

export function mountedBases(pageDir) {
    const read = (rel) => {
        try { return readFileSync(new URL(rel, pageDir), 'utf8'); } catch { return ''; }
    };
    const selectorOf = (file) => /selector:\s*'([^']+)'/.exec(read(`components/${file}`))?.[1] ?? '';
    const files = readdirSync(new URL('components/', pageDir)).filter((f) => f.endsWith('.ts'));

    const mounted = new Set();
    let html = read('../request-detail.page.html');
    for (let pass = 0; pass < 6; pass += 1) {
        let added = false;
        for (const file of files) {
            const base = file.replace(/\.ts$/, '');
            if (mounted.has(base)) continue;
            const selector = selectorOf(file);
            if (!selector || !html.includes(`<${selector}`)) continue;
            mounted.add(base);
            html += '\n' + read(`components/${base}.html`);
            added = true;
        }
        if (!added) break;
    }
    return mounted;
}

export const detailDir = new URL('../eso/ui/apps/control-plane/src/app/features/observatory/pages/request-detail/', import.meta.url);
