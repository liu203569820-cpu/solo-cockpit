import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractMessageImages,
  isImageTarget,
  isLocalFileTarget,
  normalizeMediaDedupKey,
} from '../src/core/markdown-media.ts';

test('extractMessageImages recognizes Codex angle-bracket local links, plain links, and markdown images', () => {
  const md = [
    '已完成导出：',
    '- [新版母图 · 1024 × 1024](<C:/Users/Example/Documents/Codex/outputs/demo-1024.png>)',
    '- [打开本机首张原图](C:/Users/Example/.dsh/muse-media/media/demo-preview.webp)',
    '![效果图](file:///C:/Users/Example/Desktop/preview.jpg)',
    '![相对图](outputs/icon-32.png)',
    '```ts',
    'const fake = "C:/Users/Example/ignored-inside-codeblock.png";',
    '```',
  ].join('\n');

  const imgs = extractMessageImages(md);
  assert.equal(imgs.length, 4);
  assert.equal(imgs[0]?.label, '新版母图 · 1024 × 1024');
  assert.equal(imgs[0]?.isLocal, true);
  assert.equal(imgs[1]?.label, '打开本机首张原图');
  assert.equal(imgs[2]?.label, '效果图');
  assert.equal(imgs[3]?.target, 'outputs/icon-32.png');
  assert.ok(!imgs.some((x) => x.target.includes('ignored-inside-codeblock')));
});

test('extractMessageImages deduplicates Codex ImageGen/ImageView extras against markdown links and preserves richer labels', () => {
  const md = '- [新版母图 · 1024 × 1024](<C:/Users/Example/outputs/demo-1024.png>)';
  const imgs = extractMessageImages(md, [
    {
      path: 'C:\\Users\\Example\\.codex\\generated_images\\t1\\exec-1.png',
      label: 'exec-1.png',
      source: 'image_gen',
      prompt: 'Sample sketch',
    },
    {
      path: 'file:///C:/Users/Example/outputs/demo-1024.png',
      label: 'demo-1024.png',
      source: 'image_view',
    },
  ]);
  assert.equal(imgs.length, 2, '同一路径的 ImageView 与 Markdown 链接必须自动去重');
  assert.equal(imgs[0]?.source, 'image_gen');
  assert.equal(imgs[1]?.label, '新版母图 · 1024 × 1024', '去重后应保留可读的中文链接标题');
  assert.equal(
    normalizeMediaDedupKey('file:///C:/Users/Example/outputs/demo-1024.png'),
    normalizeMediaDedupKey('C:\\Users\\Example\\outputs\\demo-1024.png')
  );
});

test('media target helpers block unsafe schemes and non-image secret files', () => {
  assert.equal(isImageTarget('javascript:alert(1).png'), false);
  assert.equal(isImageTarget('data:text/html;base64,abc'), false);
  assert.equal(isImageTarget('C:/Users/Example/.env'), false);
  assert.equal(isImageTarget('C:/Users/Example/demo.webp'), true);
  assert.equal(isLocalFileTarget('https://example.com/a.png'), false);
  assert.equal(isLocalFileTarget('<C:/Users/Example/a.png>'), true);
});
