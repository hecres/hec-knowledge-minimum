#!/usr/bin/env node
/**
 * 資料ビューアのログオン時自動起動を登録・解除する（Windows 専用）。
 *
 *   node doc-viewer-autostart.mjs --register
 *   node doc-viewer-autostart.mjs --unregister
 *   node doc-viewer-autostart.mjs --status
 *
 * スタートアップフォルダへ VBScript を置く方式。管理者権限を要さず、
 * コンソールウィンドウを出さずにビューアを起動する。
 *
 * 登録される起動は HEC_DOC_VIEWER_IDLE_MINUTES=0 を伴い、タブ無し放置による
 * 自然終了を行わない完全常駐となる（終了は stop-doc-viewer-hec スキル。
 * 停止後も資料の出力かログオンで再び起動する）。
 */
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPEN_DOC = fileURLToPath(new URL('./open-doc.mjs', import.meta.url));
const SCRIPT_NAME = 'hec-doc-viewer-autostart.vbs';

const abort = (message) => {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
};

/** 現在ユーザーのスタートアップフォルダ。ログオン時に中身が実行される */
const startupDir = () => {
  const appData = process.env.APPDATA;
  return appData ? join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null;
};

/**
 * 起動用 VBScript の内容。node と open-doc.mjs は生成時点の絶対パスを焼き込む。
 * VBS の文字列リテラル内では二重引用符を "" で表す。
 */
const vbsContent = () =>
  [
    "' 資料ビューアをログオン時に非表示で起動する（doc-viewer-autostart.mjs が生成）",
    'Set shell = CreateObject("WScript.Shell")',
    'shell.Environment("Process")("HEC_DOC_VIEWER_IDLE_MINUTES") = "0"',
    `shell.Run """${process.execPath}"" ""${OPEN_DOC}"" --serve", 0, False`,
    '',
  ].join('\r\n');

const main = () => {
  if (process.platform !== 'win32') return abort('自動起動の登録は Windows のみ対応している');
  const dir = startupDir();
  if (!dir || !existsSync(dir)) return abort(`スタートアップフォルダが見つからない: ${dir ?? '(APPDATA 未設定)'}`);
  const path = join(dir, SCRIPT_NAME);
  const args = process.argv.slice(2);

  if (args.includes('--register')) {
    writeFileSync(path, vbsContent());
    return process.stdout.write(`ログオン時の自動起動を登録した: ${path}\n解除: node "${fileURLToPath(import.meta.url)}" --unregister\n`);
  }
  if (args.includes('--unregister')) {
    if (!existsSync(path)) return process.stdout.write('自動起動は登録されていない\n');
    rmSync(path);
    return process.stdout.write(`ログオン時の自動起動を解除した: ${path}\n`);
  }
  if (args.includes('--status')) {
    return process.stdout.write(existsSync(path) ? `登録済み: ${path}\n` : '未登録\n');
  }
  return abort('使い方: node doc-viewer-autostart.mjs --register | --unregister | --status');
};

main();
