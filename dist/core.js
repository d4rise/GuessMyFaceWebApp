export const maxSamples = 5;
export const expressions = {
  neutral: 'Бейтарап', happy: 'Қуаныш', sad: 'Мұң', angry: 'Ашу',
  fearful: 'Қорқыныш', disgusted: 'Жиіркену', surprised: 'Таңғалу'
};

export function sampleCount(profile) {
  return 1 + (profile.samples?.length ?? 0);
}

export function csvField(value) {
  const cell = String(value);
  const safe = /^[\s]*[=+\-@]/.test(cell) ? "'" + cell : cell;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function openDatabase(factory = indexedDB) {
  return new Promise((resolve, reject) => {
    const request = factory.open('beine-python', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('profiles', { keyPath: 'id' });
      request.result.createObjectStore('events', { keyPath: 'id', autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Database blocked'));
  });
}

export function transaction(database, stores, mode, run) {
  return new Promise((resolve, reject) => {
    const tx = database.transaction(stores, mode);
    const result = run(tx);
    tx.oncomplete = () => resolve(result?.result);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}
