#!/usr/bin/env node
// 資料の原稿（Markdown のサブセット）から、テンプレートの CSS・スクリプトを使った単一 HTML の資料を描く。
//
// 使い方: node render.mjs <原稿.md> [--out <出力.html>] [--template <template-report.html>] [--no-mermaid] [--browser <実行ファイル>] [--force]
//   --out        出力先。既定は原稿と同じディレクトリの同名 .html
//   --template   テンプレート。既定は create-html-doc-hec/templates/template-report.html
//   --no-mermaid 描画後の Mermaid の検査（ヘッドレスブラウザ）を省く
//   --browser    Mermaid の検査に使うブラウザの実行ファイル
//   --force      原稿の検査に違反があっても描く
//
// 流れ: 原稿の検査（check.mjs。違反があれば描かずに終了コード 1）→ 描画 → Mermaid の検査（mermaid-check.mjs）。
// Mermaid の検査ができない環境では、終了コード 0 のまま「Mermaid 未検査（理由）」を 1 行出す。
//
// 描画が担う規則（原稿には書かない）:
//   - 句点改行: 段落・コールアウトの本文・手順の句点の後に <br> を入れる。表のセル・箇条書き・括弧の中には入れない
//   - 英名添え: 全角括弧の中が英字・数字・記号だけの「（english）」を <span class="en"> で包む
//   - 凡例: Mermaid の classDef 行を読み、標準の名前は決まった色の意味で凡例を組み立てる
//   - 目次・カテゴリ・h2 の印の色・本資料の目的の節・フッターを組み立てる
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, parseSource } from './parse.mjs';
import { checkSource, formatFindings } from './check.mjs';
import { checkMermaid, formatMermaid } from './mermaid-check.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const TEMPLATE_PATH = resolve(HERE, '../../skills/create-html-doc-hec/templates/template-report.html');

/** 標準の classDef の名前と、色の名前・意味 */
export const PALETTE = {
  cIn: { color: '青', meaning: '入力・起点' },
  cRes: { color: '紫', meaning: '参照資産・設定' },
  cProc: { color: '橙', meaning: '処理・主体' },
  cOut: { color: '緑', meaning: '成果物・出力' },
  cChk: { color: '黄', meaning: '検証・チェック' },
  cRisk: { color: '赤', meaning: '課題・リスク・廃止対象' },
};

/** カテゴリ・カードに順に与える色 */
const COLORS = ['--c1', '--c2', '--c3', '--c4'];

/** テキストのエスケープ。引用符は属性値（attr）だけで書き換える */
export const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const attr = (s) => esc(s).replace(/"/g, '&quot;');

/** 画像の記法 ![説明](パス)。説明は空でもよい */
const IMAGE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;

/** 画像だけ（空白区切りで 1 枚以上）の段落か */
export const imageOnly = (text) => /^(\s*!\[[^\]]*\]\([^)\s]+\))+\s*$/.test(text);

/** 文中・表のセルの画像。縮小した見本と説明を出し、クリックで原寸を開く */
const thumb = (alt, src) => `<a class="thumb" href="${attr(src)}"><img src="${attr(src)}" alt="${attr(alt)}" loading="lazy">${alt ? `<span>${esc(alt)}</span>` : ''}</a>`;

/** 画像だけの段落の 1 枚。図として幅いっぱいまで出し、説明をキャプションにする */
const figure = (alt, src) => `<figure class="fig"><a href="${attr(src)}"><img src="${attr(src)}" alt="${attr(alt)}" loading="lazy"></a>${alt ? `<figcaption>${esc(alt)}</figcaption>` : ''}</figure>`;

/** 強調・コード・画像・リンク・英名添えを HTML にする。他の文字はエスケープする */
export function inline(text) {
  const codes = [];
  const images = [];
  let s = text.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
  // 画像は、説明が強調・リンク・英名添えの置き換えを受けないよう、先に取り出して最後に戻す
  s = s.replace(IMAGE, (_, alt, src) => { images.push(thumb(alt, src)); return `\u0001${images.length - 1}\u0001`; });
  s = esc(s);
  s = s.replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => `<a href="${href.replace(/"/g, '&quot;')}">${label}</a>`);
  s = s.replace(/（([A-Za-z][A-Za-z0-9 .,/_+#:-]*)）/g, '<span class="en">（$1）</span>');
  s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => images[i]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
}

/** 画像だけの段落を、図の並びにする */
const renderFigures = (text) => `  <div class="figs">${[...text.matchAll(IMAGE)].map((m) => figure(m[1], m[2])).join('')}</div>`;

const CLOSERS = '」』）)]】"”’';

/** 地の文の句点の後に <br> を入れる。括弧の中・タグの中には入れない。句点の後が閉じタグ・末尾なら入れない */
export function kutenBreaks(html) {
  let out = '';
  let depth = 0;
  let inTag = false;
  for (let i = 0; i < html.length; i += 1) {
    const ch = html[i];
    if (inTag) { out += ch; if (ch === '>') inTag = false; continue; }
    if (ch === '<') { inTag = true; out += ch; continue; }
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    out += ch;
    if (ch !== '。' || depth > 0) continue;
    let j = i + 1;
    while (j < html.length && CLOSERS.includes(html[j])) { out += html[j]; j += 1; }
    i = j - 1;
    const rest = html.slice(j);
    if (rest.trim() && !/^(<br>|<\/)/.test(rest)) out += '<br>';
  }
  return out;
}

const para = (text) => kutenBreaks(inline(text));

function renderList(block) {
  if (block.ordered) {
    const items = block.items.map((it) => {
      const m = /^\*\*(.+?)\*\*\s*(.*)$/.exec(it.text);
      const body = m ? `<b>${inline(m[1])}</b>${para(m[2])}` : para(it.text);
      return `    <li>${body}${children(it)}</li>`;
    });
    return `  <ol class="steps">\n${items.join('\n')}\n  </ol>`;
  }
  return `  <ul>\n${block.items.map((it) => `    <li>${inline(it.text)}${children(it)}</li>`).join('\n')}\n  </ul>`;
}

const children = (it) => (it.children.length ? `\n      <ul>\n${it.children.map((c) => `        <li>${inline(c)}</li>`).join('\n')}\n      </ul>\n    ` : '');

const EVAL = /^\[(ok|mid|ng)\]\s*/;

function renderTable(block) {
  const cell = (tag, text) => {
    const m = EVAL.exec(text);
    return `<${tag}${m ? ` class="${m[1]}"` : ''}>${inline(m ? text.slice(m[0].length) : text)}</${tag}>`;
  };
  const head = `    <thead><tr>${block.header.map((h) => cell('th', h)).join('')}</tr></thead>`;
  const body = block.rows.map((r) => `      <tr>${r.map((c) => cell('td', c)).join('')}</tr>`).join('\n');
  return `  <table class="tbl">\n${head}\n    <tbody>\n${body}\n    </tbody>\n  </table>`;
}

/** classDef 行から { 名前: { fill, stroke } } を取る */
export function classDefs(text) {
  const defs = {};
  for (const m of text.matchAll(/^\s*classDef\s+(\S+)\s+(.+)$/gm)) {
    const fill = /fill:\s*(#[0-9a-fA-F]{3,8})/.exec(m[2]);
    const stroke = /stroke:\s*(#[0-9a-fA-F]{3,8})/.exec(m[2]);
    defs[m[1]] = { fill: fill ? fill[1] : '#fff', stroke: stroke ? stroke[1] : '#888' };
  }
  return defs;
}

/** 凡例の項目。標準の classDef は原稿に無くても並べ、原稿の 凡例: 行があればその意味を使う */
export function legendItems(block) {
  const defs = classDefs(block.text);
  const given = new Map(block.legend.map((e) => [e.key, e.meaning]));
  const items = [];
  for (const [name, def] of Object.entries(defs)) {
    const std = PALETTE[name];
    const meaning = given.get(name) ?? std?.meaning;
    if (!meaning) continue;
    items.push({ swatch: def, label: `${std ? `${std.color} = ` : `${name} = `}${meaning}` });
    given.delete(name);
  }
  for (const [key, meaning] of given) items.push({ swatch: null, label: `${key} = ${meaning}` });
  return items;
}

function renderMermaid(block) {
  const items = legendItems(block);
  const legend = items.length
    ? `    <details class="fold">\n      <summary>凡例</summary>\n      <ul style="list-style:none;padding-left:4px;font-size:13px">\n${items
      .map((it) => `        <li>${it.swatch ? `<span class="sw" style="background:${it.swatch.fill};border:1px solid ${it.swatch.stroke}"></span>` : ''}${inline(it.label)}</li>`)
      .join('\n')}\n      </ul>\n    </details>\n`
    : '';
  const cap = block.caption ? `\n    <div class="cap">${para(block.caption)}</div>` : '';
  return `  <div class="diagram">\n${legend}    <pre class="mermaid">\n${esc(block.text)}\n    </pre>${cap}\n  </div>`;
}

function renderTree(block) {
  const nodes = (items, indent) => items.map((n) => {
    const dir = n.name.endsWith('/');
    const f = `<span class="f">${dir ? `<b>${esc(n.name)}</b>` : esc(n.name)}</span>`;
    const cm = n.comment ? `<span class="cm">${para(n.comment)}</span>` : '';
    const kids = n.children.length ? `\n${indent}  <ul>\n${nodes(n.children, `${indent}    `)}\n${indent}  </ul>\n${indent}` : '';
    return `${indent}<li>${f}${cm}${kids}</li>`;
  }).join('\n');
  return `  <div class="tree" data-label="${attr(block.label)}">\n    <div class="root">${esc(block.root)}</div>\n    <ul>\n${nodes(block.items, '      ')}\n    </ul>\n  </div>`;
}

function renderCards(block) {
  const cards = block.cards.map((c, k) => {
    const rows = c.rows.map((r) => {
      const cls = r.sign === '+' ? ' keep' : r.sign === '-' ? ' hide' : '';
      const parts = r.value.split(/\s*;\s*/).filter(Boolean);
      const v = parts.length > 1 ? `<ul class="mini">${parts.map((p) => `<li>${inline(p)}</li>`).join('')}</ul>` : `<span class="v">${inline(r.value)}</span>`;
      return `      <div class="row${cls}"><span class="lb">${inline(r.label)}</span>${v}</div>`;
    });
    const kind = c.kind ? `<span class="kind">${inline(c.kind)}</span>` : '';
    return `    <div class="ent" style="--a:var(${COLORS[k % COLORS.length]})">\n      <div class="hd"><h4>${inline(c.name)}</h4>${kind}</div>\n${rows.join('\n')}\n    </div>`;
  });
  return `  <div class="egrid">\n${cards.join('\n')}\n  </div>`;
}

function renderCallout(block) {
  const body = block.blocks.map((b, k) => {
    if (b.type === 'paragraph') return `${k > 0 && block.blocks[k - 1].type === 'paragraph' ? '<br>' : ''}${para(b.text)}`;
    return `\n${renderBlock(b, {})}\n  `;
  }).join('');
  return `  <div class="${block.kind}"><b>${inline(block.title)}</b>${body}</div>`;
}

function renderBlock(block, state) {
  switch (block.type) {
    case 'subhd': return `  <h3 class="subhd">${inline(block.text)}</h3>`;
    case 'paragraph': {
      if (imageOnly(block.text)) return renderFigures(block.text);
      const lead = !state.leadDone;
      state.leadDone = true;
      return `  <p${lead ? ' class="lead"' : ''}>${para(block.text)}</p>`;
    }
    case 'list': return renderList(block);
    case 'table': return renderTable(block);
    case 'code': return `  <pre class="code" data-label="${attr(block.label || block.lang || 'コード')}">${esc(block.text)}</pre>`;
    case 'mermaid': return renderMermaid(block);
    case 'callout': return renderCallout(block);
    case 'fold': return `  <details class="fold">\n    <summary>${inline(block.title)}</summary>\n${block.blocks.map((b) => renderBlock(b, { leadDone: true })).join('\n')}\n  </details>`;
    case 'tree': return renderTree(block);
    case 'cards': return renderCards(block);
    default: return '';
  }
}

/** 原稿の構造から <body> の中身（hero から footer まで）を組み立てる */
export function renderBody(doc) {
  const { meta, categories } = doc;
  const kind = KINDS[meta.kind] ?? KINDS.report;
  const groups = categories.map((c, k) => ({ ...c, color: COLORS[k % COLORS.length] }));
  const toc = [
    `    <div class="grp" style="--grp:var(--clean)"><span>はじめに</span></div>`,
    `    <a href="#purpose">本資料の目的</a>`,
    ...groups.flatMap((g) => [
      `    <div class="grp" style="--grp:var(${g.color})"><span>${inline(g.name)}</span></div>`,
      ...g.sections.map((s) => `    <a href="#${attr(s.id)}">${inline(s.title)}</a>`),
    ]),
  ];
  const purpose = [
    `<div class="cat"><span>はじめに</span></div>`,
    ``,
    `<section id="purpose">`,
    `  <h2><span class="ic" style="background:var(--clean)"></span>本資料の目的</h2>`,
    `  <p class="lead">${para(meta.purpose)}</p>`,
    `  <h3 class="subhd">想定読者</h3>`,
    `  <p>${para(meta.readers)}</p>`,
    ...(meta.decision ? [`  <h3 class="subhd">判断事項</h3>`, `  <p>${para(meta.decision)}</p>`] : []),
    `</section>`,
  ];
  const main = groups.flatMap((g) => [
    ``,
    `<div class="cat"><span>${inline(g.name)}</span></div>`,
    ...g.sections.flatMap((s) => {
      const state = { leadDone: false };
      return [
        ``,
        `<section id="${attr(s.id)}">`,
        `  <h2><span class="ic" style="background:var(${g.color})"></span>${inline(s.title)}</h2>`,
        ...s.blocks.map((b) => renderBlock(b, state)),
        `</section>`,
      ];
    }),
  ]);
  const summary = meta.purpose.replace(/。$/, '');
  return [
    ``,
    `<header class="hero">`,
    `  <div class="eyebrow">${esc(kind.eyebrow)}</div>`,
    `  <h1>${inline(meta.title)}</h1>`,
    `</header>`,
    ``,
    `<div class="wrap">`,
    `<div class="layout">`,
    ``,
    `<nav class="toc">`,
    `  <div class="toc-list">`,
    ...toc,
    `  </div>`,
    `</nav>`,
    ``,
    `<main>`,
    ``,
    ...purpose,
    ...main,
    ``,
    `<footer class="foot">`,
    `  ${inline(meta.title)} — ${inline(summary)}。`,
    `</footer>`,
    ``,
  ].join('\n');
}

/** テンプレートの <body> の中身を原稿の描画で置き換え、<title> と種別色を書く */
export function compose(template, doc) {
  const html = template.replace(/\r\n/g, '\n');
  const start = html.indexOf('<body>');
  const end = html.indexOf('</main>');
  if (start < 0 || end < 0) throw new Error('テンプレートに <body> または </main> が無い');
  const kind = KINDS[doc.meta.kind] ?? KINDS.report;
  let head = html.slice(0, start + '<body>'.length).replace(/<title>[^<]*<\/title>/, `<title>${esc(doc.meta.title)}</title>`);
  if (kind.cat) head = head.replace(/header\.hero\{--cat:#[0-9a-fA-F]{3,8};/, `header.hero{--cat:${kind.cat};`);
  return `${head}\n${renderBody(doc)}\n${html.slice(end)}`;
}

function parseArgs(argv) {
  const opts = { mermaid: true, force: false };
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' || a === '--template' || a === '--browser') opts[a.slice(2)] = argv[++i];
    else if (a === '--no-mermaid') opts.mermaid = false;
    else if (a === '--force') opts.force = true;
    else rest.push(a);
  }
  opts.source = rest[0];
  return opts;
}

/** CLI の本体。戻り値は終了コード */
export function run(argv, io = console) {
  const opts = parseArgs(argv);
  if (!opts.source) {
    io.error('usage: node render.mjs <原稿.md> [--out <出力.html>] [--template <template.html>] [--no-mermaid] [--browser <実行ファイル>] [--force]');
    return 2;
  }
  const sourcePath = resolve(opts.source);
  if (!existsSync(sourcePath)) { io.error(`原稿が見つかりません: ${sourcePath}`); return 2; }
  const text = readFileSync(sourcePath, 'utf8');
  const doc = parseSource(text);
  const findings = checkSource(text, doc);
  const lines = formatFindings(findings);
  if (lines.length) io.log(lines.join('\n'));
  if (findings.violations.length && !opts.force) {
    io.log(`❌ 原稿の検査に違反が ${findings.violations.length} 件あります。直してから描きます（--force で描けます）`);
    return 1;
  }
  const templatePath = opts.template ? resolve(opts.template) : TEMPLATE_PATH;
  if (!existsSync(templatePath)) { io.error(`テンプレートが見つかりません: ${templatePath}`); return 2; }
  const outPath = opts.out ? resolve(opts.out) : join(dirname(sourcePath), basename(sourcePath).replace(/\.md$/i, '') + '.html');
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, compose(readFileSync(templatePath, 'utf8'), doc), 'utf8');
  io.log(`📝 描きました: ${outPath}`);
  if (!opts.mermaid) return 0;
  const result = checkMermaid(outPath, { browser: opts.browser });
  io.log(formatMermaid(result));
  return result.status === 'error' ? 1 : 0;
}

// リンク（~/.copilot/scripts 等）越しに起動されると argv[1] はリンクのパス、import.meta.url は実体のパスになるため、実体で比べる
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = run(process.argv.slice(2));
}
