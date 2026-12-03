# KomaClip (ver.1.0.5) — 省電力・タイムラプス撮影ツール

https://u0wou.github.io/komaclip/

複数カメラのデバイスID選択、静止（離席）コマの自動破棄、手動コマ整理、バックグラウンド安定撮影、WebM書き出しに特化した軽量・モノクロUI版です。

## ファイル構成（GitHub Pages 用）

GitHub リポジトリ直下に以下のファイル名でそのまま配置してください（ファイル名のハイフン・拡張子が大文字小文字を含め一致している必要があります）。

* `index.html`
* `app.js`
* `koma-storage.js`（アンダースコア `koma_storage.js` ではなくハイフン）
* `style.css`
* `README.md`

## 主な特徴（ver.1.0.5）

* **バックグラウンド対策の強化（無音ビープ音キープアライブ改善）**:
  * 録画開始ボタンのクリック直後に同期起動することで、ブラウザの自動再生制限による `AudioContext` 停止を解消しました。
  * 従来の極小ゲイン（無音判定されてタブが凍結される原因）を改め、人に聞こえない **20Hz 極小音のシームレスWAVループ再生（`<audio>`）＋ `AudioContext` ＋ Web Locks API ＋ MediaSession** の多層構成でタブのスロットリング・休止を防ぎます（低FPSカメラ保持は行いません）。
  * バックグラウンド時の間欠カメラ取得でも映像デコードが止まらないよう、オフスクリーン `<video>` 配置と `ImageCapture` 優先取得に対応しました。
  * 設定画面でキープアライブの稼働状態（`稼働中` / `待機中` / `要タップ復帰`）を確認できます。
* **コードとメモリ・I/O の最適化**:
  * コマ整理バーのサムネイル読み込みに `IntersectionObserver` による遅延読み込みを導入し、長時間撮影時のメモリ・IndexedDB 負荷を大幅削減しました。
  * 複数コマの一時削除・完全削除を単一 IndexedDB トランザクションで一括処理するように最適化しました。
  * DOM キャッシュ、輝度差分バッファの再利用、バックグラウンド時の不要な DOM 再描画スキップを実装しました。
* **日付ベースの保存ファイル名（`kc-YYMMDD.webm`）**: 書き出すWebMファイルを `kc-261204.webm` のような形式で自動命名します。
* **一時停止中のカメラ変更＆60fps画角確認**: タイムラプス撮影を一時停止している間でも、使用カメラの切り替えや約60fpsのライブ映像による画角確認が可能です。
* **状態がわかる発光演出**: 撮影中は柔らかいグリーン、エラー発生時は柔らかいレッドのぼんやりとした光でステータスバッジとプレビュー枠を知らせます。
* **実験機能（静止・離席アラート音）**: 設定から実験機能をONにすると、手が止まって静止コマが自動破棄された際に、ローカルのMP4や音声ファイルを再生して通知できます。
* **ワンクリック復元**: 初期画面と設定モーダル内（「保存データをすべて消去」の上）に「復元する」ボタンを配置し、IndexedDB に残った未出力データをいつでも復元できます。
* **手動コマ整理（横長フィルムストリップ）**: 「コマ整理」ボタンを押したときだけ横長のサムネイルバーを表示し、不要なコマを選択して**一時削除（復元可能）または完全削除**できます。

## ローカル起動方法

```bash
python -m http.server 8000
# ブラウザで http://localhost:8000 を開く
```

## 緊急時のデータ救出（IndexedDB → WebM 書き出し）

何らかのエラーでアプリ画面から書き出せなくなった場合でも、撮影データはブラウザ内の IndexedDB（`KomaClipDB`）に残っています（録画スタートやデータ消去を押さない限り消えません）。

KomaClip を開いているタブで `F12` を押し、**Console** タブに以下のコードを貼り付けて Enter を押すと、元データを消さずに WebM を生成して画面右上にダウンロードボタンを表示します（貼り付け時に `allow pasting` の入力を求められた場合は、先に入力して Enter してください）。

```javascript
(async () => {
  try {
    console.log('1. IndexedDBを確認中...');
    const db = await new Promise((res, rej) => {
      const req = indexedDB.open('KomaClipDB');
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
    const getAll = (store) => new Promise((res, rej) => {
      const req = db.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => res(req.result || []);
      req.onerror = () => rej(req.error);
    });
    const metaList = await getAll('meta');
    const meta = metaList.find(m => m.key === 'current') || metaList[0] || {};
    const frames = await getAll('frames');
    console.log(`2. 検出コマ数: ${frames.length}枚`, meta);
    if (frames.length < 2) return console.warn('コマが2枚未満のため書き出せません');

    const W = meta.W || 480, H = meta.H || 854, fps = 15;
    const c = Object.assign(document.createElement('canvas'), { width: W, height: H });
    c.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;pointer-events:none;';
    document.body.appendChild(c);
    const ctx = c.getContext('2d');

    const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find(m => MediaRecorder.isTypeSupported(m)) || '';
    const rec = new MediaRecorder(c.captureStream(fps), mime ? { mimeType: mime, videoBitsPerSecond: 5_000_000 } : {});
    const chunks = [];
    const done = new Promise(r => rec.onstop = r);
    rec.ondataavailable = e => { if (e.data?.size) chunks.push(e.data); };
    rec.start();

    const delay = 1000 / fps, t0 = performance.now();
    for (let i = 0; i < frames.length; i++) {
      const bmp = await createImageBitmap(frames[i].blob);
      ctx.drawImage(bmp, 0, 0, W, H);
      bmp.close();
      if (i % 15 === 0 || i === frames.length - 1) {
        console.log(`3. 変換中: ${i + 1} / ${frames.length}`);
      }
      await new Promise(r => setTimeout(r, Math.max(0, t0 + (i + 1) * delay - performance.now())));
    }
    await new Promise(r => setTimeout(r, delay));
    rec.stop();
    await done;
    c.remove();
    db.close();

    const now = new Date();
    const fname = `kc-${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}.webm`;
    const blob = new Blob(chunks, { type: mime || 'video/webm' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fname;
    a.textContent = `救出WebMをダウンロード (${(blob.size / 1024 / 1024).toFixed(2)} MB / ${frames.length}枚)`;
    a.style.cssText = 'position:fixed;top:16px;right:16px;z-index:999999;padding:12px 18px;background:#fff;color:#000;border:2px solid #000;border-radius:8px;font:700 14px sans-serif;text-decoration:none;box-shadow:0 6px 20px rgba(0,0,0,0.4);';
    document.body.appendChild(a);
    console.log('4. 完了！画面右上の白いボタンをクリックして保存してください。');
  } catch (e) {
    console.error('救出エラー:', e);
  }
})();
```
