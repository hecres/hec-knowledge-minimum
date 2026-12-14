# hec-knowledge-minimum

GitHub Copilot CLI で使うナレッジ。協働・報告・検証・調査・実装・文書の決まりと、HTML 資料を Markdown の原稿から描くスキル・スクリプトを持つ。

## 構成

```
instructions/                    常に読み込まれる基本方針
references/                      基本方針が案内する場面でだけ読む決まり
skills/create-html-doc-hec/      HTML 資料を原稿から描くスキル（雛形を含む）
scripts/doc-source-hec/          原稿の検査と HTML への描画
scripts/doc-viewer-hec/          資料ビューア
scripts/install-hec.mjs          Copilot CLI への接続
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
- 基本方針の中の `{{HEC_MINIMUM_ROOT}}` は、写すときに本リポジトリの絶対パスに置き換わる。参照はこの形で指す
- 全体の git の無視リストに `.hec-local/` を足す。作業リポジトリの `.hec-local/` に、コミットしないファイル（再開のための覚え書き等）を置くためである
- 既に別の実体を指している場所は変えずに報告する
- 読み込みは `copilot instruction list --json` と `copilot skill list` で確かめられる
- 資料ビューアは、資料を開くと自動で起動する。止めるときは `node scripts/doc-viewer-hec/open-doc.mjs --stop` を実行する

## 拡張

業務やプロジェクトに固有の方針・スキル・資料は、本リポジトリに足さず、拡張リポジトリに置いて重ねる。拡張リポジトリは本リポジトリと同じ形にする。

```
<拡張>/
├── instructions/*.instructions.md   常に読み込まれる方針の追加
├── skills/<名前>/                   スキルの追加と置き換え
└── そのほか                         方針・スキルから読む資料・スクリプト（projects/<プロジェクト名>/ 等）
```

- `--ext` で指定すると、`~/.copilot/hec-minimum-ext` が拡張へのジャンクション（入口）になる。以後の `install-hec.mjs` は、`--ext` を付けなくても入口から拡張を見つける
- 拡張の方針は `~/.copilot/instructions/hec-minimum-ext/` へ写る。写しの先頭（frontmatter があればその後）に「拡張の方針。基本方針と食い違う点は、こちらに従う。」の 1 行が付く。拡張には、基本方針との違いだけを書けばよい
- 方針の中の `{{HEC_MINIMUM_EXT_ROOT}}` は拡張の絶対パスに、`{{HEC_MINIMUM_ROOT}}` は本リポジトリの絶対パスに置き換わる。拡張の資料は、この形で指す
- 拡張のスキルは `~/.copilot/skills/` へ張る。本リポジトリと同じ名前のスキルは、拡張の側で置き換える。一部だけ変えるときも、スキルを丸ごと拡張に持つ。拡張のスキルから拡張のファイルを指すときは、入口 `~/.copilot/hec-minimum-ext/` を通す
- 拡張の方針は、どのプロジェクトでも常に読み込まれる。プロジェクトごとの資料は `projects/<プロジェクト名>/` 等に置き、方針には「作業リポジトリが <名前> なら `{{HEC_MINIMUM_EXT_ROOT}}/projects/<名前>/README.md` を読む」のような案内だけを書く
- 拡張から消したスキルと、替える前の拡張のスキルは、次の実行で外れる。拡張を外すときは、`--uninstall` の後に `--ext` を付けずに接続し直す
