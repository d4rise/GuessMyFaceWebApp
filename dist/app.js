import { csvField, expressions, maxSamples, openDatabase, sampleCount, transaction } from './core.js';

const $ = id => document.getElementById(id);
const video = $('video');
const overlay = $('overlay');
const dialog = $('confirm');
const renameDialog = $('rename-dialog');
const dateParts = { year: 'numeric', month: '2-digit', day: '2-digit' };
const displayDate = new Intl.DateTimeFormat('kk-KZ', { ...dateParts, hour: '2-digit', minute: '2-digit', hour12: false });
const displayScore = new Intl.NumberFormat('kk-KZ', { style: 'percent', maximumFractionDigits: 1 });
const database = openDatabase().catch(() => {
  notify('Жергілікті дерекқор ашылмады. Браузердің дерек сақтау рұқсатын тексеріңіз.');
  return null;
});
const pages = new Set(['home', 'scan', 'profiles', 'journal']);
const categories = { scan: 'Тану', profile: 'Профиль', camera: 'Камера', error: 'Қате' };
let page = 'home';
let stream;
let operation = false;
let generation = 0;
let noticeTimer;
let liveTimer;
let inferenceTail = Promise.resolve();
let profiles = [];
let events = [];
let photoUrls = [];
let refreshId = 0;
let renamingProfile = null;

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function notify(message) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message;
  $('notice').hidden = false;
  noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 4200);
}

function labStatus(message) {
  $('lab-status').textContent = message;
}

function cameraUI() {
  const active = Boolean(stream);
  $('camera-placeholder').hidden = active;
  video.hidden = !active;
  if (!active) overlay.hidden = true;
  $('camera-state').textContent = active ? 'Қосулы' : 'Өшірулі';
  $('camera-state').classList.toggle('live', active);
  $('camera-toggle').textContent = active ? 'Камераны өшіру' : 'Камераны қосу';
  $('camera-toggle').disabled = operation && !active;
  $('recognize').disabled = !active || operation;
  $('sample-target').disabled = operation;
  const target = profiles.find(profile => profile.id === $('sample-target').value);
  $('save').disabled = !active || operation || Boolean(target && sampleCount(target) >= maxSamples);
}

function updateEnrollment() {
  const target = profiles.find(profile => profile.id === $('sample-target').value);
  $('name-field').hidden = Boolean(target);
  $('name').disabled = Boolean(target);
  const help = $('sample-help');
  help.hidden = !target;
  help.textContent = target
    ? sampleCount(target) + '/' + maxSamples + ' үлгі сақталды. ' +
      (sampleCount(target) >= maxSamples ? 'Үлгі саны шегіне жетті.' : 'Сол адамның бетін сәл басқа бұрыштан түсіріңіз.')
    : '';
  $('save').textContent = target ? 'Үлгіні қосу' : 'Кадрды сақтап тіркеу';
  cameraUI();
}

function refreshEnrollmentOptions() {
  const select = $('sample-target');
  const previous = select.value;
  select.replaceChildren(new Option('Жаңа профиль', ''));
  for (const profile of profiles) select.add(new Option(profile.name, profile.id));
  select.value = profiles.some(profile => profile.id === previous) ? previous : '';
  updateEnrollment();
}

function clearIdentity() {
  $('result-name').textContent = '—';
  $('result-distance').textContent = '—';
}

function clearExpression() {
  overlay.hidden = true;
  $('result-expression').textContent = '—';
  $('result-score').textContent = '—';
}

function expressionState(message, live = false) {
  const state = $('expression-state');
  if (state.textContent !== message) state.textContent = message;
  state.classList.toggle('live', live);
}

function classifyExpression(result) {
  const [key, score] = Object.entries(result.expressions).sort((a, b) => b[1] - a[1])[0];
  return { name: expressions[key] || key, score: displayScore.format(score) };
}

async function withDatabase(stores, mode, run) {
  const db = await database;
  if (!db) throw new Error('Дерекқор қолжетімсіз.');
  return transaction(db, stores, mode, run);
}

async function refresh() {
  const currentRefresh = ++refreshId;
  const [profileRows, eventRows] = await Promise.all([
    withDatabase(['profiles'], 'readonly', tx => tx.objectStore('profiles').getAll()),
    withDatabase(['events'], 'readonly', tx => tx.objectStore('events').getAll())
  ]);
  if (currentRefresh !== refreshId) return;
  profiles = profileRows.sort((a, b) => b.created - a.created);
  events = eventRows.reverse();
  $('profile-count').textContent = profiles.length;
  $('scan-count').textContent = events.filter(event => event.category === 'scan').length;
  $('event-count').textContent = events.length;
  refreshEnrollmentOptions();
  if (page === 'profiles') renderProfiles();
  if (page === 'journal') renderJournal();
}

function eventRecord(category, message, profileId = null) {
  return { category, message, profileId, at: Date.now() };
}

async function record(category, message, profileId) {
  await withDatabase(['events'], 'readwrite', tx => tx.objectStore('events').add(eventRecord(category, message, profileId)));
  await refresh();
}

async function updateProfile(id, change, message) {
  let reason;
  try {
    await withDatabase(['profiles', 'events'], 'readwrite', tx => {
      const store = tx.objectStore('profiles');
      const request = store.get(id);
      request.onsuccess = () => {
        try {
          if (!request.result) throw new Error('Бұл профиль енді қолжетімсіз.');
          store.put(change(request.result));
          tx.objectStore('events').add(eventRecord('profile', message, id));
        } catch (error) {
          reason = error;
          tx.abort();
        }
      };
    });
  } catch (error) {
    throw reason || error;
  }
  await refresh();
}

async function reportError(message) {
  labStatus(message);
  try { await record('error', message); } catch { notify(message); }
}

function stopCamera(log = true) {
  ++generation;
  clearTimeout(liveTimer);
  const previous = stream;
  stream = null;
  operation = false;
  previous?.getTracks().forEach(track => track.stop());
  video.srcObject = null;
  cameraUI();
  clearIdentity();
  clearExpression();
  expressionState('Камера өшірулі');
  labStatus(previous ? 'Камера өшірілді.' : '');
  if (previous && log) record('camera', 'Камера өшірілді.').catch(() => notify('Камера оқиғасы сақталмады.'));
}

function cameraError(error) {
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return 'Камераға рұқсат берілмеді. Сайт рұқсаттарын тексеріңіз.';
  if (error.name === 'NotFoundError') return 'Камера табылмады. Құрылғыны қосып, қайта көріңіз.';
  if (error.name === 'NotReadableError' || error.name === 'AbortError') return 'Камера бос емес немесе қолжетімсіз.';
  return error.message || 'Камераны қосу мүмкін болмады.';
}

async function startCamera() {
  if (operation || stream) return;
  const job = ++generation;
  operation = true;
  cameraUI();
  labStatus('Камераға рұқсат сұралуда…');
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Камера үшін сайтты HTTPS немесе localhost арқылы ашыңыз.');
    const requested = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 800 }, height: { ideal: 600 }, facingMode: 'user' }, audio: false
    });
    if (job !== generation || page !== 'scan') {
      requested.getTracks().forEach(track => track.stop());
      return;
    }
    stream = requested;
    video.srcObject = stream;
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (stream === requested) {
        stopCamera(false);
        reportError('Камера ағыны үзілді.');
      }
    });
    await video.play();
    if (job !== generation) return;
    labStatus('Кадр ортасында бір адамның беті көрінсін.');
    startLiveExpressions(job);
    record('camera', 'Камера іске қосылды.').catch(() => notify('Камера оқиғасы сақталмады.'));
  } catch (error) {
    if (job === generation) {
      stopCamera(false);
      await reportError(cameraError(error));
    }
  } finally {
    if (job === generation) {
      operation = false;
      cameraUI();
    }
  }
}

async function requestPython(path, body, contentType) {
  let response;
  try {
    response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error('Python сервері қолжетімсіз. Jupyter ұяшығын тексеріңіз.');
  }
  if (!response.headers.get('Content-Type')?.startsWith('application/json')) {
    throw new Error('Сайтты Jupyter көрсеткен жергілікті мекенжайдан ашыңыз.');
  }
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Python талдауы аяқталмады.');
  return result;
}

function matchProfile(descriptor, profiles) {
  const body = JSON.stringify({
    descriptor,
    profiles: profiles.map(profile => ({ id: profile.id, vectors: [profile.descriptor, ...(profile.samples ?? [])] })),
  });
  return requestPython('/api/match', body, 'application/json');
}

function encodeJpeg(canvas) {
  return new Promise((resolve, reject) => canvas.toBlob(
    blob => blob ? resolve(blob) : reject(new Error('Суретті дайындау мүмкін болмады.')), 'image/jpeg', .88));
}

function takeFrame() {
  if (video.readyState < 2 || !video.videoWidth) throw new Error('Камера әлі дайын емес. Қайта көріңіз.');
  const frame = document.createElement('canvas');
  const scale = Math.min(1, 800 / video.videoWidth);
  frame.width = Math.round(video.videoWidth * scale);
  frame.height = Math.round(video.videoHeight * scale);
  frame.getContext('2d').drawImage(video, 0, 0, frame.width, frame.height);
  return frame;
}

function infer(active, descriptors) {
  const task = inferenceTail.then(async () => {
    if (!active()) return null;
    const frame = takeFrame();
    const jpeg = await encodeJpeg(frame);
    if (!active()) return null;
    const result = await requestPython('/api/analyze?descriptor=' + Number(descriptors), jpeg, 'image/jpeg');
    return { frame, count: result.face_count, face: result.face };
  });
  inferenceTail = task.catch(() => {});
  return task;
}

function cameraIsActive(job) {
  return job === generation && Boolean(stream) && page === 'scan';
}

function startLiveExpressions(job) {
  const active = () => cameraIsActive(job);
  expressionState('Python моделіне қосылуда');
  async function tick() {
    if (!active()) return;
    let delay = 250;
    try {
      if (operation || document.hidden || video.readyState < 2) return;
      const analysis = await infer(() => active() && !operation, false);
      if (!active() || !analysis) return;
      const { frame, count, face } = analysis;
      if (count !== 1) {
        clearExpression();
        expressionState(count ? 'Бір адам ғана қалсын' : 'Бет табылмады');
        return;
      }
      const expression = classifyExpression(face);
      $('result-expression').textContent = expression.name;
      $('result-score').textContent = expression.score;
      expressionState('Тікелей талдау', true);
      showBox(frame, face.box);
    } catch {
      if (active()) {
        clearExpression();
        expressionState('Python талдауы қолжетімсіз');
        delay = 2200;
      }
    } finally {
      if (active()) liveTimer = setTimeout(tick, delay);
    }
  }
  liveTimer = setTimeout(tick, 0);
}

function jpegCrop(frame, box) {
  const buffer = Math.max(box.width, box.height) * 0.16;
  const left = Math.max(0, box.x - buffer);
  const top = Math.max(0, box.y - buffer);
  const width = Math.min(frame.width - left, box.width + buffer * 2);
  const height = Math.min(frame.height - top, box.height + buffer * 2);
  const crop = document.createElement('canvas');
  const scale = Math.min(1, 320 / Math.max(width, height));
  crop.width = Math.max(1, Math.round(width * scale));
  crop.height = Math.max(1, Math.round(height * scale));
  crop.getContext('2d').drawImage(frame, left, top, width, height, 0, 0, crop.width, crop.height);
  return encodeJpeg(crop);
}

function showBox(frame, box) {
  if (overlay.width !== frame.width) overlay.width = frame.width;
  if (overlay.height !== frame.height) overlay.height = frame.height;
  const ctx = overlay.getContext('2d');
  ctx.clearRect(0, 0, frame.width, frame.height);
  ctx.strokeStyle = '#94f3ba';
  ctx.lineWidth = 4;
  ctx.strokeRect(box.x, box.y, box.width, box.height);
  overlay.hidden = false;
}

async function analyze(enroll) {
  if (!stream || operation) return;
  const name = $('name').value.trim();
  const targetId = $('sample-target').value;
  if (enroll && ((!targetId && !name) || !$('consent').checked)) {
    labStatus('Профильді таңдап немесе атын жазып, қатысушының келісімін белгілеңіз.');
    return;
  }
  const job = generation;
  const active = () => cameraIsActive(job);
  operation = true;
  cameraUI();
  if (!enroll) clearIdentity();
  labStatus('Кадрды Python моделі талдап жатыр…');
  try {
    const analysis = await infer(active, true);
    if (!active() || !analysis) return;
    const { frame, count, face: result } = analysis;
    if (count !== 1) {
      throw new Error(count ? 'Кадрда бірнеше адам бар. Бір адам ғана қалсын.' : 'Бет табылмады. Камераға тура қарап, жарықты жақсартыңыз.');
    }
    const descriptor = Array.from(result.descriptor);
    if (enroll) {
      if (targetId) {
        const target = await withDatabase(['profiles'], 'readonly', tx => tx.objectStore('profiles').get(targetId));
        if (!target) throw new Error('Таңдалған профиль өшірілген.');
        if (sampleCount(target) >= maxSamples) throw new Error('Бұл профильдегі үлгі саны шегіне жетті.');
        const match = await matchProfile(descriptor, [target]);
        if (!active()) return;
        if (!match.id) throw new Error('Кадр таңдалған профильге сәйкес келмеді. Қатысушыны және жарықты тексеріңіз.');
        if (match.distance < .005) throw new Error('Бұл кадр сақталған үлгімен бірдей дерлік. Бетті сәл басқа бұрыштан түсіріңіз.');
        await updateProfile(targetId, profile => {
          if (sampleCount(profile) !== sampleCount(target)) throw new Error('Үлгілер өзгерді. Кадрды қайта түсіріңіз.');
          return { ...profile, samples: [...(profile.samples ?? []), descriptor] };
        }, 'Профильге бет үлгісі қосылды.');
      } else {
        const photo = await jpegCrop(frame, result.box);
        if (!active()) return;
        const profile = { id: crypto.randomUUID(), name, photo, descriptor, created: Date.now() };
        await withDatabase(['profiles', 'events'], 'readwrite', tx => {
          tx.objectStore('profiles').add(profile);
          tx.objectStore('events').add(eventRecord('profile', 'Профиль тіркелді.', profile.id));
        });
        await refresh();
      }
      if (!active()) return;
      $('name').value = '';
      $('consent').checked = false;
      labStatus(targetId ? 'Қосымша үлгі сақталды.' : 'Профиль сақталды. Енді профильді танып көріңіз.');
    } else {
      const currentProfiles = await withDatabase(['profiles'], 'readonly', tx => tx.objectStore('profiles').getAll());
      if (!active()) return;
      const match = await matchProfile(descriptor, currentProfiles);
      if (!active()) return;
      const profile = currentProfiles.find(entry => entry.id === match.id);
      const expression = classifyExpression(result);
      $('result-name').textContent = profile?.name || 'Белгісіз';
      $('result-distance').textContent = Number.isFinite(match.distance) ? match.distance.toFixed(3) : '—';
      const message = (profile ? 'Сәйкестік табылды' : 'Профиль танылмады') + ' · ' + expression.name + ' (' + expression.score + ')';
      await record('scan', message, profile?.id);
      if (!active()) return;
      labStatus(currentProfiles.length === 0 ? 'Салыстыру үшін алдымен профиль тіркеңіз.' :
        profile ? 'Талдау журналға жазылды.' : 'Жақындық шегі ' + match.threshold.toFixed(3) + '. Сәйкестік жоқ.');
    }
  } catch (error) {
    if (active()) await reportError(error.message || 'Кадрды талдау кезінде қате шықты.');
  } finally {
    if (active()) {
      operation = false;
      cameraUI();
    }
  }
}

function confirmAction(title, copy) {
  $('confirm-title').textContent = title;
  $('confirm-copy').textContent = copy;
  dialog.returnValue = '';
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'), { once: true });
    dialog.showModal();
  });
}

function normalized(value) {
  return value.trim().toLocaleLowerCase('kk-KZ');
}

function openRename(profile) {
  renamingProfile = profile;
  $('rename-name').value = profile.name;
  $('rename-status').hidden = true;
  renameDialog.showModal();
  $('rename-name').select();
}

async function saveRename(event) {
  event.preventDefault();
  const profile = renamingProfile;
  if (!profile || $('rename-save').disabled) return;
  const name = $('rename-name').value.trim();
  const status = $('rename-status');
  if (!name) {
    status.textContent = 'Профиль атын жазыңыз.';
    status.hidden = false;
    return;
  }
  if (name === profile.name) {
    renameDialog.close();
    return;
  }
  $('rename-save').disabled = $('rename-cancel').disabled = true;
  try {
    await updateProfile(profile.id, row => ({ ...row, name }), 'Профиль аты өзгертілді.');
    renameDialog.close();
    $('profile-search').focus();
    notify('Профиль аты сақталды.');
  } catch {
    status.textContent = 'Профиль атын сақтау мүмкін болмады.';
    status.hidden = false;
  } finally {
    $('rename-save').disabled = $('rename-cancel').disabled = false;
  }
}

function renderProfiles() {
  for (const url of photoUrls) URL.revokeObjectURL(url);
  photoUrls = [];
  const list = $('profile-list');
  list.replaceChildren();
  $('profile-toolbar').hidden = !profiles.length;
  if (!profiles.length) {
    const empty = element('div', undefined, 'empty');
    const link = element('a', 'Зертханаға өту', 'button');
    link.href = '#scan';
    empty.append(element('h2', 'Профильдер әлі жоқ'), element('p', 'Алғашқы профильді камера арқылы тіркей аласыз.'), link);
    list.append(empty);
    return;
  }
  const query = normalized($('profile-search').value);
  const shown = profiles.filter(profile => normalized(profile.name).includes(query));
  $('profile-results').textContent = shown.length + ' / ' + profiles.length + ' профиль';
  if (!shown.length) {
    list.append(element('p', 'Іздеу бойынша профиль табылмады.', 'empty'));
    return;
  }
  for (const profile of shown) {
    const card = element('article', undefined, 'profile');
    const img = element('img');
    img.src = URL.createObjectURL(profile.photo);
    photoUrls.push(img.src);
    img.alt = 'Профильдің тіркеу суреті';
    const rename = element('button', 'Атын өзгерту');
    rename.type = 'button';
    rename.addEventListener('click', () => openRename(profile));
    const add = element('button', 'Үлгі қосу');
    add.type = 'button';
    add.disabled = sampleCount(profile) >= maxSamples;
    add.addEventListener('click', () => {
      $('sample-target').value = profile.id;
      $('consent').checked = false;
      updateEnrollment();
      location.hash = 'scan';
    });
    const remove = element('button', 'Өшіру', 'danger');
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!await confirmAction('Профильді өшіру', '«' + profile.name + '» профилінің суреті мен барлық бет үлгісі жойылады.')) return;
      try {
        await withDatabase(['profiles', 'events'], 'readwrite', tx => {
          tx.objectStore('profiles').delete(profile.id);
          tx.objectStore('events').add(eventRecord('profile', 'Профиль өшірілді.'));
        });
        await refresh();
        notify('Профиль өшірілді.');
      } catch { notify('Профильді өшіру мүмкін болмады.'); }
    });
    const meta = element('div', undefined, 'profile-meta');
    meta.append(element('small', displayDate.format(profile.created)),
      element('span', sampleCount(profile) + ' үлгі', 'sample-count'));
    const actions = element('div', undefined, 'actions');
    actions.append(rename, add, remove);
    card.append(img, element('h2', profile.name), meta, actions);
    list.append(card);
  }
}

function dayKey(timestamp) {
  const time = new Date(timestamp);
  const month = String(time.getMonth() + 1).padStart(2, '0');
  const day = String(time.getDate()).padStart(2, '0');
  return time.getFullYear() + '-' + month + '-' + day;
}

function visibleEvents(names) {
  const filter = $('filter').value;
  const day = $('event-date').value;
  const query = normalized($('event-search').value);
  return events.filter(event =>
    (filter === 'all' || event.category === filter) &&
    (!day || dayKey(event.at) === day) &&
    (!query || normalized(eventCells(event, names).slice(1).join(' ')).includes(query)));
}

function eventCells(event, names) {
  const name = names.get(event.profileId);
  return [displayDate.format(event.at), categories[event.category], event.message + (name ? ' · ' + name : '')];
}

function renderJournal() {
  const body = $('events');
  body.replaceChildren();
  const names = new Map(profiles.map(profile => [profile.id, profile.name]));
  const visible = visibleEvents(names);
  $('event-results').textContent = visible.length + ' / ' + events.length + ' жазба';
  $('reset-filters').disabled = $('filter').value === 'all' && !$('event-date').value && !$('event-search').value;
  $('export').disabled = !visible.length;
  $('clear').disabled = !events.length;
  if (!visible.length) {
    const row = element('tr');
    const cell = element('td', 'Бұл сүзгі бойынша оқиға жоқ.');
    cell.colSpan = 3;
    row.append(cell);
    body.append(row);
  }
  for (const event of visible) {
    const row = element('tr');
    row.append(...eventCells(event, names).map(value => element('td', value)));
    body.append(row);
  }
}

function exportJournal() {
  const names = new Map(profiles.map(profile => [profile.id, profile.name]));
  const rows = [['Күні мен уақыты', 'Оқиға', 'Нәтиже'], ...visibleEvents(names).map(event => eventCells(event, names))];
  const csv = rows.map(row => row.map(csvField).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = 'beine-zhurnal.csv';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function clearJournal() {
  if (!await confirmAction('Журналды тазалау', 'Барлық журнал жазбасы өшіріледі.')) return;
  try {
    await withDatabase(['events'], 'readwrite', tx => tx.objectStore('events').clear());
    await refresh();
    notify('Журнал тазаланды.');
  } catch { notify('Журналды тазалау мүмкін болмады.'); }
}

function route() {
  const target = location.hash.slice(1);
  const next = pages.has(target) ? target : 'home';
  if (page === 'scan' && next !== page) stopCamera();
  page = next;
  document.querySelectorAll('.view').forEach(view => { view.hidden = view.id !== page; });
  document.querySelectorAll('nav a').forEach(link => {
    if (link.hash === '#' + page) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
  if (page === 'journal') renderJournal();
  if (page === 'profiles') renderProfiles();
  refresh().catch(() => {});
}

$('date').textContent = new Intl.DateTimeFormat('kk-KZ', dateParts).format(new Date());
$('camera-toggle').addEventListener('click', () => stream ? stopCamera() : startCamera());
$('recognize').addEventListener('click', () => analyze(false));
$('enroll').addEventListener('submit', event => { event.preventDefault(); analyze(true); });
$('sample-target').addEventListener('change', () => {
  $('consent').checked = false;
  updateEnrollment();
});
$('profile-search').addEventListener('input', renderProfiles);
$('new-profile').addEventListener('click', () => {
  $('sample-target').value = '';
  $('name').value = '';
  $('consent').checked = false;
  updateEnrollment();
});
$('rename-form').addEventListener('submit', saveRename);
$('rename-cancel').addEventListener('click', () => renameDialog.close());
renameDialog.addEventListener('cancel', event => {
  if ($('rename-save').disabled) event.preventDefault();
});
$('filter').addEventListener('change', renderJournal);
$('event-date').addEventListener('change', renderJournal);
$('event-search').addEventListener('input', renderJournal);
$('reset-filters').addEventListener('click', () => {
  $('filter').value = 'all';
  $('event-date').value = '';
  $('event-search').value = '';
  renderJournal();
});
$('export').addEventListener('click', exportJournal);
$('clear').addEventListener('click', clearJournal);
window.addEventListener('hashchange', route);
window.addEventListener('pagehide', () => stopCamera(false));
route();
