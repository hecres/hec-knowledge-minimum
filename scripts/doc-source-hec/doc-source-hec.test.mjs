import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSource, sentenceCount } from './parse.mjs';
import { checkSource, LIMITS } from './check.mjs';
import { compose, inline, kutenBreaks, legendItems, renderBody, TEMPLATE_PATH } from './render.mjs';
import { checkMermaid, classifyDom, findBrowser, formatMermaid } from './mermaid-check.mjs';

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const RENDER = join(HERE, 'render.mjs');
const CHECK = join(HERE, 'check.mjs');
const MERMAID = join(HERE, 'mermaid-check.mjs');
const TEMPLATE = readFileSync(TEMPLATE_PATH, 'utf8');

function sandbox(t) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'hec-doc-source-test-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const node = (script, ...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

/** 検査を通る原稿 */
const GOOD = `---
title: 原稿の描画の検証
kind: report
purpose: 原稿から描いた資料が、テンプレートの検査を通ることを確かめる。
readers: 描画スクリプトを直す開発者
decision: 原稿の経路を既定にしてよいか
---

# 検証

## 結論

- 原稿の経路は既定にできる
- 句点改行と英名添え（english name）は描画が担う
  - 書き手は原稿に HTML を書かない

## 構成

資料の構成（structure）を図で示す。描画は 1 回で済む。

\`\`\`mermaid
flowchart TD
  A["原稿"] --> B["描画"]
  B --> C["資料"]
  classDef cIn fill:#dce8f5,stroke:#4a7ab0,color:#243447
  classDef cProc fill:#f6e3d7,stroke:#c26a3d,color:#4d2c18
  classDef cX fill:#eee,stroke:#999
  class A cIn
  class B cProc
  class C cX
\`\`\`
図: 原稿から資料までの流れ。検査で止まったら原稿へ戻る
凡例: cX = 出力の資料

:::note 描画は依存を持たない
Node の標準モジュールだけで動く。テンプレートの CSS と JS はそのまま使う（変更しない）。
:::

### 候補の比較

:::cards
### Markdown [採用]
- + 出力の量: 記法が短い
- - 構造の検査: 自前で書く; 文法を限定する
- 直接の修正: できる

### JSON [退ける]
- + 出力の量: 引用符で増える
- - 構造の検査: スキーマで厳密
- 直接の修正: 崩しやすい
:::

| 観点 | Markdown | JSON |
|---|---|---|
| 出力の量 | [ok] 短い | [ng] 増える |
| 直接の修正 | [ok] できる | [mid] 崩しやすい |

1. **原稿を書く** frontmatter と節を書く。図は \`mermaid\` のコードブロックで置く。
2. **描く** render.mjs を実行する。

\`\`\`bash title=描画のコマンド
node scripts/doc-source-hec/render.mjs report-sample.md
\`\`\`

:::tree 原稿と資料の置き場
reports/
- repo/
  - report-sample.md | 原稿
  - report-sample.html | 描いた資料
:::

:::fold 退けた案（2 件）
- JSON の原稿
- HTML の直接の編集
:::
`;

test('parseSource: frontmatter・カテゴリ・節・部品を読む', () => {
  const doc = parseSource(GOOD);
  assert.deepEqual(doc.errors, []);
  assert.equal(doc.meta.title, '原稿の描画の検証');
  assert.equal(doc.categories.length, 1);
  assert.deepEqual(doc.categories[0].sections.map((s) => [s.id, s.title]), [['s1', '結論'], ['s2', '構成']]);
  const blocks = doc.categories[0].sections[1].blocks;
  const mermaid = blocks.find((b) => b.type === 'mermaid');
  assert.equal(mermaid.caption, '原稿から資料までの流れ。検査で止まったら原稿へ戻る');
  assert.deepEqual(mermaid.legend, [{ key: 'cX', meaning: '出力の資料' }]);
  const cards = blocks.find((b) => b.type === 'cards');
  assert.deepEqual(cards.cards.map((c) => [c.name, c.kind]), [['Markdown', '採用'], ['JSON', '退ける']]);
  assert.deepEqual(cards.cards[0].rows.map((r) => [r.sign, r.label]), [['+', '出力の量'], ['-', '構造の検査'], ['', '直接の修正']]);
  const tree = blocks.find((b) => b.type === 'tree');
  assert.equal(tree.root, 'reports/');
  assert.equal(tree.items[0].children[0].comment, '原稿');
  assert.equal(blocks.find((b) => b.type === 'code').label, '描画のコマンド');
});

test('parseSource: 文法の外れを行番号付きで errors に積む', () => {
  const doc = parseSource(['---', 'title: t', 'kind: memo', '---', '## 節', '> 引用', ':::box 題', '本文', ':::', ':::note', 'x', ':::', '#### 深い'].join('\n'));
  const texts = doc.errors.map((e) => `${e.line}:${e.text}`);
  assert.ok(texts.some((t) => t.startsWith('1:kind は')));
  assert.ok(texts.some((t) => t.startsWith('1:frontmatter に purpose')));
  assert.ok(texts.some((t) => t.startsWith('6:引用の記法')));
  assert.ok(texts.some((t) => t.startsWith('7:知らないコンテナ')));
  assert.ok(texts.some((t) => t.startsWith('10::::note に題')));
  assert.ok(texts.some((t) => t.startsWith('13:見出しは')));
});

test('inline: 強調・コード・リンク・英名添えを HTML にし、他はエスケープする', () => {
  assert.equal(inline('**強い** `a<b` [先](x?a=1&b=2) 図（Mermaid） <i>'), '<b>強い</b> <code>a&lt;b</code> <a href="x?a=1&amp;b=2">先</a> 図<span class="en">（Mermaid）</span> &lt;i&gt;');
  assert.equal(inline('識別子（PlayerAvatar）と日本語（補足）'), '識別子<span class="en">（PlayerAvatar）</span>と日本語（補足）');
});

test('inline: 画像は縮小した見本と説明になり、説明は強調・英名添えの置き換えを受けない', () => {
  assert.equal(
    inline('見本 ![A-01 **型**（Scout）](a/b"c.png) と [先](x)'),
    '見本 <a class="thumb" href="a/b&quot;c.png"><img src="a/b&quot;c.png" alt="A-01 **型**（Scout）" loading="lazy"><span>A-01 **型**（Scout）</span></a> と <a href="x">先</a>',
  );
  assert.equal(inline('![](p.png)'), '<a class="thumb" href="p.png"><img src="p.png" alt="" loading="lazy"></a>');
  assert.equal(inline('`![a](p.png)`'), '<code>![a](p.png)</code>');
});

test('renderBody: 画像だけの段落は図の並びになり、表のセルの画像は見本になる。字数は説明だけを数える', () => {
  const src = GOOD.replace('## 結論\n', '## 結論\n\n![雑魚の一覧](assets/zako.png)\n![ボスの一覧](assets/boss.png)\n\n| 敵 | 画像 |\n|---|---|\n| 歩哨機 | ![A-01 スカウト](report-mission-study-eup-resources-assets/a01-scout.png) |\n');
  const doc = parseSource(src);
  const html = renderBody(doc);
  assert.match(html, /<div class="figs"><figure class="fig"><a href="assets\/zako.png"><img src="assets\/zako.png" alt="雑魚の一覧" loading="lazy"><\/a><figcaption>雑魚の一覧<\/figcaption><\/figure><figure class="fig">.*ボスの一覧<\/figcaption><\/figure><\/div>/);
  assert.match(html, /<td><a class="thumb" href="report-mission-study-eup-resources-assets\/a01-scout.png"><img [^>]+><span>A-01 スカウト<\/span><\/a><\/td>/);
  assert.equal(checkSource(src, doc).violations.length, 0);
});

test('kutenBreaks: 句点の後に <br> を入れ、括弧の中・末尾・閉じタグの前には入れない', () => {
  assert.equal(kutenBreaks('あ。い。'), 'あ。<br>い。');
  assert.equal(kutenBreaks('あ（い。う）え。'), 'あ（い。う）え。');
  assert.equal(kutenBreaks('<b>あ。</b>い'), '<b>あ。</b>い');
  assert.equal(kutenBreaks('「あ。」い'), '「あ。」<br>い');
  assert.equal(sentenceCount('あ。い（う。）え'), 2);
});

test('legendItems: 標準の classDef は決まった意味、標準外は原稿の凡例の行', () => {
  const doc = parseSource(GOOD);
  const mermaid = doc.categories[0].sections[1].blocks.find((b) => b.type === 'mermaid');
  const items = legendItems(mermaid);
  assert.deepEqual(items.map((i) => i.label), ['青 = 入力・起点', '橙 = 処理・主体', 'cX = 出力の資料']);
  assert.equal(items[2].swatch.fill, '#eee');
});

test('renderBody: 描画の規則が HTML に現れる', () => {
  const html = renderBody(parseSource(GOOD));
  assert.match(html, /<p class="lead">資料の構成<span class="en">（structure）<\/span>を図で示す。<br>描画は 1 回で済む。<\/p>/);
  assert.match(html, /<li>原稿の経路は既定にできる<\/li>/);
  assert.doesNotMatch(html, /<li>[^<]*。<br>/);
  assert.match(html, /<td class="ok">短い<\/td><td class="ng">増える<\/td>/);
  assert.match(html, /<div class="row keep"><span class="lb">出力の量<\/span><span class="v">記法が短い<\/span><\/div>/);
  assert.match(html, /<div class="row hide"><span class="lb">構造の検査<\/span><ul class="mini"><li>自前で書く<\/li><li>文法を限定する<\/li><\/ul><\/div>/);
  assert.match(html, /<li><b>原稿を書く<\/b>frontmatter と節を書く。<br>図は <code>mermaid<\/code> のコードブロックで置く。<\/li>/);
  assert.match(html, /<span class="sw" style="background:#dce8f5;border:1px solid #4a7ab0"><\/span>青 = 入力・起点/);
  assert.match(html, /<pre class="mermaid">\nflowchart TD\n  A\["原稿"\] --&gt; B\["描画"\]/);
  assert.match(html, /<pre class="code" data-label="描画のコマンド">node scripts/);
  assert.match(html, /<div class="root">reports\/<\/div>/);
  assert.match(html, /<span class="f"><b>repo\/<\/b><\/span>/);
  assert.match(html, /<h3 class="subhd">判断事項<\/h3>\n  <p>原稿の経路を既定にしてよいか<\/p>/);
  assert.match(html, /<a href="#s1">結論<\/a>/);
  assert.match(html, /<footer class="foot">\n  原稿の描画の検証 — 原稿から描いた資料が、テンプレートの検査を通ることを確かめる。\n<\/footer>/);
});

test('compose: 種別が eyebrow・種別色・title を決める', (t) => {
  const dir = sandbox(t);
  const report = compose(TEMPLATE, parseSource(GOOD));
  assert.match(report, /<title>原稿の描画の検証<\/title>/);
  assert.match(report, /<div class="eyebrow">REPORT<\/div>/);
  assert.match(report, /header\.hero\{--cat:#7e5fb0;/);
  assert.doesNotMatch(report, /\{\{/);
  writeFileSync(join(dir, 'report.html'), report);

  const plan = compose(TEMPLATE, parseSource(GOOD.replace('kind: report', 'kind: plan')));
  assert.match(plan, /<div class="eyebrow">IMPLEMENTATION PLAN<\/div>/);
  assert.match(plan, /header\.hero\{--cat:#b04f8f;/);
  writeFileSync(join(dir, 'plan.html'), plan);
});

test('checkSource: 検査を通る原稿は違反も警告も無い', () => {
  const f = checkSource(GOOD);
  assert.deepEqual(f.violations, []);
  assert.deepEqual(f.warnings, []);
});

test('checkSource: 文量と構成の違反を止める', () => {
  const long = '長い文章を書く。'.repeat(110);
  const src = `---
title: t
kind: plan
purpose: p
readers: r
---

## 背景

${long}

## 詳細

${'段落が長い。'.repeat(25)}

- 箇条書きに句点がある。二文目もある。
- ${'あ'.repeat(91)}

| 列 | 値 |
|---|---|
| ${'セ'.repeat(31)} | 短い。 |

:::warn 題が句点で終わる。
本文
:::

:::note ${'題'.repeat(41)}
本文（括弧の中に句点。）がある <b>太字</b>
:::

## 用語定義

- 用語

作成日: 2026-05-12
`;
  const f = checkSource(src);
  const texts = f.violations.map((x) => `${x.line}:${x.text}`);
  const has = (line, re) => assert.ok(texts.some((x) => x.startsWith(`${line}:`) && re.test(x)), `${line} ${re}\n${texts.join('\n')}`);
  has(1, /「変更内容」の節がありません/);
  has(1, /「影響範囲」の節がありません/);
  has(1, /「完了条件」の節がありません/);
  has(8, /2 番目までに結論の節/);
  has(8, new RegExp(`節「背景」の本文が \\d+ 字です（${LIMITS.sectionChars} 字まで`));
  has(10, new RegExp(`段落が \\d+ 字です（${LIMITS.paragraphChars} 字まで`));
  has(14, new RegExp(`段落が \\d+ 字です（${LIMITS.paragraphChars} 字まで`));
  has(16, /箇条書きの項目に句点/);
  has(17, new RegExp(`箇条書きの項目が 91 字です（${LIMITS.itemChars} 字まで`));
  has(21, new RegExp(`表のセルが 31 字です（${LIMITS.cellChars} 字まで`));
  has(21, /表のセルに句点/);
  has(23, /コールアウトの題が句点で終わっています/);
  has(27, new RegExp(`コールアウトの題が 41 字です（${LIMITS.calloutTitleChars} 字まで`));
  has(28, /括弧の中に句点/);
  has(28, /HTML のタグ/);
  has(31, /用語定義の節/);
  has(35, /作成日・更新日らしき日付/);
  assert.ok(f.warnings.some((x) => /Mermaid の図がありません/.test(x.text)));
});

test('checkSource: コードブロック・frontmatter の中の日付と経緯の語、版の番号、quote の原文は検査しない', () => {
  const head = '---\ntitle: 2026-05-12 の版\nkind: work-report\npurpose: p\nreaders: r\ndecision: d\n---\n\n## 要点\n\n- 要点\n\n';
  const src = `${head}版 6000.6.0 を使う。\n\n\`\`\`bash title=履歴\ngit log --since=2026-10-01 # 最終版。ソースで確認\n\`\`\`\n\n:::quote 依頼の原文\n${'原文の一文がここにある。'.repeat(12)}二文目。三文目。\n:::\n`;
  const f = checkSource(src);
  assert.deepEqual(f.violations, []);
  assert.deepEqual(f.warnings.map((x) => x.text), ['Mermaid の図がありません（比較・流れ・構造の節には図を 1 枚置く）']);
});

test('checkSource: work-report は decision が要り、3 段の箇条書きは止まる', () => {
  const noDecision = checkSource('---\ntitle: t\nkind: work-report\npurpose: p\nreaders: r\n---\n\n## 要点\n\n- 要点\n');
  assert.ok(noDecision.violations.some((x) => /decision（読者の判断事項）が要ります/.test(x.text)));
  const deep = parseSource('---\ntitle: t\nkind: report\npurpose: p\nreaders: r\n---\n\n## 要点\n\n- 一\n  - 二\n    - 三\n');
  assert.ok(deep.errors.some((e) => e.line === 12 && /2 段まで/.test(e.text)), JSON.stringify(deep.errors));
  const blank = parseSource('---\ntitle: t\nkind: report\npurpose: p\nreaders: r\n---\n\n## 要点\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\n図: 空行を挟んだ説明\n');
  assert.equal(blank.categories[0].sections[0].blocks[0].caption, '空行を挟んだ説明');
});

test('checkSource: 結論の節の冒頭が 2 段落なら違反、箇条書きなら通る', () => {
  const head = '---\ntitle: t\nkind: report\npurpose: p\nreaders: r\n---\n\n## 要点\n\n';
  const two = checkSource(`${head}一段落。\n\n二段落。\n`);
  assert.ok(two.violations.some((x) => /冒頭は箇条書きか 1 段落/.test(x.text)));
  const one = checkSource(`${head}一段落。\n\n- 要点\n`);
  assert.ok(!one.violations.some((x) => /冒頭は/.test(x.text)));
});

test('checkSource: 警告（節 500 字・3 文のコールアウト・節 15 超・太字・行ラベルの並び・凡例・title・矢印・経緯の語）', () => {
  const sections = Array.from({ length: 16 }, (_, k) => `## 節${k + 1}\n\n本文。\n`).join('\n');
  const src = `---
title: t
kind: report
purpose: p
readers: r
---

## 要点

- 要点

${Array.from({ length: 40 }, () => '要点を述べる文がここにある。').join('\n\n')}

:::note 三文
一。二。三。
:::

**a** **b** **c** **d** **e** **f**

:::cards
### 甲 [a]
- 速さ: 速い
- 量: 多い
### 乙 [b]
- 量: 少ない
- 速さ: 遅い
:::

\`\`\`mermaid
flowchart TD
  subgraph S
  A -> B
  classDef cFoo fill:#fff,stroke:#000
\`\`\`

\`\`\`js
x
\`\`\`

ソースで確認した。

${sections}`;
  const f = checkSource(src);
  const w = f.warnings.map((x) => x.text).join('\n');
  assert.match(w, /節「要点」の本文が \d+ 字です（500 字を超える/);
  assert.match(w, /コールアウトの本文が 3 文/);
  assert.match(w, /太字が 6 箇所/);
  assert.match(w, /行ラベルの並びが揃っていません/);
  assert.match(w, /標準外の classDef「cFoo」に凡例/);
  assert.match(w, /図にキャプション/);
  assert.match(w, /flowchart の矢印は --> で書く/);
  assert.match(w, /subgraph と end の数が合いません/);
  assert.match(w, /コードブロックに title=/);
  assert.match(w, /経緯を示す語/);
  assert.match(w, /節が 17 あります/);
  assert.equal(f.violations.length, 0, f.violations.map((x) => x.text).join('\n'));
});

test('render.mjs: 違反があれば描かずに終了コード 1、--force で描く、--no-mermaid は終了コード 0', (t) => {
  const dir = sandbox(t);
  const bad = join(dir, 'bad.md');
  writeFileSync(bad, GOOD.replace('## 結論', '## 用語定義'));
  const r = node(RENDER, bad, '--no-mermaid');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /❌ 11 行目: 用語定義の節/);
  assert.ok(!existsSync(join(dir, 'bad.html')));
  const forced = node(RENDER, bad, '--no-mermaid', '--force');
  assert.equal(forced.status, 0, forced.stdout + forced.stderr);
  assert.ok(existsSync(join(dir, 'bad.html')));

  const good = join(dir, 'good.md');
  writeFileSync(good, GOOD);
  const g = node(RENDER, good, '--no-mermaid', '--out', join(dir, 'out', 'good.html'));
  assert.equal(g.status, 0, g.stdout + g.stderr);
  assert.match(g.stdout, /📝 描きました/);
  assert.ok(existsSync(join(dir, 'out', 'good.html')));
  const c = node(CHECK, good);
  assert.equal(c.status, 0);
  assert.match(c.stdout, /✅ 原稿の検査: 違反なし（警告 0 件）/);

  for (const script of [RENDER, CHECK, MERMAID]) {
    const missing = node(script, join(dir, 'missing-file'));
    assert.equal(missing.status, 2, script);
    assert.match(missing.stderr, /が見つかりません: /);
  }
});

test('classifyDom: 処理済みの印とエラーの印で 通過・構文エラー・未検査 を分ける', () => {
  const pre = (attrs, body) => `<div class="diagram"><pre class="mermaid"${attrs}>${body}</pre><div class="cap">図の説明</div></div>`;
  const ok = pre(' data-processed="true"', '<svg aria-roledescription="flowchart-v2"></svg>');
  const err = pre(' data-processed="true"', '<svg aria-roledescription="error"></svg>');
  const raw = pre('', 'flowchart TD\n A --> B');
  assert.equal(classifyDom(ok + ok).status, 'ok');
  assert.equal(classifyDom(ok + err).status, 'error');
  assert.match(formatMermaid(classifyDom(ok + err)), /❌ Mermaid: 構文エラー — 図 2（図の説明）/);
  assert.equal(classifyDom(ok + raw).status, 'unchecked');
  assert.match(formatMermaid(classifyDom(raw)), /⚠ Mermaid 未検査（図が描かれなかった/);
  assert.equal(classifyDom('<p>no diagram</p>').status, 'none');
});

test('checkMermaid: ブラウザが無い・起動できないときは未検査（終了コード 0）', (t) => {
  const dir = sandbox(t);
  const html = join(dir, 'doc.html');
  writeFileSync(html, compose(TEMPLATE, parseSource(GOOD)));
  const missing = checkMermaid(html, { env: { HEC_DOC_BROWSER: join(dir, 'no-browser.exe') } });
  assert.equal(missing.status, 'unchecked');
  assert.match(missing.reason, /ブラウザ（Edge・Chrome）が見つからない/);
  const r = node(MERMAID, html, '--browser', join(dir, 'no-browser.exe'));
  assert.equal(r.status, 0);
  assert.match(r.stdout, /⚠ Mermaid 未検査（ブラウザを起動できない/);
  writeFileSync(join(dir, 'none.html'), '<html><body><p>図なし</p></body></html>');
  const none = checkMermaid(join(dir, 'none.html'), {});
  assert.equal(none.status, 'none');
  assert.equal(formatMermaid(none), 'Mermaid: 図なし');
});

test('checkMermaid: この PC のブラウザで、壊れた図は構文エラー（接続できない環境では未検査）', { skip: !findBrowser() && 'ブラウザが無い' }, (t) => {
  const dir = sandbox(t);
  const broken = GOOD.replace('  B --> C["資料"]', '  subgraph S\n  B --> C["資料"]');
  const html = join(dir, 'broken.html');
  writeFileSync(html, compose(TEMPLATE, parseSource(broken)));
  const r = checkMermaid(html, {});
  assert.ok(['error', 'unchecked'].includes(r.status), JSON.stringify(r));
  if (r.status === 'error') assert.deepEqual(r.diagrams.map((d) => d.error), [true]);
});

test('parseSource: kind review は eyebrow REVIEW になり、frontmatter の空行は読み飛ばす', () => {
  const doc = parseSource('---\ntitle: t\nkind: review\n\npurpose: p\nreaders: r\ndecision: d\n---\n\n## 要点\n\n- 要点\n');
  assert.deepEqual(doc.errors, []);
  assert.equal(doc.meta.kind, 'review');
  assert.match(compose(TEMPLATE, doc), /<div class="eyebrow">REVIEW<\/div>/);
  const noDecision = checkSource('---\ntitle: t\nkind: review\npurpose: p\nreaders: r\n---\n\n## 要点\n\n- 要点\n');
  assert.ok(noDecision.violations.some((x) => x.text.includes('decision')));
});

test('renderBody: 図のキャプションとツリーの説明も句点で改行する', () => {
  const src = ["---","title: t","kind: report","purpose: p","readers: r","---","","## 要点","","- 要点","","```mermaid","flowchart TD","  A --> B","```","図: 一文目。二文目","",":::tree 構成","root/","- a.md | 一文目。二文目",":::",""].join(String.fromCharCode(10));
  const html = renderBody(parseSource(src));
  assert.ok(html.includes('<div class="cap">一文目。<br>二文目</div>'), 'caption');
  assert.ok(html.includes('<span class="cm">一文目。<br>二文目</span>'), 'tree comment');
});
