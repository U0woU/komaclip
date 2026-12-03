export class KomaStorage {
  constructor(dbName = 'KomaClipDB', version = 1) {
    this.dbName = dbName;
    this.version = version;
    this.db = null;
    this._queue = Promise.resolve();
  }

  async init() {
    if (this.db) return this.db;
    if (typeof indexedDB === 'undefined') {
      throw new Error('IndexedDB が利用できません');
    }
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(this.dbName, this.version);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('frames')) {
          db.createObjectStore('frames', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        this.db.onversionchange = () => {
          this.db?.close();
          this.db = null;
        };
        this.db.onclose = () => {
          this.db = null;
        };
        resolve(this.db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  _enqueue(task) {
    const next = this._queue.then(task, task);
    this._queue = next.catch(() => {});
    return next;
  }

  async _read(storeName, fn) {
    const db = await this.init();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = fn(tx.objectStore(storeName));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  _write(stores, fn, abortMsg = 'データ保存が中断されました') {
    return this._enqueue(async () => {
      const db = await this.init();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(stores, 'readwrite');
        let result;
        const setResult = (v) => { result = v; };
        fn(tx, setResult);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error(abortMsg));
      });
    });
  }

  saveMeta(data) {
    return this._write(
      'meta',
      (tx) => tx.objectStore('meta').put({ key: 'current', ...data, updatedAt: Date.now() }),
      'メタデータ保存が中断されました'
    );
  }

  saveAlertSound({ blob, name, type }) {
    return this._write(
      'meta',
      (tx) => tx.objectStore('meta').put({
        key: 'stillAlertSound',
        blob,
        name: name || 'alert.mp4',
        type: type || blob?.type || 'video/mp4',
        updatedAt: Date.now()
      }),
      'アラート音保存が中断されました'
    );
  }

  async getAlertSound() {
    return (await this._read('meta', (s) => s.get('stillAlertSound'))) || null;
  }

  deleteAlertSound() {
    return this._write(
      'meta',
      (tx) => tx.objectStore('meta').delete('stillAlertSound'),
      'アラート音削除が中断されました'
    );
  }

  addFrame({ blob, elapsedMs = 0 }) {
    return this._write(
      'frames',
      (tx, setResult) => {
        const req = tx.objectStore('frames').add({
          blob,
          elapsedMs,
          excluded: false,
          createdAt: Date.now()
        });
        req.onsuccess = () => setResult(req.result);
      },
      'フレーム保存が中断されました'
    );
  }

  async getFrameBlob(id) {
    const rec = await this._read('frames', (s) => s.get(id));
    return rec?.blob || null;
  }

  deleteFrame(id) {
    return this.deleteFrames([id]);
  }

  deleteFrames(ids) {
    if (!ids || ids.length === 0) return Promise.resolve();
    return this._write(
      'frames',
      (tx) => {
        const store = tx.objectStore('frames');
        for (const id of ids) store.delete(id);
      },
      'フレーム削除が中断されました'
    );
  }

  setFrameExcluded(id, excluded) {
    return this.batchSetFrameExcluded([{ id, excluded }]);
  }

  batchSetFrameExcluded(updates) {
    if (!updates || updates.length === 0) return Promise.resolve();
    return this._write(
      'frames',
      (tx) => {
        const store = tx.objectStore('frames');
        for (const { id, excluded } of updates) {
          const req = store.get(id);
          req.onsuccess = () => {
            const rec = req.result;
            if (rec) {
              rec.excluded = !!excluded;
              store.put(rec);
            }
          };
        }
      },
      'フレーム更新が中断されました'
    );
  }

  async restoreSummary() {
    const db = await this.init();
    const meta = (await this._read('meta', (s) => s.get('current'))) || null;
    const frames = [];
    let lastBlob = null;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('frames', 'readonly');
      const req = tx.objectStore('frames').openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) {
          resolve();
          return;
        }
        const r = cursor.value;
        frames.push({
          id: r.id,
          blob: null,
          excluded: !!r.excluded,
          elapsedMs: typeof r.elapsedMs === 'number' ? r.elapsedMs : frames.length * 10000
        });
        if (!r.excluded && r.blob) lastBlob = r.blob;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    return { meta, frames, lastBlob };
  }

  clearAll() {
    return this._write(
      ['meta', 'frames'],
      (tx) => {
        // Keep 'stillAlertSound' intact when clearing captured session frames
        tx.objectStore('meta').delete('current');
        tx.objectStore('frames').clear();
      },
      'データ消去が中断されました'
    );
  }
}
