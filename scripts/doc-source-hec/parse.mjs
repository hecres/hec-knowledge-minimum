// 資料の原稿（Markdown のサブセット）を読み、資料の構造にする。
//
// 原稿の文法は create-html-doc-hec/references/doc-source-writing.md に定める。本ファイルはその文法だけを受け付け、
// 外れた記法は errors に行番号付きで積む（描画はしない。検査がそのまま報告する）。
//
// 構造:
//   { meta, categories: [{ name, sections: [{ id, title, line, blocks }] }], errors: [{ line, text }] }
//   blocks の型は readBlock() を参照

/** frontmatter で受け付ける項目。title・kind・purpose・readers は必須 */
export const META_KEYS = ['title', 'kind', 'purpose', 'readers', 'decision'];

/** 資料の種別と、hero・必須の節・判断事項の要否の決め方。cat が null の種別はテンプレートの種別色のまま */
export const KINDS = {
  report: { eyebrow: 'REPORT', cat: null, required: [], decision: false },
  plan: { eyebrow: 'IMPLEMENTATION PLAN', cat: '#b04f8f', required: ['変更内容', '影響範囲', '完了条件'], decision: true },
  'work-report': { eyebrow: 'WORK REPORT', cat: null, required: [], decision: true },
  review: { eyebrow: 'REVIEW', cat: null, required: [], decision: true },
};

/** コールアウトのコンテナ名 */
export const CALLOUTS = new Set(['note', 'warn', 'aside', 'quote']);

/** 原稿の全文を読む */
export function parseSource(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const errors = [];
  const { meta, next } = readFrontmatter(lines, errors);
  const categories = [];
  let category = null;
  let section = null;
  let i = next;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) { i += 1; continue; }
    let m;
    if ((m = /^# (.+)$/.exec(line))) {
      category = { name: m[1].trim(), sections: [] };
      categories.push(category);
      section = null;
      i += 1;
      continue;
    }
    if ((m = /^## (.+)$/.exec(line))) {
      if (!category) { category = { name: '本文', sections: [] }; categories.push(category); }
      const head = /^(.*?)\s*\{#([A-Za-z][\w-]*)\}\s*$/.exec(m[1]);
      const count = categories.reduce((n, c) => n + c.sections.length, 0) + 1;
      section = { id: head ? head[2] : `s${count}`, title: (head ? head[1] : m[1]).trim(), line: i + 1, blocks: [] };
      category.sections.push(section);
      i += 1;
      continue;
    }
    if (!section) {
      errors.push({ line: i + 1, text: '節（## 見出し）の前に本文があります' });
      i += 1;
      continue;
    }
    const r = readBlock(lines, i, errors, { cards: false, base: 0 });
    if (r.block) section.blocks.push(r.block);
    i = r.next;
  }
  return { meta, categories, errors };
}

function readFrontmatter(lines, errors) {
  const meta = {};
  if (lines[0] !== '---') {
    errors.push({ line: 1, text: 'frontmatter（--- で囲んだ title・kind・purpose・readers）がありません' });
    return { meta, next: 0 };
  }
  let i = 1;
  for (; i < lines.length && lines[i] !== '---'; i += 1) {
    if (lines[i].trim() === '') continue;
    const m = /^([a-z-]+):\s*(.*)$/.exec(lines[i]);
    if (!m) { errors.push({ line: i + 1, text: `frontmatter の行が「名前: 値」の形ではありません — 「${lines[i]}」` }); continue; }
    if (!META_KEYS.includes(m[1])) { errors.push({ line: i + 1, text: `frontmatter に無い項目です — 「${m[1]}」（使えるのは ${META_KEYS.join('・')}）` }); continue; }
    meta[m[1]] = m[2].trim();
  }
  if (i >= lines.length) errors.push({ line: 1, text: 'frontmatter が --- で閉じられていません' });
  for (const key of ['title', 'kind', 'purpose', 'readers']) {
    if (!meta[key]) errors.push({ line: 1, text: `frontmatter に ${key} がありません` });
  }
  if (meta.kind && !KINDS[meta.kind]) errors.push({ line: 1, text: `kind は ${Object.keys(KINDS).join('・')} のいずれかにする — 「${meta.kind}」` });
  return { meta, next: Math.min(i + 1, lines.length) };
}

/**
 * 行 i から 1 ブロックを読む。返り値は { block, next }。
 * ctx.base はコンテナの中を読むときの行番号の下駄（原稿の行番号 = base + i + 1）、ctx.cards は cards の中か。
 * ブロックの型:
 *   subhd { text } / paragraph { text } / list { ordered, items: [{ text, children: [text] }] }
 *   table { header, rows } / code { lang, label, text } / mermaid { text, caption, legend: [{ key, meaning }] }
 *   callout { kind, title, blocks } / fold { title, blocks } / tree { label, root, items }
 *   cards { cards: [{ name, kind, rows: [{ sign, label, value }] }] } / card（cards の中だけ）
 */
function readBlock(lines, i, errors, ctx) {
  const line = lines[i];
  const at = ctx.base + i + 1;
  let m;
  if ((m = /^### (.+)$/.exec(line))) {
    if (ctx.cards) {
      const h = /^(.*?)\s*\[([^\]]+)\]\s*$/.exec(m[1]);
      return { block: { type: 'card', name: (h ? h[1] : m[1]).trim(), kind: h ? h[2].trim() : '', rows: [], line: at }, next: i + 1 };
    }
    return { block: { type: 'subhd', text: m[1].trim(), line: at }, next: i + 1 };
  }
  if (/^#{1,2} /.test(line) || /^#{4,} /.test(line)) {
    errors.push({ line: at, text: ctx.cards ? 'cards の中に置けるのは ### と箇条書きだけです' : '見出しは # ・## ・### の 3 段だけです' });
    return { block: null, next: i + 1 };
  }
  if ((m = /^:::([a-z]+)(?:\s+(.*))?$/.exec(line))) return readContainer(lines, i, m[1], (m[2] || '').trim(), errors, ctx);
  if (line === ':::') {
    errors.push({ line: at, text: '対応する開始の無い ::: があります' });
    return { block: null, next: i + 1 };
  }
  if ((m = /^```([^\s`]*)(?:\s+(.*))?$/.exec(line))) return readFence(lines, i, m[1], (m[2] || '').trim(), errors, ctx);
  if (/^\|/.test(line)) return readTable(lines, i, errors, ctx);
  if (/^(-|\d+\.) /.test(line)) return readList(lines, i, errors, ctx);
  if (/^\s+(-|\d+\.) /.test(line)) {
    errors.push({ line: at, text: '箇条書きの子項目の前に親の項目がありません' });
    return { block: null, next: i + 1 };
  }
  if (/^>/.test(line)) {
    errors.push({ line: at, text: '引用の記法（>）は使いません。:::quote 題 を使います' });
    return { block: null, next: i + 1 };
  }
  // 段落。空行・他のブロックの開始まで続く
  const buf = [line.trim()];
  let j = i + 1;
  while (j < lines.length && !/^\s*$/.test(lines[j]) && !/^(#{1,6} |:::|```|\||- |\d+\. |>)/.test(lines[j])) { buf.push(lines[j].trim()); j += 1; }
  return { block: { type: 'paragraph', text: buf.join(''), line: at }, next: j };
}

function readContainer(lines, i, name, title, errors, ctx) {
  const at = ctx.base + i + 1;
  let j = i + 1;
  const body = [];
  while (j < lines.length && lines[j] !== ':::') {
    if (/^:::[a-z]+/.test(lines[j])) errors.push({ line: ctx.base + j + 1, text: 'コンテナ（:::）の中にコンテナは置けません' });
    body.push(lines[j]);
    j += 1;
  }
  if (j >= lines.length) errors.push({ line: at, text: `:::${name} が ::: で閉じられていません` });
  const next = Math.min(j + 1, lines.length);
  // 中の行 k は原稿の行 at + k + 1 にある
  const inner = (cards) => {
    const blocks = [];
    let k = 0;
    while (k < body.length) {
      if (/^\s*$/.test(body[k])) { k += 1; continue; }
      const r = readBlock(body, k, errors, { cards, base: at });
      if (r.block) blocks.push(r.block);
      k = r.next;
    }
    return blocks;
  };
  if (CALLOUTS.has(name)) {
    if (!title) errors.push({ line: at, text: `:::${name} に題がありません（1 行目に言い切りの題を置く）` });
    return { block: { type: 'callout', kind: name, title, blocks: inner(false), line: at }, next };
  }
  if (name === 'fold') {
    if (!title) errors.push({ line: at, text: ':::fold に題がありません' });
    return { block: { type: 'fold', title, blocks: inner(false), line: at }, next };
  }
  if (name === 'tree') return { block: readTree(body, at, title, errors), next };
  if (name === 'cards') {
    const cards = [];
    for (const b of inner(true)) {
      if (b.type === 'card') { cards.push(b); continue; }
      if (b.type === 'list' && !b.ordered && cards.length) {
        for (const it of b.items) {
          const r = /^([+-] )?([^:：]+)[:：]\s*(.*)$/.exec(it.text);
          if (!r) { errors.push({ line: it.line, text: `cards の行は「- ラベル: 値」の形にする — 「${it.text}」` }); continue; }
          cards[cards.length - 1].rows.push({ sign: r[1] ? r[1][0] : '', label: r[2].trim(), value: r[3].trim(), line: it.line });
        }
        continue;
      }
      errors.push({ line: b.line, text: 'cards の中に置けるのは ### 名前 [種別] と箇条書きだけです' });
    }
    if (!cards.length) errors.push({ line: at, text: ':::cards にカード（### 名前 [種別]）がありません' });
    return { block: { type: 'cards', cards, line: at }, next };
  }
  errors.push({ line: at, text: `知らないコンテナです — 「:::${name}」（note・warn・aside・quote・cards・fold・tree）` });
  return { block: null, next };
}

function readTree(body, at, label, errors) {
  if (!label) errors.push({ line: at, text: ':::tree に題（何の図か）がありません' });
  const items = [];
  const stack = [{ depth: -1, children: items }];
  let root = '';
  body.forEach((raw, k) => {
    if (/^\s*$/.test(raw)) return;
    const m = /^(\s*)- (.*)$/.exec(raw);
    if (!m) {
      if (root) errors.push({ line: at + k + 1, text: 'tree の根は 1 行だけです（項目は - で書く）' });
      root = raw.trim();
      return;
    }
    const depth = m[1].replace(/\t/g, '  ').length;
    const [name, comment = ''] = m[2].split(/\s\|\s/, 2);
    const node = { name: name.trim(), comment: comment.trim(), children: [] };
    while (stack.length > 1 && stack[stack.length - 1].depth >= depth) stack.pop();
    stack[stack.length - 1].children.push(node);
    stack.push({ depth, children: node.children });
  });
  if (!root) errors.push({ line: at, text: 'tree の根（最初の行。末尾に / を付ける）がありません' });
  return { type: 'tree', label, root, items, line: at };
}

function readFence(lines, i, lang, attrs, errors, ctx) {
  const at = ctx.base + i + 1;
  let j = i + 1;
  const buf = [];
  while (j < lines.length && !/^```\s*$/.test(lines[j])) { buf.push(lines[j]); j += 1; }
  if (j >= lines.length) errors.push({ line: at, text: 'コードブロック（```）が閉じられていません' });
  let next = Math.min(j + 1, lines.length);
  if (lang === 'mermaid') {
    let caption = '';
    const legend = [];
    // 図: ・凡例: の行は、空行を挟んでもよい
    while (next < lines.length) {
      let m;
      if (/^\s*$/.test(lines[next])) { next += 1; continue; }
      if ((m = /^図[:：]\s*(.*)$/.exec(lines[next]))) caption = m[1].trim();
      else if ((m = /^凡例[:：]\s*(.*)$/.exec(lines[next]))) {
        const e = /^(\S+)\s*=\s*(.+)$/.exec(m[1].trim());
        if (e) legend.push({ key: e[1], meaning: e[2].trim() });
        else errors.push({ line: ctx.base + next + 1, text: `凡例の行は「凡例: <classDef 名> = <意味>」の形にする — 「${lines[next]}」` });
      } else break;
      next += 1;
    }
    return { block: { type: 'mermaid', text: buf.join('\n'), caption, legend, line: at }, next };
  }
  const t = /(?:^|\s)title=(?:"([^"]*)"|(\S+))/.exec(attrs);
  return { block: { type: 'code', lang, label: t ? (t[1] ?? t[2]) : '', text: buf.join('\n'), line: at }, next };
}

function readTable(lines, i, errors, ctx) {
  const at = ctx.base + i + 1;
  const rows = [];
  let j = i;
  while (j < lines.length && /^\|/.test(lines[j])) {
    rows.push(lines[j].trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    j += 1;
  }
  if (rows.length < 2 || !rows[1].every((c) => /^:?-{3,}:?$/.test(c))) {
    errors.push({ line: at, text: '表は 1 行目に列名、2 行目に |---|---| を置く' });
    return { block: null, next: j };
  }
  const header = rows[0];
  const body = rows.slice(2);
  body.forEach((r, k) => { if (r.length !== header.length) errors.push({ line: at + 2 + k, text: `表の列の数が列名の数（${header.length}）と違います` }); });
  return { block: { type: 'table', header, rows: body, line: at }, next: j };
}

function readList(lines, i, errors, ctx) {
  const at = ctx.base + i + 1;
  const ordered = /^\d+\. /.test(lines[i]);
  const items = [];
  let childIndent = 0;
  let j = i;
  while (j < lines.length) {
    let m;
    if ((m = /^(-|\d+\.) (.*)$/.exec(lines[j]))) {
      if ((m[1] === '-') === ordered) errors.push({ line: ctx.base + j + 1, text: '箇条書きと番号付きを続けて書かない（間に空行を置く）' });
      items.push({ text: m[2].trim(), children: [], line: ctx.base + j + 1 });
    } else if ((m = /^(\s+)(-|\d+\.) (.*)$/.exec(lines[j]))) {
      if (!items.length) break;
      if (ctx.cards) errors.push({ line: ctx.base + j + 1, text: 'cards の行に子項目は置けません（値を ; で区切る）' });
      const indent = m[1].replace(/\t/g, '  ').length;
      if (!childIndent) childIndent = indent;
      if (indent > childIndent) errors.push({ line: ctx.base + j + 1, text: '箇条書きは 2 段までです（3 段目は親の項目を分けるか、表・カードにする）' });
      items[items.length - 1].children.push(m[3].trim());
    } else break;
    j += 1;
  }
  return { block: { type: 'list', ordered, items, line: at }, next: j };
}

/** 強調・コード・画像・リンクの記法を外した、字数を数えるための本文。画像は説明だけを数える */
export function plainText(text) {
  return text
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1');
}

/** 字数（コードポイント） */
export const length = (text) => [...plainText(text)].length;

/** 文の数。括弧の中の句点は数えない */
export function sentenceCount(text) {
  let depth = 0;
  let count = 0;
  let tail = false;
  for (const ch of plainText(text)) {
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === '。' && depth === 0) { count += 1; tail = false; continue; }
    if (!/\s/.test(ch)) tail = true;
  }
  return count + (tail ? 1 : 0);
}

/** ブロックの列を、入れ子（コールアウト・折りたたみの中）まで開いて順に返す */
export function* walk(blocks) {
  for (const b of blocks) {
    yield b;
    if (b.blocks) yield* walk(b.blocks);
  }
}
