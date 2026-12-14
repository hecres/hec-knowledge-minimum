#!/usr/bin/env node
// 資料の原稿（Markdown のサブセット）を、描く前に検査する。
//
// 使い方: node check.mjs <原稿.md>
// 出力: 違反（❌）と警告（⚠）を行番号付きで並べる。違反があれば終了コード 1。
//
// 違反（描かない）: 文法の誤り、節の本文 800 字超、段落 120 字超、箇条書きの項目の句点・90 字超、表のセルの句点・30 字超、
//   コールアウトの題が句点で終わる・40 字超、2 番目までに結論の節が無い、用語定義の節、括弧の中の句点、生の HTML、
//   作成日・更新日らしき日付、種別（kind）が求める節の欠け
// 警告（描く）: 節の本文 500 字超、1 文 80 字超、コールアウトの本文 3 文以上、節が 15 を超える、Mermaid の図が 0 枚、
//   1 節の太字が 5 を超える、同じ cards 群で行ラベルの並びが違う、凡例の無い標準外の classDef、キャプションの無い図、
//   title の無いコードブロック、日付、経緯の語、Mermaid の矢印・subgraph の誤り
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, length, parseSource, plainText, sentenceCount } from './parse.mjs';

/** 文量の上限 */
export const LIMITS = {
  sectionChars: 800,
  sectionWarnChars: 500,
  paragraphChars: 120,
  sentenceWarnChars: 80,
  itemChars: 90,
  cellChars: 30,
  calloutTitleChars: 40,
  calloutWarnSentences: 3,
  sectionsWarn: 15,
  boldWarn: 5,
};

/** 標準の classDef の名前 */
const STANDARD_CLASSDEFS = new Set(['cIn', 'cRes', 'cProc', 'cOut', 'cChk', 'cRisk']);

/** 結論を先に出す節と見なす見出しの語 */
const CONCLUSION_WORDS = /結論|要点|推奨|まとめ|概要|結果|方針/;

/** 日付（check-report-text-hec.mjs の 2 と同じ形。年は 19xx・20xx に限り、版の番号（6000.6.0 等）を拾わない） */
const DATE_PATTERNS = [/\b(?:19|20)\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/, /(?:19|20)\d{2}年\s?\d{1,2}月(\s?\d{1,2}日)?/, /\b(?:19|20)\d{6}-\d{6}\b/];
const DATE_META_WORDS = /(作成|更新|生成|出力|発行|時点|現在|最終|版|日時)/;

/** 経緯の語（check-report-text-hec.mjs の 4 と同じ） */
const HISTORY_WORDS = ['ソースで確認', '実機では未実行', '実機では未検証', '作成時の環境'];

/** 括弧の中に句点があるか */
function kutenInParens(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === '（' || ch === '(') depth += 1;
    else if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === '。' && depth > 0) return true;
  }
  return false;
}

/** 1 文の字数の最大 */
function longestSentence(text) {
  return Math.max(0, ...plainText(text).split(/。/).map((s) => [...s].length));
}

/** 文中の生の HTML（コードの記法の外にあるタグ） */
const rawHtml = (text) => /<\/?[A-Za-z][^>]*>/.test(text.replace(/`[^`]+`/g, ''));
const RAW_HTML_HINT = '（原稿の記法だけを使う。タグはそのまま文字として出る。<名前> のような置き字はコードの記法 `<名前>` で書く）';

/** 節の中のブロックを入れ子まで開いて返す。quote（原文の転記）の中は開かない */
function* blocksOf(blocks) {
  for (const b of blocks) {
    yield b;
    if (b.blocks && !(b.type === 'callout' && b.kind === 'quote')) yield* blocksOf(b.blocks);
  }
}

/**
 * 原稿を検査する。doc は parseSource(text) の結果（省けば読む）。
 * 返り値: { violations: [{ line, text }], warnings: [{ line, text }] }
 */
export function checkSource(text, doc = parseSource(text)) {
  const violations = [...doc.errors];
  const warnings = [];
  const v = (line, t) => violations.push({ line, text: t });
  const w = (line, t) => warnings.push({ line, text: t });
  const L = LIMITS;

  // 段落・手順の項目に共通の検査
  const prose = (line, t, what) => {
    if (length(t) > L.paragraphChars) v(line, `${what}が ${length(t)} 字です（${L.paragraphChars} 字まで。文を分けるか、箇条書き・表へ移す）`);
    if (longestSentence(t) > L.sentenceWarnChars) w(line, `${what}に ${longestSentence(t)} 字の文があります（${L.sentenceWarnChars} 字を超える文は 2 文に分ける）`);
    if (kutenInParens(t)) v(line, `${what}の括弧の中に句点があります（括弧の中は句点の無い語句にする）`);
    if (rawHtml(t)) v(line, `${what}に HTML のタグがあります${RAW_HTML_HINT}`);
  };
  const shortText = (line, t, what, max) => {
    if (/。/.test(plainText(t))) v(line, `${what}に句点があります（句点の無い言い切りにする）`);
    if (length(t) > max) v(line, `${what}が ${length(t)} 字です（${max} 字まで）`);
    if (rawHtml(t)) v(line, `${what}に HTML のタグがあります${RAW_HTML_HINT}`);
  };

  const sections = doc.categories.flatMap((c) => c.sections);
  const kind = KINDS[doc.meta.kind];
  if (kind) {
    for (const name of kind.required) {
      if (!sections.some((s) => s.title.includes(name))) v(1, `kind: ${doc.meta.kind} の資料に「${name}」の節がありません`);
    }
    if (kind.decision && !doc.meta.decision) v(1, `kind: ${doc.meta.kind} の資料は frontmatter に decision（読者の判断事項）が要ります`);
  }
  if (sections.length > L.sectionsWarn) w(sections[L.sectionsWarn].line, `節が ${sections.length} あります（${L.sectionsWarn} を超える。節を束ねるか資料を分ける）`);

  // 結論の先出し: 2 番目までに結論の節があり、その冒頭が箇条書きか 1 段落
  const lead = sections.slice(0, 2).find((s) => CONCLUSION_WORDS.test(s.title));
  if (sections.length && !lead) v(sections[0].line, '2 番目までに結論の節（見出しに 結論・要点・推奨・まとめ・概要・結果・方針 のいずれかを含む）がありません');
  if (lead) {
    const [first, second] = lead.blocks;
    const ok = first && (first.type === 'list' || first.type === 'cards' || (first.type === 'paragraph' && (!second || second.type !== 'paragraph')));
    if (!ok) v(lead.line, `「${lead.title}」の冒頭は箇条書きか 1 段落にする（結論を先に出す）`);
  }

  let diagrams = 0;
  for (const s of sections) {
    if (/用語定義|用語集/.test(s.title)) v(s.line, `用語定義の節「${s.title}」があります（未知の専門語は初出の文中で補足する）`);
    let chars = 0;
    let bold = 0;
    for (const b of blocksOf(s.blocks)) {
      const count = (t) => { chars += length(t); bold += (t.match(/\*\*/g) || []).length / 2; };
      switch (b.type) {
        case 'paragraph':
          count(b.text);
          prose(b.line, b.text, '段落');
          break;
        case 'subhd':
          shortText(b.line, b.text, '小見出し', L.itemChars);
          break;
        case 'list':
          b.items.forEach((it, k) => {
            count(it.text);
            it.children.forEach((c) => count(c));
            if (b.ordered) prose(it.line, it.text, '手順の項目');
            else {
              shortText(it.line, it.text, '箇条書きの項目', L.itemChars);
              it.children.forEach((c) => shortText(it.line + 1 + k, c, '箇条書きの子項目', L.itemChars));
            }
          });
          break;
        case 'table':
          [b.header, ...b.rows].forEach((row, r) => row.forEach((c) => shortText(b.line + (r === 0 ? 0 : r + 1), c.replace(/^\[(ok|mid|ng)\]\s*/, ''), '表のセル', L.cellChars)));
          break;
        case 'callout': {
          count(b.title);
          if (/。$/.test(b.title)) v(b.line, `コールアウトの題が句点で終わっています（件名のような言い切りにする） — 「${b.title}」`);
          if (length(b.title) > L.calloutTitleChars) v(b.line, `コールアウトの題が ${length(b.title)} 字です（${L.calloutTitleChars} 字まで）`);
          if (b.kind === 'quote') {
            // 原文の転記。文量の検査はせず、字数だけ節に数える
            for (const x of b.blocks) if (x.type === 'paragraph') count(x.text);
            break;
          }
          const sentences = b.blocks.filter((x) => x.type === 'paragraph').reduce((n, x) => n + sentenceCount(x.text), 0);
          if (sentences >= L.calloutWarnSentences) w(b.line, `コールアウトの本文が ${sentences} 文あります（要点は 1〜2 文にし、詳細は地の文へ）`);
          break;
        }
        case 'cards': {
          const order = b.cards.map((c) => c.rows.map((r) => r.label).join('|'));
          if (new Set(order).size > 1) w(b.line, 'カードの行ラベルの並びが揃っていません（同じカード群は同じ行構成にして比べられるようにする）');
          for (const c of b.cards) {
            count(c.name);
            for (const r of c.rows) {
              count(r.label); count(r.value);
              r.value.split(/\s*;\s*/).forEach((p) => shortText(r.line, p, 'カードの行の値', L.itemChars));
            }
          }
          break;
        }
        case 'mermaid': {
          diagrams += 1;
          if (!b.caption) w(b.line, '図にキャプション（図: 説明）がありません');
          const defs = [...b.text.matchAll(/^\s*classDef\s+(\S+)/gm)].map((m) => m[1]);
          const given = new Set(b.legend.map((e) => e.key));
          for (const d of defs) if (!STANDARD_CLASSDEFS.has(d) && !given.has(d)) w(b.line, `標準外の classDef「${d}」に凡例（凡例: ${d} = 意味）がありません`);
          lintMermaid(b, w);
          break;
        }
        case 'code':
          if (!b.label) w(b.line, 'コードブロックに title=（何のコードか。ファイルならパス、コマンドなら実行するシェル）がありません');
          break;
        case 'fold':
          count(b.title);
          break;
        case 'tree':
          break;
        default:
          break;
      }
    }
    if (chars > L.sectionChars) v(s.line, `節「${s.title}」の本文が ${chars} 字です（${L.sectionChars} 字まで。節を分けるか、表・図へ移す）`);
    else if (chars > L.sectionWarnChars) w(s.line, `節「${s.title}」の本文が ${chars} 字です（${L.sectionWarnChars} 字を超える。要点を箇条書き・図にまとめる）`);
    if (bold > L.boldWarn) w(s.line, `節「${s.title}」の太字が ${bold} 箇所あります（要点は構造で示し、太字に頼らない）`);
  }
  if (sections.length && diagrams === 0) w(sections[0].line, 'Mermaid の図がありません（比較・流れ・構造の節には図を 1 枚置く）');

  // 行の検査: 日付・経緯の語。frontmatter とコードブロック（```）の中は見ない
  let inFence = false;
  let inFront = false;
  text.replace(/\r\n/g, '\n').split('\n').forEach((line, i) => {
    if (i === 0 && line === '---') { inFront = true; return; }
    if (inFront) { if (line === '---') inFront = false; return; }
    if (/^```/.test(line)) { inFence = !inFence; return; }
    if (inFence) return;
    for (const p of DATE_PATTERNS) {
      const m = line.match(p);
      if (!m) continue;
      if (DATE_META_WORDS.test(line)) v(i + 1, `作成日・更新日らしき日付があります — 「${m[0]}」（鮮度の管理は Git が担う。資料に載せない）`);
      else w(i + 1, `日付があります — 「${m[0]}」（内容としての日付なら残してよい。作成日・更新日なら削る）`);
      break;
    }
    for (const word of HISTORY_WORDS) {
      if (line.includes(word)) w(i + 1, `確認の手段・経緯を示す語があります（確かめた事項は事実として、確かめていない事項は「未確認（要確認）：」として書く） — 「${word}」`);
    }
  });

  const byLine = (a, b) => a.line - b.line;
  return { violations: violations.sort(byLine), warnings: warnings.sort(byLine) };
}

/** Mermaid の、機械で確かに分かる誤りだけを警告にする（全体の検査は描いた後にブラウザで行う） */
function lintMermaid(block, w) {
  const lines = block.text.split('\n');
  const type = (lines.find((l) => l.trim()) || '').trim();
  if (/^(flowchart|graph)\b/.test(type)) {
    let open = 0;
    lines.forEach((l, k) => {
      const t = l.trim();
      if (/^subgraph\b/.test(t)) open += 1;
      else if (/^end\b/.test(t)) open -= 1;
      if (/(^|[^-])->(?!>)/.test(t) && !/-->/.test(t)) w(block.line + 1 + k, `flowchart の矢印は --> で書く — 「${t}」`);
    });
    if (open !== 0) w(block.line, `subgraph と end の数が合いません（subgraph ${open > 0 ? 'が閉じていない' : 'より end が多い'}）`);
  }
  if (/^stateDiagram/.test(type)) {
    lines.forEach((l, k) => { if (/(^|[^-])->(?!>)/.test(l) && !/-->/.test(l)) w(block.line + 1 + k, `stateDiagram の遷移は --> で書く — 「${l.trim()}」`); });
  }
}

/** 違反・警告を CLI の行にする */
export function formatFindings({ violations, warnings }) {
  return [
    ...violations.map((f) => `❌ ${f.line} 行目: ${f.text}`),
    ...warnings.map((f) => `⚠ ${f.line} 行目: ${f.text}`),
  ];
}

// リンク（~/.copilot/scripts 等）越しに起動されると argv[1] はリンクのパス、import.meta.url は実体のパスになるため、実体で比べる
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const file = process.argv[2];
  if (!file) { console.error('usage: node check.mjs <原稿.md>'); process.exit(2); }
  if (!existsSync(resolve(file))) { console.error(`原稿が見つかりません: ${resolve(file)}`); process.exit(2); }
  const text = readFileSync(resolve(file), 'utf8');
  const findings = checkSource(text);
  const lines = formatFindings(findings);
  if (lines.length) console.log(lines.join('\n'));
  if (findings.violations.length) {
    console.log(`❌ 原稿の検査: 違反 ${findings.violations.length} 件・警告 ${findings.warnings.length} 件`);
    process.exitCode = 1;
  } else {
    console.log(`✅ 原稿の検査: 違反なし（警告 ${findings.warnings.length} 件）`);
  }
}
