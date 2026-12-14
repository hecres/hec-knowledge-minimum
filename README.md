# hec-knowledge-minimum

従量課金の環境で使う、最小限のナレッジ。GitHub Copilot CLI（Enterprise プラン、1 人あたり月 2,000〜5,000 AI クレジット程度）を想定する。常時読み込みは、基本方針の約 1,500 字とスキル 1 本の説明だけに絞っている。

## 費用の前提

- 費用はおおむね「1 回の呼び出しの文脈の大きさ × 呼び出しの回数」で決まる。常時読み込みの方針は、毎回の呼び出しに載る
- Copilot CLI では、Claude のモデルのプロンプトキャッシュが約 5 分で切れる（公式の値ではなく目安）。返答まで 5 分以上空くと、次の呼び出しで文脈の全体を書き直す。100K トークンの書き直しは、Opus 5.5 で約 50 AIC、Sonnet 5.5 で約 25 AIC になる

## 構成

```
instructions/hec-minimum.instructions.md   常時読み込みの基本方針
references/implementation-principles.md    実装・修正の前に読む、言語を問わない実装の原則
skills/create-html-doc-hec/                HTML 資料を原稿から描くスキル（雛形を含む）
scripts/doc-source-hec/                    原稿の検査と HTML への描画
scripts/doc-viewer-hec/                    資料ビューア
scripts/install-hec.mjs                    Copilot CLI への接続
```

## 導入・更新・取り外し

Node.js と Copilot CLI（1.0.48 以降）が要る。本リポジトリのルートで実行する。

```
node scripts/install-hec.mjs                     接続する。本リポジトリか拡張を更新した後にも実行する
node scripts/install-hec.mjs --ext <拡張のパス>  拡張を重ねて接続する（初回と、拡張を移したとき）
node scripts/install-hec.mjs --check             状態を確かめるだけ
node scripts/install-hec.mjs --uninstall         本リポジトリと拡張が張ったものだけを外す
```

- 基本方針を `~/.copilot/instructions/hec-minimum/` へ写し、スキルと `scripts/` を `~/.copilot/skills/`・`~/.copilot/scripts` へジャンクションで張る。基本方針は写しのため、更新したら実行し直す。環境変数 `COPILOT_HOME` があれば、`~/.copilot` の代わりにその場所を使う
- 全体の git の無視リストに `.hec-local/` を足す。作業リポジトリの `.hec-local/` に備忘録を置くためである
- 既に別の実体を指している場所は変えずに報告する
- 読み込みは `copilot instruction list --json` と `copilot skill list` で確かめられる

## 拡張

業務やプロジェクトに固有の方針・スキル・資料は、本リポジトリに足さず、拡張リポジトリに置いて重ねる。拡張リポジトリは本リポジトリと同じ形にする。

```
<拡張>/
├── instructions/*.instructions.md   常時読み込みの方針の追加
├── skills/<名前>/                   スキルの追加と置き換え
└── そのほか                         方針・スキルから読む資料・スクリプト（projects/<プロジェクト名>/ 等）
```

- `--ext` で指定すると、`~/.copilot/hec-minimum-ext` が拡張へのジャンクション（入口）になる。以後の `install-hec.mjs` は、`--ext` を付けなくても入口から拡張を見つける
- 拡張の方針は `~/.copilot/instructions/hec-minimum-ext/` へ写る。写しの先頭（frontmatter があればその後）に「拡張の方針。基本方針と食い違う点は、こちらに従う。」の 1 行が付く。拡張には、基本方針との違いだけを書けばよい
- 方針の中の `{{HEC_MINIMUM_EXT_ROOT}}` は拡張の絶対パスに、`{{HEC_MINIMUM_ROOT}}` は本リポジトリの絶対パスに置き換わる。拡張の資料は、この形で指す
- 拡張のスキルは `~/.copilot/skills/` へ張る。本リポジトリと同じ名前のスキルは、拡張の側で置き換える。一部だけ変えるときも、スキルを丸ごと拡張に持つ。拡張のスキルから拡張のファイルを指すときは、入口 `~/.copilot/hec-minimum-ext/` を通す
- 拡張の方針も毎回の呼び出しに載る。プロジェクトごとの資料は `projects/<プロジェクト名>/` 等に置き、方針には「作業リポジトリが <名前> なら `{{HEC_MINIMUM_EXT_ROOT}}/projects/<名前>/README.md` を読む」のような案内を 1 行だけ書く
- 拡張から消したスキルと、替える前の拡張のスキルは、次の実行で外れる。拡張を外すときは、`--uninstall` の後に `--ext` を付けずに接続し直す

## 使い方

費用を決めるのは、ナレッジの量よりも人間の使い方の方が大きい。

- **作業ごとに新しいセッションを開く。** 大きな文脈のセッションを `--resume` で続けない。続きが要るときは、AI に `.hec-local/notes/` へ再開に要る事項を書かせ、新しいセッションで読ませる
- セッションの上限を `/limits set max-ai-credits <n>` で置く
- モデルは作業で選ぶ。結論を出す設計相談は Opus 5.5、実装・資料・既存文書の編集は Sonnet 5.5、整形・一括置換は Haiku 5.5。1 つのセッションの中で切り替えない（キャッシュが分断され、書き直しが起きる）。自動選択（Auto）は、選ばれるモデルを制御できないため使わない
- 依頼は 1 通で結論まで進められるように書く。次の型が使える

```
目的: <何のために・誰が使うか。1 文>
決めてほしいこと: <判断の項目。「〜でよいか」ではなく「A か B か、理由付きで」>
前提（確かめた事実）: <パス・バージョン・環境・既存の決まり>
前提（未確認）: <記憶や他の AI から持ち込んだ事実>
制約: <触ってよい範囲・使えない手段>
成果物: <見解だけ / HTML 資料 / コードと実行結果。確かめ方（リンター・ドライラン）>
```

- 次は人間が行う。AI に任せると、差分の読み込みと出力の分だけ枠を使う
  - Git の操作（ブランチ・コミット・push・PR）と、コミットメッセージ・PR の本文を書くこと
  - 差分のレビュー（Git の画面や `git diff` で読む）
  - 資料ビューアの起動・停止（`scripts/doc-viewer-hec/doc-viewer.cmd`、`node scripts/doc-viewer-hec/open-doc.mjs --stop`）。資料を開くと自動で起動する
