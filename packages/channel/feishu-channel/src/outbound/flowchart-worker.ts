/** The only entry point that loads the flowchart layout module and native rasterizer. */
import { parentPort, workerData } from 'node:worker_threads';
import { Resvg } from '@resvg/resvg-js';
import { register, render } from 'pele/core';
import flowchart from 'pele/diagrams/flowchart';

register(flowchart);

// Pele 1.13 emits CSS custom properties. resvg treats unresolved fills as
// black and drops strokes. Resolve the flowchart palette in tags only so
// literal CSS examples in labels survive.
const theme: Record<string, string> = {
  bg: '#ffffff',
  fg: '#172f50',
  m: '#345377',
  l: '#3b638d',
  s: '#eaf3ff',
  a: '#f5f8fc',
  b: '#5280b5',
  c: '#3461bf',
  r: '8px',
  fm: 'monospace',
  w: 'bold',
  hw: 'bold',
  tw: 'bold',
};

function rasterize(source: string): Buffer | null {
  try {
    const padding = 18;
    const { svg, width, height } = render(source, {
      autoDirection: false,
      responsive: false,
      links: false,
      images: false,
      padding,
    });
    // A header with only comments yields an empty canvas with just padding.
    if (width <= 2 * padding || height <= 2 * padding) return null;
    // Rasterize small diagrams at up to 4x so fill-width Feishu cards stay
    // crisp on high-DPI displays, while bounding each side at 4096 px and
    // total surface at 8M px (~32 MiB RGBA) without shrinking labels below 1x.
    const scale = Math.min(
      4,
      4096 / Math.max(width, height),
      Math.sqrt(8_000_000 / (width * height)),
    );
    if (scale < 1) return null;
    const printable = svg.replace(/<[^>]+>/g, (tag) =>
      tag
        .replace(' style="rx:var(--_r)"', ' rx="8"')
        .replace(
          /var\(--_(\w+)\)/g,
          (token, key: string) => theme[key] ?? token,
        )
        .replace('var(--pele-font,sans-serif)', 'sans-serif'),
    );
    return new Resvg(printable, {
      background: 'white',
      fitTo: { mode: 'zoom', value: scale },
      font: { loadSystemFonts: true },
    })
      .render()
      .asPng();
  } catch {
    // Invalid syntax in one block must not discard its valid siblings.
    return null;
  }
}

// Repeated fences share the worker's deadline. Avoid loading system fonts
// and rasterizing identical source twice. Each occurrence still has a slot
// for its own upload, and nothing survives this reply.
const rendered = new Map<string, Buffer | null>();
const images = (workerData as string[]).map((source) => {
  if (!rendered.has(source)) rendered.set(source, rasterize(source));
  return rendered.get(source);
});
parentPort!.postMessage(images);
