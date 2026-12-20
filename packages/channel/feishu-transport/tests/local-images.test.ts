import { describe, expect, it } from 'vitest';
import {
  applyMarkdownEdits,
  scanMarkdownMedia,
} from '../src/transport/message-content.js';

function rewrite(body: string) {
  const { images } = scanMarkdownMedia(body);
  return {
    paths: images.map((image) => image.path),
    text: applyMarkdownEdits(
      body,
      images.map((image, i) => ({
        start: image.start,
        end: image.end,
        text: image.prefix + `img_${i}` + image.suffix,
      })),
    ),
  };
}

describe('actual local Markdown image sources', () => {
  it('keeps code, ordinary links, remote images, keys and protocol-relative URLs intact', () => {
    const examples =
      '`![alt](/a.png)`\n\n```md\n![alt](/a.png)\n```\n\n    ![alt](/a.png)\n\n[link](/a.png) ![web](https://example.test/a.png) ![key](img_key) ![cdn](//example.test/a.png) ![relative](images/a.png) ![drive-relative](C:a.png) ![url](file:///a.png)';
    expect(rewrite(`${examples}\n\n![alt](/a.png "title")`)).toEqual({
      paths: ['/a.png'],
      text: `${examples}\n\n![alt](img_0 "title")`,
    });
  });
  it.each([
    'C:/images/shot.png',
    String.raw`C:\images\shot.png`,
    String.raw`C:\images with spaces\shot (1).png`,
    String.raw`\\server\share\shot.png`,
  ])(
    'recognizes native Windows image paths without changing surrounding source: %s',
    (path) => {
      // Markdown escapes are decoded by marked before filesystem classification.
      const destination = path.replaceAll('\\', '\\\\');
      const body = `before\r\n![alt](<${destination}> "title")\r\nafter`;
      expect(rewrite(body)).toEqual(
        process.platform === 'win32'
          ? {
              paths: [path],
              text: 'before\r\n![alt](<img_0> "title")\r\nafter',
            }
          : { paths: [], text: body },
      );
    },
  );
  it('preserves nested links, alt/title text, escaped parentheses and CRLF', () => {
    const body =
      "[**![a [b]](</a b.png> 'title')**](https://example.test)\r\n![x](/a\\(b\\).png)\r\n";
    expect(rewrite(body)).toEqual({
      paths: ['/a b.png', '/a(b).png'],
      text: "[**![a [b]](<img_0> 'title')**](https://example.test)\r\n![x](img_1)\r\n",
    });
  });
  it('rewrites repeated images in quote/list/table without touching their code examples', () => {
    const body =
      '> ```md\n> ![a](/a.png)\n> ```\n>\n> ![a](/a.png)\n\n- `![a](/a.png)` **![a](/a.png)**\n\n| col |\n| --- |\n| `![a](/a.png)` ![a\\|b](</a b.png> "t") |\n';
    expect(rewrite(body)).toEqual({
      paths: ['/a.png', '/a.png', '/a b.png'],
      text: '> ```md\n> ![a](/a.png)\n> ```\n>\n> ![a](img_0)\n\n- `![a](/a.png)` **![a](img_1)**\n\n| col |\n| --- |\n| `![a](/a.png)` ![a\\|b](<img_2> "t") |\n',
    });
  });
  it('rewrites a reference image without changing a link using the same definition', () => {
    expect(
      rewrite('![alt][ref] [link][ref]\n\n[ref]: /a.png "title"\n'),
    ).toEqual({
      paths: ['/a.png'],
      text: '![alt](img_0 "title") [link][ref]\n\n[ref]: /a.png "title"\n',
    });
  });
});

it.each([
  [
    '>     ![a](/a.png)\n>     ![b](/b.png)\n>\n> ![a](/a.png)\n',
    '>     ![a](/a.png)\n>     ![b](/b.png)\n>\n> ![a](img_0)\n',
  ],
  [
    '- item\n\n      ![a](/a.png)\n      ![b](/b.png)\n\n  ![a](/a.png)\n',
    '- item\n\n      ![a](/a.png)\n      ![b](/b.png)\n\n  ![a](img_0)\n',
  ],
  [
    '>     ![a][ref]\n>     x\n>\n> ![a][ref]\n\n[ref]: /a.png\n',
    '>     ![a][ref]\n>     x\n>\n> ![a](img_0)\n\n[ref]: /a.png\n',
  ],
])(
  'keeps multiline indented code opaque before a repeated real image',
  (body, expected) => {
    expect(rewrite(body)).toEqual({ paths: ['/a.png'], text: expected });
    expect(rewrite(body.replace(/\n/g, '\r\n'))).toEqual({
      paths: ['/a.png'],
      text: expected.replace(/\n/g, '\r\n'),
    });
  },
);

describe('unified top-level fence and local image scanning', () => {
  it('keeps real fence and real image disjoint when a reference definition repeats the fence', () => {
    const img = '![shot](/synthetic/shot.png)';
    const chart = '```mermaid\ngraph TD\nA-->B\n%% ' + img + '\n```';
    const def = '[doc]: https://example.org "caption\n' + chart + '\n"';
    const body = [def, chart, img].join('\n\n');
    for (const sample of [body, body.replaceAll('\n', '\r\n')]) {
      const { images, fences } = scanMarkdownMedia(sample);
      expect(fences).toHaveLength(1);
      expect(images).toHaveLength(1);
      expect(fences[0]!.lang).toBe('mermaid');
      expect(fences[0]!.end).toBeLessThan(images[0]!.start);
      expect(sample.slice(fences[0]!.start, fences[0]!.end)).toBe(
        sample.includes('\r\n') ? chart.replaceAll('\n', '\r\n') : chart,
      );
      const rewritten = applyMarkdownEdits(sample, [
        {
          start: fences[0]!.start,
          end: fences[0]!.end,
          text: '![Flowchart](img_graph)',
        },
        {
          start: images[0]!.start,
          end: images[0]!.end,
          text: images[0]!.prefix + 'img_local' + images[0]!.suffix,
        },
      ]);
      const expected = [def, '![Flowchart](img_graph)', '![shot](img_local)']
        .join('\n\n')
        .replaceAll('\n', sample.includes('\r\n') ? '\r\n' : '\n');
      expect(rewritten).toBe(expected);
    }
  });

  it('collects only closed top-level fences and ignores nested or unclosed ones', () => {
    const body = [
      '> ```mermaid\n> graph TD\n> A-->B\n> ```',
      '- item\n\n  ```mermaid\n  graph TD\n  A-->B\n  ```',
      '```mermaid\ngraph TD\nA-->B\n```   ',
      '```mermaid\ngraph TD\nA-->B\n```\t',
    ].join('\n\n');
    const { fences } = scanMarkdownMedia(body);
    expect(fences).toHaveLength(1);
    expect(body.slice(fences[0]!.start, fences[0]!.end)).toBe(
      '```mermaid\ngraph TD\nA-->B\n```   ',
    );
  });

  it('keeps local image positions intact when a definition merges into a preceding paragraph', () => {
    const body = 'p\n[ref]: /b.png "![x](/x.png)"\n|---|\n';
    expect(rewrite(body)).toEqual({
      paths: ['/x.png'],
      text: 'p\n[ref]: /b.png "![x](img_0)"\n|---|\n',
    });
  });

  it('keeps tab-indented nested list images disjoint across LF and CRLF', () => {
    const body = '- item\n\n\t![x](/x.png)\n  - ![x](/x.png)';
    const expected = '- item\n\n\t![x](img_0)\n  - ![x](img_1)';
    for (const crlf of [false, true]) {
      const sample = crlf ? body.replaceAll('\n', '\r\n') : body;
      const want = crlf ? expected.replaceAll('\n', '\r\n') : expected;
      expect(rewrite(sample)).toEqual({
        paths: ['/x.png', '/x.png'],
        text: want,
      });
    }
  });

  it.each([
    [
      '-\t![a](/p/a.png)\n\t![b](/p/b.png)',
      ['/p/a.png', '/p/b.png'],
      '-\t![a](img_0)\n\t![b](img_1)',
    ],
    [
      '-\t**bold** ![a](/p/a.png)\n\tmore',
      ['/p/a.png'],
      '-\t**bold** ![a](img_0)\n\tmore',
    ],
    [
      '1.\t![a](/p/a.png)\n\t![b](/p/b.png)',
      ['/p/a.png', '/p/b.png'],
      '1.\t![a](img_0)\n\t![b](img_1)',
    ],
  ])(
    'locates images after tab-separated list markers with tab-indented continuations',
    (body, paths, expected) => {
      for (const crlf of [false, true]) {
        const sample = crlf ? body.replaceAll('\n', '\r\n') : body;
        const want = crlf ? expected.replaceAll('\n', '\r\n') : expected;
        expect(rewrite(sample)).toEqual({ paths, text: want });
      }
    },
  );

  it('records starts for every top-level block kind in marked', () => {
    const body = [
      '# Heading ![h](/h.png)',
      '',
      'Setext ![s](/s.png)',
      '---',
      '',
      '---',
      '',
      '    indented ![i](/i.png)',
      '',
      '```mermaid\nflowchart LR\nA-->B\n```',
      '',
      '> quote ![q](/q.png)',
      '',
      '- item ![l](/l.png)',
      '',
      '<div>html</div>',
      '',
      '| col |\n| --- |\n| ![t](/t.png) |',
      '',
      '[ref]: /r.png',
      '',
      'paragraph ![p](/p.png)',
    ].join('\n');
    const { images, fences } = scanMarkdownMedia(body);
    expect(images.map((img) => img.path)).toEqual([
      '/h.png',
      '/s.png',
      '/q.png',
      '/l.png',
      '/t.png',
      '/p.png',
    ]);
    expect(fences).toHaveLength(1);
  });
});
