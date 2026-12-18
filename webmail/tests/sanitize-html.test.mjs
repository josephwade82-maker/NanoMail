import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeHtml } from '../src/lib/sanitizeHtml.mjs';
import { withBlockedRemoteImages } from '../src/lib/html.mjs';

test('keeps safe formatting, links and images', () => {
  assert.equal(sanitizeHtml('<p>Hello <b>world</b></p>'), '<p>Hello <b>world</b></p>');
  assert.equal(
    sanitizeHtml('<a href="https://example.com/?a=1&amp;b=2" title="x">link</a>'),
    '<a href="https://example.com/?a=1&amp;b=2" title="x">link</a>'
  );
  assert.equal(
    sanitizeHtml('<img src="https://example.com/a.png" alt="logo" width="10" height="20">'),
    '<img src="https://example.com/a.png" alt="logo" width="10" height="20">'
  );
  assert.equal(
    sanitizeHtml('<a href="mailto:user@example.com">mail</a>'),
    '<a href="mailto:user@example.com">mail</a>'
  );
  assert.equal(
    sanitizeHtml('<img src="data:image/png;base64,iVBORw0KGgo=">'),
    '<img src="data:image/png;base64,iVBORw0KGgo=">'
  );
  assert.equal(
    sanitizeHtml('<div style="color: #333; font-size: 14px">styled</div>'),
    '<div style="color: #333; font-size: 14px">styled</div>'
  );
});

test('removes event handlers in many spellings', () => {
  const cases = [
    '<img src="https://example.com/a.png" onerror="alert(1)">',
    '<img src="https://example.com/a.png" ONERROR = alert(1)>',
    '<img src=https://example.com/a.png onerror=alert(1)/>',
    '<div onclick="alert(1)">x</div>',
    '<a href="https://example.com" onmouseover="alert(1)">x</a>',
    '<p onfocus=alert(1) tabindex=1>x</p>'
  ];
  for (const input of cases) {
    const output = sanitizeHtml(input);
    assert.doesNotMatch(output, /\bon[a-z]+\s*=/i, input);
    assert.doesNotMatch(output, /alert\(1\)/i, input);
  }
  assert.equal(
    sanitizeHtml('<img src="https://example.com/a.png" onerror="alert(1)">'),
    '<img src="https://example.com/a.png">'
  );
});

test('removes meta refresh, base, link and other active tags', () => {
  assert.equal(
    sanitizeHtml(
      '<meta http-equiv="refresh" content="0;url=https://tracker.example/pixel">ok'
    ),
    'ok'
  );
  assert.equal(
    sanitizeHtml('<meta http-equiv=refresh content="0; url=javascript:alert(1)">'),
    ''
  );
  assert.equal(sanitizeHtml('<base href="https://tracker.example/">ok'), 'ok');
  assert.equal(
    sanitizeHtml('<link rel="stylesheet" href="https://tracker.example/x.css">ok'),
    'ok'
  );
  assert.equal(sanitizeHtml('a<script>alert(1)</script>b'), 'ab');
  assert.equal(sanitizeHtml('a<style>body{background:url(https://tracker.example/x)}</style>b'), 'ab');
  assert.equal(sanitizeHtml('<iframe src="https://tracker.example/">fallback</iframe>ok'), 'ok');
  assert.equal(sanitizeHtml('<svg onload="alert(1)"><image href="https://tracker.example/x"/></svg>ok'), 'ok');
  assert.equal(sanitizeHtml('<svg onload="alert(1)"/>ok'), 'ok');
  assert.equal(sanitizeHtml('<math><mtext><img src=x onerror=alert(1)></mtext></math>ok'), 'ok');
  assert.equal(sanitizeHtml('<math onmouseover="alert(1)"/>ok'), 'ok');
  assert.equal(sanitizeHtml('<math><mtext><img src=x onerror=alert(1)></mtext></math>ok'), 'ok');
  assert.equal(sanitizeHtml('<noscript><img src="https://tracker.example/x"></noscript>ok'), 'ok');
  assert.equal(sanitizeHtml('<template><img src="https://tracker.example/x"></template>ok'), 'ok');
  assert.equal(sanitizeHtml('<xmp><img src=x onerror=alert(1)></xmp>ok'), 'ok');
  assert.equal(sanitizeHtml('<plaintext><img src=x onerror=alert(1)>'), '');
  assert.equal(sanitizeHtml('<form action="https://tracker.example/"><input type="image" src=x>ok</form>'), 'ok');
  assert.equal(sanitizeHtml('<object data="https://tracker.example/x">fallback</object>ok'), 'ok');
  assert.equal(sanitizeHtml('<embed src="https://tracker.example/x">ok'), 'ok');
  assert.equal(sanitizeHtml('<video poster="https://tracker.example/x"><source src=x></video>ok'), 'ok');
  assert.equal(sanitizeHtml('<custom-tag>kept text</custom-tag>'), 'kept text');
});

test('handles malformed markup and comments safely', () => {
  assert.equal(sanitizeHtml('<!-- <script>alert(1)</script> --><b>ok</b>'), '<b>ok</b>');
  assert.equal(
    sanitizeHtml('<!--><img src="https://example.com/a.png" onerror=alert(1)>'),
    '<img src="https://example.com/a.png">'
  );
  assert.equal(
    sanitizeHtml('<!---><img src="https://example.com/a.png" onerror=alert(1)>'),
    '<img src="https://example.com/a.png">'
  );
  assert.equal(sanitizeHtml('<!doctype html><p>ok</p>'), '<p>ok</p>');
  const splitScript = sanitizeHtml('<scr<script>ipt>alert(1)</script>');
  assert.doesNotMatch(splitScript, /<script/i);
  assert.equal(splitScript, 'ipt&gt;alert(1)');
  assert.equal(sanitizeHtml('<img src="x" onerror="alert(1)'), '');
  assert.equal(sanitizeHtml('</body></html><img src="https://example.com/a.png" onerror=alert(1)>'), '<img src="https://example.com/a.png">');
  assert.equal(sanitizeHtml('<div title="a > b">x</div>'), '<div title="a &gt; b">x</div>');
  assert.equal(sanitizeHtml('1 < 2 & 3 > 2'), '1 &lt; 2 &amp; 3 &gt; 2');
});

test('rejects unsafe URL schemes and encoded schemes', () => {
  const unsafeLinks = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    '\tjavascript:alert(1)',
    'java\nscript:alert(1)',
    '&#106;avascript:alert(1)',
    '&#x6a;avascript:alert(1)',
    '&#x6aavascript:alert(1)',
    'javascript&colon;alert(1)',
    'java&Tab;script:alert(1)',
    'java&NewLine;script:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    '//example.com/path',
    '/relative'
  ];
  for (const href of unsafeLinks) {
    const output = sanitizeHtml(`<a href="${href}">x</a>`);
    assert.equal(output, '<a>x</a>', href);
  }
  assert.equal(sanitizeHtml('<a href="https://example.com">x</a>'), '<a href="https://example.com">x</a>');
  assert.equal(sanitizeHtml('<a href="#section">x</a>'), '<a href="#section">x</a>');
  assert.equal(sanitizeHtml('<a href="tel:+123">x</a>'), '<a href="tel:+123">x</a>');

  for (const src of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'data:image/svg+xml;base64,PHN2Zz4=',
    '//tracker.example/a.png'
  ]) {
    assert.equal(sanitizeHtml(`<img src="${src}">`), '<img>', src);
  }
  assert.equal(
    sanitizeHtml('<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">'),
    '<img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">'
  );
});

test('removes CSS and attributes that can load remote resources or change navigation', () => {
  const cases = [
    '<div style="background:url(https://tracker.example/bg.png)">x</div>',
    '<div style="background-image: image-set(https://tracker.example/bg.png 1x)">x</div>',
    '<div style="color: expression(alert(1))">x</div>',
    '<div style="color: red \\75 rl(https://tracker.example/x)">x</div>',
    '<img src="https://example.com/a.png" srcset="https://tracker.example/2x.png 2x">',
    '<img src="https://example.com/a.png" lowsrc="https://tracker.example/x.png">',
    '<img src="https://example.com/a.png" dynsrc="https://tracker.example/x.png">',
    '<table background="https://tracker.example/bg.png"><tr><td>x</td></tr></table>',
    '<a href="https://example.com" ping="https://tracker.example/ping" target="_blank">x</a>',
    '<div style="background: red; color: blue">x</div>',
    '<video poster="https://tracker.example/poster.png" src="https://tracker.example/v.mp4">x</video>',
    '<source src="https://tracker.example/a.png">'
  ];
  const outputs = cases.map((input) => sanitizeHtml(input));
  assert.equal(outputs[0], '<div>x</div>');
  assert.equal(outputs[1], '<div>x</div>');
  assert.equal(outputs[2], '<div>x</div>');
  assert.equal(outputs[3], '<div>x</div>');
  assert.equal(outputs[4], '<img src="https://example.com/a.png">');
  assert.equal(outputs[5], '<img src="https://example.com/a.png">');
  assert.equal(outputs[6], '<img src="https://example.com/a.png">');
  assert.equal(outputs[7], '<table><tr><td>x</td></tr></table>');
  assert.equal(outputs[8], '<a href="https://example.com">x</a>');
  assert.equal(outputs[9], '<div style="color: blue">x</div>');
  assert.equal(outputs[10], '');
  assert.equal(outputs[11], '');
  for (const output of outputs) {
    assert.doesNotMatch(output, /(?:https?:)?\/\/tracker\.example/i);
    assert.doesNotMatch(output, /\b(?:srcset|lowsrc|dynsrc|poster|ping|target|background)\s*=/i);
    assert.doesNotMatch(output, /url\s*\(|image-set\s*\(|expression\s*\(|@import/i);
  }
});

test('blocked remote-image document has CSP in head before content and no bypass tags', () => {
  const malicious = [
    '<meta http-equiv="refresh" content="0;url=https://tracker.example/refresh">',
    '<base href="https://tracker.example/">',
    '<link rel="preload" as="image" href="https://tracker.example/preload.png">',
    '<style>@import url(https://tracker.example/import.css); body { background: url(https://tracker.example/bg.png); }</style>',
    '<noscript><img src="https://tracker.example/noscript.png"></noscript>',
    '<svg><image href="https://tracker.example/svg.png"/></svg>',
    '<iframe src="https://tracker.example/frame.htm"></iframe>',
    '<object data="https://tracker.example/object.png"></object>',
    '<embed src="https://tracker.example/embed.png">',
    '<video poster="https://tracker.example/poster.png"></video>',
    '<form action="https://tracker.example/form"><input type="submit"></form>',
    '<div style="background:url(https://tracker.example/style.png)">ok</div>',
    '<img src="https://tracker.example/pixel.png" srcset="https://tracker.example/2x.png 2x" onerror="alert(1)">',
    '</body></html><script>alert(1)</script>'
  ].join('');

  const blocked = withBlockedRemoteImages(malicious);
  const headEnd = blocked.indexOf('</head>');
  const cspIndex = blocked.indexOf('Content-Security-Policy');
  const bodyStart = blocked.indexOf('<body>');
  assert.ok(cspIndex > 0 && cspIndex < headEnd && headEnd < bodyStart);
  assert.match(blocked, /default-src 'none'/);
  assert.match(blocked, /img-src data:/);
  assert.match(blocked, /script-src 'none'/);
  assert.match(blocked, /object-src 'none'/);
  assert.match(blocked, /frame-src 'none'/);
  assert.match(blocked, /base-uri 'none'/);
  assert.match(blocked, /form-action 'none'/);
  assert.match(blocked, /<img src="https:\/\/tracker\.example\/pixel\.png">/);

  const afterHead = blocked.slice(headEnd + 7);
  assert.doesNotMatch(afterHead, /<meta/i);
  assert.doesNotMatch(afterHead, /http-equiv/i);
  assert.doesNotMatch(afterHead, /<base/i);
  assert.doesNotMatch(afterHead, /<link/i);
  assert.doesNotMatch(afterHead, /<style/i);
  assert.doesNotMatch(afterHead, /<script/i);
  assert.doesNotMatch(afterHead, /<iframe/i);
  assert.doesNotMatch(afterHead, /<object/i);
  assert.doesNotMatch(afterHead, /<embed/i);
  assert.doesNotMatch(afterHead, /<video/i);
  assert.doesNotMatch(afterHead, /<audio/i);
  assert.doesNotMatch(afterHead, /<source/i);
  assert.doesNotMatch(afterHead, /<form/i);
  assert.doesNotMatch(afterHead, /<input/i);
  assert.doesNotMatch(afterHead, /<svg/i);
  assert.doesNotMatch(afterHead, /<math/i);
  assert.doesNotMatch(afterHead, /<template/i);
  assert.doesNotMatch(afterHead, /<noscript/i);
  assert.doesNotMatch(afterHead, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(afterHead, /\b(?:style|srcset|lowsrc|dynsrc|poster|ping|background|action|data)\s*=/i);
  assert.equal((blocked.match(/<\/body>/gi) || []).length, 1);
  assert.equal((blocked.match(/<\/html>/gi) || []).length, 1);
  assert.doesNotMatch(blocked, /tracker\.example\/(?:refresh|preload|import|bg|noscript|svg|frame|object|embed|poster|form|style|2x)/i);
});

test('first dangerous attribute wins over a later duplicate', () => {
  assert.equal(
    sanitizeHtml('<a href="javascript:alert(1)" href="https://example.com">x</a>'),
    '<a>x</a>'
  );
  assert.equal(
    sanitizeHtml('<a href="https://example.com" href="javascript:alert(1)">x</a>'),
    '<a href="https://example.com">x</a>'
  );
});
