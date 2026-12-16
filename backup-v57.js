(() => {
  'use strict';

  const build = 59;
  const release = '0.2';
  const schema = 1;
  const key = 'kansei-v01';
  const initializedKey = 'kansei-recovery-build';
  const appCache = 'kansei-v59-plan-save-r1';
  const usageCache = 'kansei-usage';
  const lock = 'kansei-protected-storage';
  const recoveryDB = 'kansei-recovery';
  const storeName = 'data';
  const select = id => document.getElementById(id);
  const has = (value, name) => Object.prototype.hasOwnProperty.call(value, name);
  const object = value => !!value && typeof value === 'object' && !Array.isArray(value);
  const planKeys = ['goal', 'years', 'start', 'initial', 'monthly', 'yield'];
  const legacyWorker = '旧版のタブやホーム画面のアプリをすべて閉じてから、もう一度開いてください。';
  let db;
  let expectedRaw;
  let startup;
  let manual;
  let requested;
  let optimisticRaw;
  let writing;
  let running = false;
  let protectedMode = false;
  let notice = '';
  let emptyStartAvailable = false;

  function show(message, options = {}) {
    select('kansei-storage-message').textContent = message;
    select('kansei-storage-status').hidden = !message;
    select('kansei-storage-status').toggleAttribute('data-pending', Boolean(options.pending));
    select('kansei-storage-retry').hidden = !options.retry;
    select('kansei-storage-recovery-label').hidden = !options.recovery;
    select('kansei-storage-recovery').hidden = !options.recovery;
    select('kansei-storage-empty').hidden = !options.emptyStart;
  }

  function fail(message) {
    throw new Error(message);
  }

  function parse(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function valid(raw) {
    const value = parse(raw);
    return object(value) && object(value.plan) &&
      planKeys.every(name => has(value.plan, name)) &&
      /^\d{4}-\d{2}$/.test(value.plan.start) &&
      planKeys.filter(name => name !== 'start').every(name => Number.isFinite(value.plan[name])) &&
      Array.isArray(value.records) && value.records.every(record => object(record) &&
        typeof record.date === 'string' && ['buy', 'sell', 'div', 'dist'].includes(record.kind) &&
        Number.isFinite(record.amount) && record.amount > 0);
  }

  function same(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function isPreserved(before, after, changed = []) {
    return object(after) && Object.keys(before).every(name =>
      changed.includes(name) || (has(after, name) && same(before[name], after[name])));
  }

  function startupPreserved(raw, candidate) {
    if (raw === null) return true;
    const before = parse(raw);
    const after = parse(candidate);
    const planChanges = ['annualNet', 'annualGross', 'fundNet', 'fundGross'];
    if (!has(before.plan, 'annualNet')) planChanges.push('cost');
    if (before.plan.netYieldVersion !== 1) planChanges.push('netYieldVersion', 'yield', 'fundYield');
    if (!isPreserved(before.plan, after.plan, planChanges)) return false;

    const changes = ['plan', 'records', 'snapshots', 'legacyDividendSnapshots', 'v12', 'v26Baseline', 'v43Trials'];
    for (const name of ['baselines', 'closings', 'dailyValuations', 'diaries', 'dividendHistory', 'originalForecast']) {
      if (before[name] === null) changes.push(name);
    }
    if (before.baselines?.length === 0) changes.push('baselines');
    if (before.v43HistoryStart === 0) changes.push('v43HistoryStart');
    if (!isPreserved(before, after, changes)) return false;
    if (!same(after.records, before.v12 ? before.records :
      before.records.map(record => ({...record, legacy: true})))) return false;
    if (before.v12 && !same(before.v12, after.v12)) return false;
    if (Array.isArray(before.legacyDividendSnapshots) &&
      !same(before.legacyDividendSnapshots, after.legacyDividendSnapshots?.slice(0, before.legacyDividendSnapshots.length))) return false;
    if (before.v26Baseline?.plan?.start === after.plan.start &&
      before.v26Baseline?.plan?.years === after.plan.years &&
      !same(before.v26Baseline, after.v26Baseline)) return false;

    // The existing dashboard may refresh today's generated snapshot on startup.
    const today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
    const month = today.slice(0, 7);
    if (object(before.v43Trials) && (!isPreserved(before.v43Trials, after.v43Trials, [month]) ||
      (has(before.v43Trials, month) && !isPreserved(before.v43Trials[month], after.v43Trials[month], ['target'])))) {
      return false;
    }
    return !Array.isArray(before.snapshots) || before.snapshots.every(snapshot =>
      snapshot?.date === today || after.snapshots?.some(next => same(snapshot, next)));
  }

  async function fingerprint(raw) {
    if (raw === null) return null;
    const bytes = new TextEncoder().encode(raw);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }

  function stamp(meta, raw, hash, kind) {
    return {
      id: crypto.randomUUID(),
      savedAt: new Date().toISOString(),
      sourceBuild: meta.build ?? null,
      targetBuild: build,
      version: release,
      schema,
      kind,
      hash,
      raw
    };
  }

  function openDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(recoveryDB, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(storeName);
      request.onsuccess = () => {
        const connection = request.result;
        connection.onversionchange = () => connection.close();
        resolve(connection);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('復旧用データベースを開けません。'));
    });
  }

  function queryStore(query) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName);
      const request = query(transaction.objectStore(storeName));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
    });
  }

  function readStore(name) {
    return queryStore(store => store.get(name));
  }

  function writeStore(entries, discard = []) {
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const store = transaction.objectStore(storeName);
      transaction.oncomplete = resolve;
      transaction.onabort = transaction.onerror = () => reject(transaction.error);
      for (const [name, data] of Object.entries(entries)) store.put(data, name);
      for (const name of discard) store.delete(name);
    });
  }

  async function getMeta() {
    return await readStore('meta') || {build: null, generations: [], pending: null, update: null};
  }

  async function verified(id, expectedHash) {
    const record = await readStore(id);
    if (!record || record.id !== id || record.schema !== schema || record.hash !== expectedHash ||
      (record.raw !== null && typeof record.raw !== 'string') ||
      await fingerprint(record.raw) !== record.hash) {
      fail('復旧用バックアップの読み戻しを確認できませんでした。');
    }
    return record;
  }

  function currentRaw() {
    return localStorage.getItem(key);
  }

  function putRaw(previous, raw) {
    if (currentRaw() !== previous) fail('別の画面で保存データが変更されました。変更内容を確認してください。');
    if (raw !== previous) localStorage.setItem(key, raw);
    if (currentRaw() !== raw) fail('保存したデータの読み戻しを確認できませんでした。');
  }

  function recoverable(raw, saved) {
    if (raw === null) return true;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return true;
    }
    // Intact data with an unknown history may be newer, even if it differs from the backup.
    return object(parsed) && !valid(raw) && matchesSurvivingFields(parsed, parse(saved));
  }

  function matchesSurvivingFields(partial, saved) {
    if (!object(partial)) return same(partial, saved);
    return object(saved) && Object.keys(partial).every(name =>
      has(saved, name) && matchesSurvivingFields(partial[name], saved[name]));
  }

  async function finalize(meta, record) {
    const [latest] = meta.generations;
    const duplicate = latest?.hash === record.hash;
    const previous = duplicate ? meta.generations.slice(1) : meta.generations;
    const all = [{id: record.id, hash: record.hash}, ...previous];
    const generations = all.slice(0, 3);
    const discard = all.slice(3).map(generation => generation.id);
    if (duplicate) discard.push(latest.id);
    const completed = {...meta, generations, pending: null};
    await writeStore({meta: completed}, discard);
    return completed;
  }

  async function commit(meta, previous, raw, kind) {
    if (!valid(raw)) fail('保存データに欠損や形式の異常があるため、保存を保留しました。');
    const hash = await fingerprint(raw);
    if (currentRaw() !== previous) fail('別の画面で保存データが変更されました。変更内容を確認してください。');
    if (!meta.pending && raw === previous && meta.generations[0]?.hash === hash) return meta;

    const record = stamp(meta, raw, hash, kind);
    const pending = {
      id: record.id,
      hash,
      previousHash: await fingerprint(previous),
      updateId: meta.update?.id ?? null
    };
    const staged = {...meta, pending};
    await writeStore({meta: staged, [record.id]: record});
    await verified(record.id, hash);
    if ((await getMeta()).pending?.id !== record.id) fail('保存の記録を確認できませんでした。');
    putRaw(previous, record.raw);
    const committed = await finalize(staged, record);
    if (meta.pending) await writeStore({}, [meta.pending.id]);
    return committed;
  }

  async function recover(meta, raw) {
    const pending = meta.pending;
    if (pending) {
      if (pending.updateId !== (meta.update?.id ?? null)) fail('中断された保存と更新の記録が一致しません。');
      const next = await verified(pending.id, pending.hash);
      if (!valid(next.raw)) fail('中断された保存のデータを確認できませんでした。');
      const hash = await fingerprint(raw);
      if (hash !== pending.hash && hash !== pending.previousHash && !recoverable(raw, next.raw)) {
        fail('中断後に別の保存データが見つかりました。復元を保留しました。');
      }
      putRaw(raw, next.raw);
      if (raw !== next.raw && hash !== pending.previousHash) notice = '復旧用バックアップから保存データを復元しました。';
      return {meta: await finalize(meta, next), raw: next.raw};
    }

    const [latest] = meta.generations;
    if (latest) {
      let backup;
      try {
        backup = await verified(latest.id, latest.hash);
      } catch (error) {
        if (!valid(raw) || await fingerprint(raw) !== latest.hash) throw error;
        // The canonical value still matches the recorded digest. Rebuild only its backup.
        const replacement = {...stamp(meta, raw, latest.hash, 'repair'), id: latest.id};
        await writeStore({[latest.id]: replacement});
        backup = await verified(latest.id, latest.hash);
      }
      if (!valid(backup.raw)) fail('最新の復旧用バックアップの形式を確認できませんでした。');
      if (backup.raw === raw) return {meta, raw};
      if (!recoverable(raw, backup.raw)) fail('保存データと復旧用バックアップの世代を特定できません。復元を保留しました。');
      putRaw(raw, backup.raw);
      notice = '最新の復旧用バックアップから保存データを復元しました。';
      return {meta, raw: backup.raw};
    }

    if (meta.update) {
      const backup = await verified(meta.update.id, meta.update.hash);
      if (backup.raw !== raw) {
        if (!valid(backup.raw) || !recoverable(raw, backup.raw)) {
          fail('更新前の保存データと現在のデータが一致しません。復元を保留しました。');
        }
        putRaw(raw, backup.raw);
        notice = '更新直前のバックアップから保存データを復元しました。';
        return {meta, raw: backup.raw};
      }
    }
    if (raw !== null && !valid(raw)) fail('保存データを確認できません。初期化と自動復元を保留しました。');
    return {meta, raw};
  }

  function usageMarker() {
    return new URL('.kansei-initialized', registration.scope).href;
  }

  async function confirmFirstLaunch(meta, confirmedEmpty) {
    const existingRecords = await queryStore(store => store.getAllKeys());
    // A verified null snapshot may remain after the first startup was interrupted.
    const emptyUpdate = meta.update?.hash === null ? meta.update.id : null;
    const indexedHistory = existingRecords.some(name => name !== 'meta' && name !== emptyUpdate);
    if (localStorage.getItem(initializedKey) !== null || meta.build !== null ||
      meta.lastUpdateBackup || indexedHistory || await caches.match(usageMarker())) {
      fail('以前の利用履歴がありますが、保存データと復旧用バックアップを確認できません。');
    }
    if (confirmedEmpty) return true;

    const index = new URL('index.html', registration.scope).href;
    for (const name of await caches.keys()) {
      if (name === appCache || !/^kansei-v\d+(?:-|$)/.test(name)) continue;
      const cache = await caches.open(name);
      if (await cache.match(index) || await cache.match(registration.scope)) {
        emptyStartAvailable = true;
        fail('旧版の表示用ファイルが残っていますが、この画面に保存データはありません。JSONから復元するか、空の状態で開始できます。');
      }
    }
    return true;
  }

  async function pinUpdate(meta, raw) {
    if (meta.build === build && !meta.update) return meta;
    if (meta.update) {
      if (meta.update.targetBuild !== build) fail('別バージョンへの更新が中断されています。');
      await verified(meta.update.id, meta.update.hash);
      return meta;
    }
    const backup = stamp(meta, raw, await fingerprint(raw), 'pre-update');
    const update = {id: backup.id, hash: backup.hash, targetBuild: build};
    const staged = {...meta, update};
    await writeStore({meta: staged, [backup.id]: backup});
    await verified(backup.id, backup.hash);
    if ((await getMeta()).update?.id !== backup.id || currentRaw() !== raw) {
      fail('更新直前のバックアップを確認できませんでした。');
    }
    return staged;
  }

  function answerWorker(event) {
    if (event.data?.type === 'KANSEI_CLIENT_VERSION') event.ports[0]?.postMessage({version: build});
  }

  function messageWorker(worker) {
    return new Promise(resolve => {
      if (!worker) {
        resolve(false);
        return;
      }
      const channel = new MessageChannel();
      const done = clear => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(clear);
      };
      const timer = setTimeout(() => done(false), 2500);
      channel.port1.onmessage = event => done(event.data?.clear === true && event.data.version === build);
      worker.postMessage({type: 'KANSEI_CHECK_CLIENTS', version: build}, [channel.port2]);
    });
  }

  async function checkWorkers(registration) {
    if (!await messageWorker(navigator.serviceWorker.controller || registration.active)) fail(legacyWorker);
  }

  let registration;
  async function connectWorker() {
    if (!isSecureContext || !navigator.serviceWorker || !navigator.locks || !crypto.subtle || !window.indexedDB) {
      fail('このブラウザーでは安全な保存に必要な機能を利用できません。iPhoneのSafariで公開URLを開き直してください。');
    }
    const worker = navigator.serviceWorker;
    worker.addEventListener('message', answerWorker);
    registration = await worker.register('./sw.js');
    let timer;
    try {
      await Promise.race([
        worker.ready,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('更新の準備ができませんでした。')), 10000);
        })
      ]);
    } finally {
      clearTimeout(timer);
    }
    // Some browsers announce an active registration before attaching this document.
    // Give a newly installed worker's clients.claim() time to attach on a first visit.
    if (!worker.controller) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(wait);
          worker.removeEventListener('controllerchange', finish);
          resolve();
        };
        const wait = setTimeout(finish, 1500);
        worker.addEventListener('controllerchange', finish);
        if (worker.controller) finish();
      });
    }
    await checkWorkers(registration);
  }

  async function runStartup(confirmedEmpty = false) {
    const previous = await getMeta();
    if (previous.update) await verified(previous.update.id, previous.update.hash);
    const recovered = await recover(previous, currentRaw());
    const {raw} = recovered;
    const firstLaunch = raw === null && await confirmFirstLaunch(recovered.meta, confirmedEmpty);
    const meta = await pinUpdate(recovered.meta, raw);
    await checkWorkers(registration);
    if (currentRaw() !== raw) fail('確認中に保存データが変更されました。');

    startup = {raw, firstLaunch, complete: false};
    const source = select('kansei-app-source');
    const script = document.createElement('script');
    script.textContent = source.textContent;
    document.body.append(script);
    const staged = startup;
    startup = null;
    if (!staged.complete || !valid(staged.raw) || !startupPreserved(raw, staged.raw)) {
      fail('更新後のデータが更新前の内容と一致しません。更新を保留しました。');
    }

    const committed = await commit(meta, raw, staged.raw, 'startup');
    if (committed.update) {
      if (currentRaw() !== staged.raw) fail('更新後の保存データを確認できませんでした。');
      const discard = committed.lastUpdateBackup ? [committed.lastUpdateBackup.id] : [];
      await writeStore({
        meta: {...committed, build, lastUpdateBackup: committed.update, update: null}
      }, discard);
    }
    // Evidence of prior use if the data key and IndexedDB are removed independently.
    try { localStorage.setItem(initializedKey, String(build)); } catch {}
    try {
      const cache = await caches.open(usageCache);
      await cache.put(usageMarker(), new Response(String(build)));
      // Keep legacy evidence if recording the new marker fails.
      await caches.delete('kansei-v56-base30');
    } catch {}
    expectedRaw = staged.raw;
    running = true;
    select('kansei-app').inert = false;
    show(notice);
    if (firstLaunch) staged.showGuide?.();
  }

  function protect(error, starting = false) {
    protectedMode = true;
    const detail = error?.message || '端末の空き容量や保存設定を確認してください。';
    show((starting ? 'バックアップ・復元の確認が完了せず、起動を保留しました。' :
      '自動バックアップまたは保存に失敗しました。未保存の変更は書き出しで保護できます。') +
      ' ' + detail, {retry: true, recovery: starting && !!db, emptyStart: starting && emptyStartAvailable && !!db});
  }

  async function drain() {
    try {
      while (requested !== undefined) {
        const candidate = requested;
        requested = undefined;
        await navigator.locks.request(lock, async () => {
          await checkWorkers(registration);
          const meta = await getMeta();
          if (meta.pending || meta.update || meta.build !== build) fail('別の保存または更新が進行中です。');
          await commit(meta, expectedRaw, candidate, 'save');
          expectedRaw = candidate;
        });
      }
      optimisticRaw = undefined;
      select('kansei-app').inert = false;
      show(notice);
    } catch (error) {
      select('kansei-app').inert = false;
      protect(error);
      throw error;
    } finally {
      writing = null;
    }
  }

  function queue(raw) {
    if (!running || protectedMode) fail('保存が保留されています。');
    if (!writing && raw === expectedRaw) return Promise.resolve();
    requested = raw;
    optimisticRaw = raw;
    if (!writing) {
      select('kansei-app').inert = true;
      show('自動バックアップを作成し、保存しています。', {pending: true});
      writing = Promise.resolve().then(drain);
      // The original save handlers are synchronous; asynchronous errors are shown by protect().
      writing.catch(() => {});
    }
    return writing;
  }

  window.KanseiBackup = {
    read() {
      if (manual) return manual.raw;
      if (startup) return startup.raw;
      return optimisticRaw ?? currentRaw();
    },
    save(value) {
      const raw = JSON.stringify(value);
      if (manual) manual.raw = raw;
      else if (startup) startup.raw = raw;
      else queue(raw);
    },
    isFirstLaunch() {
      return startup.firstLaunch;
    },
    finishStartup(showGuide) {
      startup.complete = true;
      startup.showGuide = showGuide;
    },
    async beginManual() {
      if (writing) await writing;
      if (!running || protectedMode || manual) fail('保存が保留されています。');
      select('kansei-app').inert = true;
      manual = {raw: null};
    },
    async finishManual() {
      const raw = manual.raw;
      manual = null;
      await queue(raw);
      select('kansei-app').inert = false;
    },
    cancelManual() {
      manual = null;
      if (running) select('kansei-app').inert = false;
    }
  };

  select('kansei-storage-retry').onclick = () => location.reload();
  select('kansei-storage-empty').onclick = async () => {
    if (!emptyStartAvailable || !confirm('この保存領域にデータがない状態から開始しますか？ JSONを後から復元できます。')) return;
    emptyStartAvailable = false;
    try {
      await navigator.locks.request(lock, async () => {
        await checkWorkers(registration);
        // Recheck all evidence under the same lock used for writes.
        if (currentRaw() !== null) fail('別の画面で保存データが見つかりました。再試行してください。');
        protectedMode = false;
        await runStartup(true);
      });
    } catch (error) {
      protect(error, true);
    }
  };
  select('kansei-storage-recovery').onchange = async event => {
    const input = event.target;
    const [file] = input.files;
    input.value = '';
    if (!file) return;
    try {
      const raw = await file.text();
      if (!valid(raw)) fail('バックアップファイルの形式を確認できませんでした。');
      if (!confirm('選んだバックアップで現在の保存データを置き換えますか？')) return;
      if (!db || !registration) fail('自動バックアップの準備ができていません。');
      await checkWorkers(registration);
      await navigator.locks.request(lock, async () => {
        const meta = await getMeta();
        const previous = currentRaw();
        // An explicit manual restore replaces an ambiguous pending save, after preserving any live value.
        const before = stamp(meta, previous, await fingerprint(previous), 'before-manual');
        await writeStore({'before-manual': {...before, id: 'before-manual'}});
        await verified('before-manual', before.hash);
        await commit(meta, previous, raw, 'manual');
      });
      location.reload();
    } catch (error) {
      protect(error, true);
    }
  };

  (async () => {
    show('保存データと自動バックアップを確認しています。', {pending: true});
    try {
      await connectWorker();
      db = await openDB();
      await navigator.locks.request(lock, () => runStartup());
    } catch (error) {
      protect(error, true);
    }
  })();
})();
