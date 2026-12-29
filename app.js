/*
 * 기니 뮤직 — 완전 로컬·프라이빗 뮤직 플레이어 (PWA)
 * · 음원 파일은 IndexedDB(이 브라우저)에만 저장 — 서버 전송 없음
 * · 단일 <audio> 요소 전환 · MediaSession · 지연 WebAudio EQ/FX · PWA 오프라인 셸
 * · v3.1.0 — SoundCloud 공식 Widget API(FINISH)로 임베드 트랙이 끝나면 현재 대기열의 다음 곡으로 자동 전환
 */
(function () {
  'use strict';
  const APP_VERSION = 'v3.1.0'; // 표시 버전 — sw.js CACHE_NAME('gini-music-v3.1')과 함께 올린다

  /* =========================================================
   * 0. 유틸
   * ======================================================= */
  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const uid = () => (self.crypto && crypto.randomUUID ? crypto.randomUUID() : 't-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
  const pad2 = (n) => (n < 10 ? '0' : '') + n;

  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h > 0 ? h + ':' + pad2(m) + ':' + pad2(s) : m + ':' + pad2(s);
  }
  function fmtDurLong(sec) {
    if (!isFinite(sec) || sec <= 0) return '0분';
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    if (h > 0) return h + '시간 ' + m + '분';
    if (m > 0) return m + '분';
    return sec + '초';
  }
  function fmtBytes(b) {
    if (!b || b < 0) return '0 B';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
    return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function shuffleArr(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function debounce(fn, ms) {
    let t = 0;
    return function () { const args = arguments; clearTimeout(t); t = setTimeout(() => fn.apply(this, args), ms); };
  }

  /* 토스트 */
  let toastTimer = 0;
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-on'), 2400);
  }

  /* =========================================================
   * 1. IndexedDB
   * ======================================================= */
  const DB_NAME = 'gini-music-db', DB_VER = 1;
  let db = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('audio')) d.createObjectStore('audio', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('covers')) d.createObjectStore('covers', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('playlists')) d.createObjectStore('playlists', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function idbReq(mode, store, fn) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req && 'result' in req ? req.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  const idbGetAll = (store) => idbReq('readonly', store, (s) => s.getAll());
  const idbGet = (store, key) => idbReq('readonly', store, (s) => s.get(key));
  const idbPut = (store, val) => idbReq('readwrite', store, (s) => s.put(val));
  const idbDel = (store, key) => idbReq('readwrite', store, (s) => s.delete(key));
  const idbClear = (store) => idbReq('readwrite', store, (s) => s.clear());

  /* =========================================================
   * 2. 상태 / 설정
   * ======================================================= */
  const DEFAULT_SETTINGS = {
    theme: 'hiphop',
    repeat: 'all',
    shuffle: false,
    speed: 1,
    eqPreset: 'off',
    eq: [0, 0, 0, 0, 0],
    bassBoost: 0,
    spatial: 0,
    allSort: 'added'
  };

  const state = {
    tracks: [],
    trackMap: new Map(),
    playlists: [],
    settings: Object.assign({}, DEFAULT_SETTINGS),
    coverUrls: new Map(),
    queue: [],
    qi: -1,
    currentId: null,
    countedId: null,
    playing: false,
    view: 'home',
    activePlId: null,
    searchQuery: '',
    listIds: {},
    ab: { a: null, b: null },
    sleep: { endsAt: 0, endOfTrack: false, timer: 0 },
    deferredPrompt: null,
    sharedMeta: { source: '', updatedAt: '', count: 0, added: 0, migrated: 0, skippedRemoved: 0 }
  };

  const saveSettings = debounce(() => {
    idbPut('meta', { key: 'settings', value: state.settings }).catch((e) => console.warn('settings save', e));
  }, 250);

  /* =========================================================
   * 3. 메타데이터 파서 (ID3v2 / ID3v1 / 파일명)
   * ======================================================= */
  function synchsafe(u8, p) {
    return ((u8[p] & 0x7f) << 21) | ((u8[p + 1] & 0x7f) << 14) | ((u8[p + 2] & 0x7f) << 7) | (u8[p + 3] & 0x7f);
  }
  function ascii(u8, p, len) {
    let s = '';
    for (let i = 0; i < len && p + i < u8.length; i++) s += String.fromCharCode(u8[p + i]);
    return s;
  }
  function deUnsync(bytes) {
    const out = new Uint8Array(bytes.length);
    let j = 0;
    for (let i = 0; i < bytes.length; i++) {
      out[j++] = bytes[i];
      if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i++;
    }
    return out.subarray(0, j);
  }
  function decodeLatinOrKr(bytes) {
    let hi = 0;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] >= 0x80) hi++;
    if (hi > 1) {
      try {
        const kr = new TextDecoder('euc-kr').decode(bytes);
        let hangul = 0, total = 0;
        for (const ch of kr) { if (ch.trim()) { total++; if (ch >= '\uac00' && ch <= '\ud7a3') hangul++; } }
        if (total && hangul / total > 0.45) return kr;
      } catch (e) { /* ignore */ }
    }
    try { return new TextDecoder('iso-8859-1').decode(bytes); } catch (e) { return ''; }
  }
  function decodeId3Text(u8) {
    if (!u8 || !u8.length) return '';
    const enc = u8[0];
    let body = u8.subarray(1);
    let str = '';
    try {
      if (enc === 0) str = decodeLatinOrKr(body);
      else if (enc === 1) {
        if (body.length >= 2) {
          const le = body[0] === 0xff && body[1] === 0xfe;
          const be = body[0] === 0xfe && body[1] === 0xff;
          if (le) str = new TextDecoder('utf-16le').decode(body.subarray(2));
          else if (be) str = new TextDecoder('utf-16be').decode(body.subarray(2));
          else str = new TextDecoder('utf-16le').decode(body);
        }
      } else if (enc === 2) str = new TextDecoder('utf-16be').decode(body);
      else str = new TextDecoder('utf-8').decode(body);
    } catch (e) { str = ''; }
    return str.replace(/\u0000+$/g, '').replace(/\u0000/g, ' ').trim();
  }
  function parseApic(u8) {
    if (!u8 || u8.length < 16) return null;
    const enc = u8[0];
    let p = 1;
    // MIME (latin1, null-terminated)
    let mime = '';
    while (p < u8.length && u8[p] !== 0 && mime.length < 40) { mime += String.fromCharCode(u8[p]); p++; }
    p++; // null
    if (p >= u8.length) return null;
    p++; // picture type
    // description (null-terminated in encoding)
    if (enc === 1 || enc === 2) {
      while (p + 1 < u8.length && !(u8[p] === 0 && u8[p + 1] === 0)) p += 2;
      p += 2;
    } else {
      while (p < u8.length && u8[p] !== 0) p++;
      p += 1;
    }
    if (p >= u8.length) return null;
    let data = u8.subarray(p);
    const png = data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
    const jpg = data[0] === 0xff && data[1] === 0xd8;
    if (!mime || mime === 'image/jpg' || mime === 'JPG') mime = png ? 'image/png' : jpg ? 'image/jpeg' : (mime || 'image/jpeg');
    if (!png && !jpg && !/image\//.test(mime)) return null;
    return { mime, bytes: data };
  }
  async function readID3v2(file) {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return null;
    const ver = head[3];
    const flags = head[5];
    const size = synchsafe(head, 6);
    const total = Math.min(file.size, 10 + size + ((ver === 4 && (flags & 0x10)) ? 10 : 0));
    let buf = new Uint8Array(await file.slice(0, total).arrayBuffer());
    if (ver === 2 || ver === 3 || ver === 4) { /* supported */ } else return null;
    let pos = 10;
    if (flags & 0x40) {
      if (ver === 3) {
        const es = ((buf[10] << 24) | (buf[11] << 16) | (buf[12] << 8) | buf[13]) >>> 0;
        pos = 10 + 4 + es;
      } else if (ver === 4) {
        pos = 10 + synchsafe(buf, 10);
      }
    }
    const out = { title: '', artist: '', album: '', cover: null };
    const wholeUnsync = (ver === 2 || ver === 3) && (flags & 0x80);
    const hLen = ver === 2 ? 6 : 10;
    let guard = 0;
    while (pos + hLen <= buf.length && guard++ < 200) {
      if (buf[pos] === 0) break;
      let id = '', fsize = 0, fflags = 0;
      if (ver === 2) {
        id = ascii(buf, pos, 3);
        fsize = (buf[pos + 3] << 16) | (buf[pos + 4] << 8) | buf[pos + 5];
      } else {
        id = ascii(buf, pos, 4);
        fsize = ver === 4 ? synchsafe(buf, pos + 4) : (((buf[pos + 4] << 24) | (buf[pos + 5] << 16) | (buf[pos + 6] << 8) | buf[pos + 7]) >>> 0);
        fflags = (buf[pos + 8] << 8) | buf[pos + 9];
        if (fflags & 0x0008) { pos += hLen + fsize; continue; } // compressed
      }
      if (fsize <= 0 || pos + hLen + fsize > buf.length + 2) break;
      let data = buf.subarray(pos + hLen, Math.min(buf.length, pos + hLen + fsize));
      if (wholeUnsync || (ver === 4 && (fflags & 0x0002))) data = deUnsync(data);
      if (id === 'TIT2' || id === 'TT2') out.title = decodeId3Text(data);
      else if (id === 'TPE1' || id === 'TP1') out.artist = decodeId3Text(data);
      else if (id === 'TALB' || id === 'TAL') out.album = decodeId3Text(data);
      else if (id === 'APIC' || id === 'PIC') {
        if (!out.cover) {
          if (id === 'PIC') {
            // v2.2: format(3) + type + desc + data
            if (data.length > 8) {
              const fmt = ascii(data, 1, 3).toUpperCase();
              out.cover = { mime: fmt === 'PNG' ? 'image/png' : 'image/jpeg', bytes: data.subarray(6) };
            }
          } else out.cover = parseApic(data);
        }
      }
      pos += hLen + fsize;
    }
    return out;
  }
  async function readID3v1(file) {
    if (file.size < 128) return null;
    const tail = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
    if (!(tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47)) return null; // TAG
    const cut = (p, n) => {
      let e = p;
      while (e < p + n && tail[e] !== 0) e++;
      return tail.slice(p, e);
    };
    const dec = (b) => { try { return new TextDecoder('euc-kr').decode(b).trim(); } catch (e) { return ''; } };
    return { title: dec(cut(3, 30)), artist: dec(cut(33, 30)), album: dec(cut(63, 30)) };
  }
  function parseFileName(name) {
    let base = String(name || '').replace(/\.[a-z0-9]{1,5}$/i, '').replace(/_/g, ' ').trim();
    base = base.replace(/^\[?\d{1,3}\]?[\s.\-]+(?=\S)/, '').trim();
    let artist = '', title = base;
    const m = base.match(/^(.{1,80}?)\s[-–—]\s(.+)$/);
    if (m) { artist = m[1].trim(); title = m[2].trim(); }
    return { title: title || base || '제목 없음', artist };
  }
  async function parseAudioMeta(file) {
    const fn = parseFileName(file.name);
    let meta = null;
    try { meta = await readID3v2(file); } catch (e) { console.warn('id3v2', e); }
    if (!meta || (!meta.title && !meta.artist && !meta.album)) {
      try { const v1 = await readID3v1(file); if (v1) meta = Object.assign({ title: '', artist: '', album: '', cover: null }, meta || {}, { title: (meta && meta.title) || v1.title, artist: (meta && meta.artist) || v1.artist, album: (meta && meta.album) || v1.album }); } catch (e) { /* ignore */ }
    }
    meta = meta || { title: '', artist: '', album: '', cover: null };
    return {
      title: (meta.title || fn.title || '제목 없음').trim(),
      artist: (meta.artist || fn.artist || '알 수 없음').trim(),
      album: (meta.album || '').trim(),
      cover: meta.cover || null
    };
  }
  function probeDuration(blob) {
    return new Promise((resolve) => {
      let url = '';
      try { url = URL.createObjectURL(blob); } catch (e) { resolve(0); return; }
      const a = new Audio();
      a.preload = 'metadata';
      let done = false;
      const finish = (d) => { if (done) return; done = true; try { a.removeAttribute('src'); a.load(); } catch (e) {} URL.revokeObjectURL(url); resolve(isFinite(d) && d > 0 ? d : 0); };
      a.onloadedmetadata = () => finish(a.duration);
      a.onerror = () => finish(0);
      setTimeout(() => finish(a.duration), 5000);
      a.src = url;
    });
  }
  const AUDIO_EXT = /\.(mp3|m4a|mp4|aac|wav|flac|ogg|oga|opus|weba|webm)$/i;
  function isAudioFile(f) {
    return (f.type && f.type.startsWith('audio/')) || AUDIO_EXT.test(f.name || '');
  }

  /* =========================================================
   * 3.5 외부 공식 임베드 (SoundCloud · Spotify)
   *  · 음원 추출·리핑·프록시 없음 — 각 서비스의 공식 oEmbed / iframe 위젯만 사용
   * ======================================================= */
  const SC_PLAYER_BASE = 'https://w.soundcloud.com/player/?url=';
  const SC_PLAYER_TAIL = '&color=%231ed760&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false&visual=true';
  const SP_EMBED_TAIL = '?utm_source=generator&theme=0';

  const DEFAULT_EXTERNAL_TRACKS = [
    {
      id: 'sc-default-hanbeondeo', source: 'soundcloud',
      title: '한번더!', artist: 'VINXEN',
      sourceUrl: 'https://soundcloud.com/kiff_vincentius/nyyuhxpriytw',
      embedSrc: 'https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F866089297&color=%231ed760&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false&visual=true',
      artworkUrl: 'https://i1.sndcdn.com/artworks-McVQ8vZTeR4ygu8k-siEuxA-t500x500.jpg',
      extId: '866089297'
    },
    {
      id: 'sc-default-woolwool', source: 'soundcloud',
      title: '14. 우울함의 손을 잡고서', artist: 'VINXEN',
      sourceUrl: 'https://soundcloud.com/kiff_vincentius/exee7e1e3yr1',
      embedSrc: 'https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F611686743&color=%231ed760&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false&visual=true',
      artworkUrl: '',
      extId: '611686743'
    },
    {
      id: 'sc-default-sokjjaba', source: 'soundcloud',
      title: '속이 좁아 미안해', artist: 'VINXEN',
      sourceUrl: 'https://soundcloud.com/kiff_vincentius/fsgswtsxhyif',
      embedSrc: 'https://w.soundcloud.com/player/?url=https%3A%2F%2Fapi.soundcloud.com%2Ftracks%2F706090156&color=%231ed760&auto_play=false&hide_related=true&show_comments=false&show_user=true&show_reposts=false&show_teaser=false&visual=true',
      artworkUrl: 'https://i1.sndcdn.com/artworks-000627696076-b6lbjg-t500x500.jpg',
      extId: '706090156'
    },
    {
      id: 'sp-default-se', source: 'spotify',
      title: '\u3164', artist: 'Spotify 플레이리스트', // U+3164 한글 채움 문자 — Spotify 플레이리스트 표시 이름
      sourceUrl: 'https://open.spotify.com/playlist/0kedPZofh0gHZrj6i9RVjk',
      embedSrc: 'https://open.spotify.com/embed/playlist/0kedPZofh0gHZrj6i9RVjk?utm_source=generator&theme=0',
      artworkUrl: 'https://mosaic.scdn.co/300/ab67616d00001e022e60c813d04d2de52a7568e3ab67616d00001e023727747677b081c7d8c126f2ab67616d00001e02400c4b48052c255cb31d11a2ab67616d00001e02b11606d89d1fa2b48259e24f',
      extId: '0kedPZofh0gHZrj6i9RVjk', extType: 'playlist'
    }
  ];

  function isExtTrack(t) { return !!(t && (t.source === 'soundcloud' || t.source === 'spotify')); }
  function providerLabel(t) { return t && t.source === 'spotify' ? 'Spotify' : 'SoundCloud'; }

  /* SC / SP 배지 + 트랙 제목 HTML */
  function extBadge(t) {
    if (!isExtTrack(t)) return '';
    return '<span class="ext-badge ' + (t.source === 'spotify' ? 'sp' : 'sc') + '">' + (t.source === 'spotify' ? 'SP' : 'SC') + '</span>';
  }
  function trackTitleHtml(t) { return '<span class="trow-title">' + extBadge(t) + esc(t.title) + '</span>'; }
  function trackSubText(t) {
    if (isExtTrack(t)) {
      const suffix = providerLabel(t) + (t.source === 'spotify' && t.extType && t.extType !== 'track' ? ' ' + (t.extType === 'playlist' ? '플레이리스트' : '앨범') : ' 임베드');
      if (t.source === 'spotify' && t.extType === 'playlist' && t.artist === 'Spotify 플레이리스트') return 'Spotify 플레이리스트';
      if (t.source === 'spotify' && t.extType === 'album' && t.artist === 'Spotify 앨범') return 'Spotify 앨범';
      return [t.artist || '알 수 없음', suffix].filter(Boolean).join(' · ');
    }
    return [t.artist || '알 수 없음', t.album].filter(Boolean).join(' · ');
  }
  function trackDurText(t) { return isExtTrack(t) ? '' : fmtTime(t.duration); }
  function coverSrc(t) {
    if (!t) return '';
    const u = state.coverUrls.get(t.id);
    if (u) return u;
    if (t.source === 'soundcloud' || t.source === 'spotify') return t.artworkUrl || '';
    return '';
  }
  function coverInner(t) {
    const u = coverSrc(t);
    if (u) return '<img src="' + esc(u) + '" alt="" loading="lazy" decoding="async">';
    if (isExtTrack(t)) return '<span class="cov-fallback ext-cov ' + (t.source === 'spotify' ? 'sp-cov' : 'sc-cov') + '" aria-hidden="true">' + (t.source === 'spotify' ? 'SP' : '☁') + '</span>';
    return '<span class="cov-fallback" aria-hidden="true">♪</span>';
  }

  /* URL 정규화 */
  function normalizeScUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch (e) { return ''; }
    if (!/^([a-z0-9-]+\.)*soundcloud\.com$/i.test(u.hostname)) return '';
    if (!u.pathname || u.pathname === '/') return '';
    u.protocol = 'https:';
    return u.href;
  }
  function parseSpotifyUrl(raw) {
    let s = String(raw || '').trim();
    if (!s) return null;
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let u;
    try { u = new URL(s); } catch (e) { return null; }
    if (u.hostname.toLowerCase() !== 'open.spotify.com') return null;
    const m = /^\/(?:intl-[a-z]{2}\/)?(track|album|playlist)\/([A-Za-z0-9]+)\/?$/i.exec(u.pathname);
    if (!m) return null;
    return { type: m[1].toLowerCase(), id: m[2], sourceUrl: 'https://open.spotify.com/' + m[1].toLowerCase() + '/' + m[2] };
  }
  function buildScEmbedSrc(apiOrPageUrl) {
    return SC_PLAYER_BASE + encodeURIComponent(apiOrPageUrl) + SC_PLAYER_TAIL;
  }
  function buildSpotifyEmbedSrc(type, id) {
    return 'https://open.spotify.com/embed/' + type + '/' + id + SP_EMBED_TAIL;
  }
  function extEmbedSrcFor(t, autoplay) {
    if (t.source === 'spotify') return t.embedSrc || buildSpotifyEmbedSrc(t.extType || 'track', t.extId || '');
    return String(t.embedSrc || buildScEmbedSrc(t.sourceUrl || '')).replace(/auto_play=(true|false)/, 'auto_play=' + (autoplay ? 'true' : 'false'));
  }

  /* 공식 oEmbed 조회 — SoundCloud / Spotify */
  async function fetchScOembed(url) {
    const res = await fetch('https://soundcloud.com/oembed?format=json&url=' + encodeURIComponent(url));
    if (!res.ok) throw new Error('soundcloud oembed ' + res.status);
    const j = await res.json();
    let iframeSrc = '';
    const m = /src=["']([^"']+)["']/i.exec(j.html || '');
    if (m) iframeSrc = m[1].replace(/&amp;/g, '&');
    let apiUrl = '';
    try { apiUrl = new URL(iframeSrc).searchParams.get('url') || ''; } catch (e) {}
    if (!apiUrl) apiUrl = url;
    let title = String(j.title || '').normalize('NFC').trim();
    const author = String(j.author_name || '').normalize('NFC').trim();
    if (author && title.toLowerCase().endsWith(' by ' + author.toLowerCase())) title = title.slice(0, title.length - (' by ' + author).length).trim();
    const idm = /tracks\/(\d+)/.exec(apiUrl);
    let art = String(j.thumbnail_url || '');
    if (/fb_placeholder/i.test(art) || /default_artwork/i.test(art)) art = ''; // 기본 플레이스홀더 대신 깔끔한 기본 커버 표시
    return {
      source: 'soundcloud', sourceUrl: url, embedSrc: buildScEmbedSrc(apiUrl),
      artworkUrl: art, title: title || '제목 없음', artist: author || '알 수 없음',
      extId: idm ? idm[1] : '', extType: ''
    };
  }
  async function fetchSpotifyOembed(sp) {
    const res = await fetch('https://open.spotify.com/oembed?url=' + encodeURIComponent(sp.sourceUrl));
    if (!res.ok) throw new Error('spotify oembed ' + res.status);
    const j = await res.json();
    let title = String(j.title || '').normalize('NFC').trim();
    // 트랙 oEmbed 제목은 보통 곡 제목만 오고 보컬 아티스트는 오지 않는다 → 직접 입력 가능
    return {
      source: 'spotify', sourceUrl: sp.sourceUrl, embedSrc: buildSpotifyEmbedSrc(sp.type, sp.id),
      artworkUrl: j.thumbnail_url || '', title: title || '제목 없음', artist: '',
      extId: sp.id, extType: sp.type
    };
  }
  async function resolveExternalLink(raw) {
    const rawTrim = String(raw || '').trim();
    if (!rawTrim) throw new Error('empty');
    const sp = parseSpotifyUrl(rawTrim);
    if (sp) {
      const info = await fetchSpotifyOembed(sp);
      return info;
    }
    const scUrl = normalizeScUrl(rawTrim);
    if (scUrl) {
      const info = await fetchScOembed(scUrl);
      return info;
    }
    throw new Error('unsupported');
  }
  function buildFallbackExtInfo(raw) {
    const rawTrim = String(raw || '').trim();
    const sp = parseSpotifyUrl(rawTrim);
    if (sp) {
      return { source: 'spotify', sourceUrl: sp.sourceUrl, embedSrc: buildSpotifyEmbedSrc(sp.type, sp.id), artworkUrl: '', title: '', artist: '', extId: sp.id, extType: sp.type };
    }
    const scUrl = normalizeScUrl(rawTrim);
    if (scUrl) {
      return { source: 'soundcloud', sourceUrl: scUrl, embedSrc: buildScEmbedSrc(scUrl), artworkUrl: '', title: '', artist: '', extId: '', extType: '' };
    }
    return null;
  }
  function findDuplicateExtTrack(info) {
    if (!info) return null;
    return state.tracks.find((t) => isExtTrack(t) && (
      (info.sourceUrl && t.sourceUrl === info.sourceUrl) ||
      (info.source && t.source === info.source && info.extId && t.extId === info.extId)
    )) || null;
  }

  /* ---------------------------------------------------------
   * v3.1 SoundCloud 공식 Widget API — 임베드 트랙이 끝나면 자동으로 다음 곡
   *  · https://w.soundcloud.com/player/api.js (index.html 에서 defer 로드)
   *  · 오프라인·차단으로 api.js 가 없으면 window.SC 가드로 조용히 건너뛴다
   *  · READY 에서 widget.play() 를 한 번 더 시도 (autoplay 거부는 조용히 무시)
   *  · FINISH 를 받으면 현재 대기열(전체·플리·셔플·반복)을 존중하는 nextTrack(true) 호출
   * ------------------------------------------------------- */
  let scWidget = null;
  let scWidgetFrame = null;

  function scWidgetApiReady() {
    return !!(window.SC && typeof window.SC.Widget === 'function' && window.SC.Widget.Events);
  }

  /* 기존 widget 리스너 정리 — iframe 을 지우기 전에 호출 */
  function unbindScWidget() {
    const w = scWidget;
    scWidget = null;
    scWidgetFrame = null;
    if (!w) return;
    try {
      const Ev = window.SC && window.SC.Widget && window.SC.Widget.Events;
      if (Ev && typeof w.unbind === 'function') {
        w.unbind(Ev.FINISH);
        w.unbind(Ev.READY);
      }
    } catch (e) { console.warn('SC widget unbind 실패', e); }
  }

  function bindScWidget(iframe, t, wantPlay) {
    if (!scWidgetApiReady()) return;
    try {
      const Ev = window.SC.Widget.Events;
      const widget = window.SC.Widget(iframe);
      scWidget = widget;
      scWidgetFrame = iframe;
      widget.bind(Ev.READY, function () {
        if (scWidget !== widget || scWidgetFrame !== iframe) return;
        if (!wantPlay) return;
        try {
          const ret = widget.play();
          if (ret && typeof ret.catch === 'function') ret.catch(function () {});
        } catch (e) { /* 브라우저 autoplay 정책 거부 등은 조용히 무시 */ }
      });
      widget.bind(Ev.FINISH, function () {
        if (scWidget !== widget || scWidgetFrame !== iframe) return;
        if (state.currentId !== t.id) return;
        handleExtFinish();
      });
    } catch (e) {
      console.warn('SC widget bind 실패', e);
    }
  }

  /* SoundCloud 임베드 트랙이 끝(FINISH)났을 때 — 로컬 <audio> ended 와 같은 규칙 */
  function handleExtFinish() {
    const t = state.trackMap.get(state.currentId);
    if (state.sleep.endOfTrack) {
      state.sleep.endOfTrack = false;
      clearSleep(false);
      toast('취침 타이머 — 곡이 끝나서 재생을 멈췄어요');
      updateSleepUI();
      return;
    }
    if (t) { t.lastPlayedAt = Date.now(); idbPut('tracks', t).catch(() => {}); }
    nextTrack(true);
  }

  /* 공식 iframe 마운트 — 하단 미니 ↔ 지금 재생 도크 (같은 iframe 을 CSS 로만 이동) */
  let extFrameEl = null;
  function mountExtFrame(t, autoplay) {
    const wrap = $('extFrameWrap');
    const dock = $('extDock');
    if (!wrap || !dock || !isExtTrack(t)) return;
    /* v3.1: 이전 widget 리스너를 먼저 정리한 뒤 iframe 교체 */
    unbindScWidget();
    wrap.innerHTML = '';
    const iframe = document.createElement('iframe');
    iframe.className = 'ext-frame';
    iframe.setAttribute('scrolling', 'no');
    iframe.setAttribute('frameborder', 'no');
    if (t.source === 'spotify') {
      iframe.setAttribute('title', (t.title || 'Spotify') + ' — Spotify 공식 플레이어');
      iframe.setAttribute('allow', 'autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture');
      iframe.src = extEmbedSrcFor(t, false);
    } else {
      iframe.setAttribute('title', (t.title || 'SoundCloud') + ' — SoundCloud 공식 플레이어');
      iframe.setAttribute('allow', 'autoplay; encrypted-media; fullscreen');
      iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation');
      iframe.src = extEmbedSrcFor(t, autoplay !== false);
    }
    wrap.appendChild(iframe);
    extFrameEl = iframe;
    /* v3.1: SoundCloud 공식 Widget API 바인딩 — FINISH → 자동 다음 곡, READY → widget.play() */
    if (t.source === 'soundcloud') bindScWidget(iframe, t, autoplay !== false);
    dock.hidden = false;
    dock.classList.toggle('is-spotify', t.source === 'spotify');
    dock.classList.toggle('is-spotify-long', t.source === 'spotify' && t.extType !== 'track');
    dock.classList.toggle('is-soundcloud', t.source === 'soundcloud');
    const badge = $('extDockBadge');
    if (badge) { badge.textContent = t.source === 'spotify' ? 'SP' : 'SC'; badge.className = 'ext-dock-badge ' + (t.source === 'spotify' ? 'sp' : 'sc'); }
    const titleEl = $('extDockTitle');
    if (titleEl) {
      const visibleTitle = String(t.title || '').replace(/[\u3164\u200b\s]/g, '');
      const label = visibleTitle ? ((t.title || '') + (t.artist ? ' — ' + t.artist : '')) : (t.artist || (t.source === 'spotify' ? 'Spotify 플레이리스트' : '외부 임베드'));
      titleEl.textContent = label;
    }
    document.body.classList.add('ext-on');
    document.body.classList.toggle('ext-spotify', t.source === 'spotify');
  }
  function unmountExtFrame() {
    unbindScWidget();
    const wrap = $('extFrameWrap');
    if (wrap) wrap.innerHTML = '';
    extFrameEl = null;
    const dock = $('extDock');
    if (dock) { dock.hidden = true; dock.classList.remove('is-spotify', 'is-spotify-long', 'is-soundcloud'); }
    document.body.classList.remove('ext-on', 'ext-spotify');
  }

  /* ---------------------------------------------------------
   * v3 공유 임베드 목록 (shared-embeds.json)
   *  · 앱 실행 시 ./shared-embeds.json 을 받아 없는 공식 임베드를 자동 병합
   *  · 오프라인/실패 시 내장 DEFAULT_EXTERNAL_TRACKS 폴백
   *  · 삭제 플래그(meta.sc_removed_ids)에 있으면 재추가하지 않는다
   *  · 공식 임베드 링크(SoundCloud·Spotify)만 주고받는다 — MP3 파일은 절대 포함되지 않음
   * ------------------------------------------------------- */
  const SHARED_EMBEDS_URL = './shared-embeds.json';
  const SHARED_TITLE_FIX = '\u3164'; // ㅤ (U+3164 한글 채움 문자) — Spotify 플레이리스트 표시 이름
  const SHARED_SPOTIFY_PLAYLIST_ID = '0kedPZofh0gHZrj6i9RVjk';

  function simpleHash(s) {
    let h = 0;
    s = String(s || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return Math.abs(h).toString(36);
  }

  /* 외부에서 받은 공유 목록 항목 하나를 안전하게 정규화 (공식 호스트만 허용) */
  function normalizeSharedEmbedItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw.source === 'spotify' ? 'spotify' : raw.source === 'soundcloud' ? 'soundcloud' : '';
    if (!source) return null;
    let sourceUrl = String(raw.sourceUrl || '').trim();
    let embedSrc = String(raw.embedSrc || '').trim();
    let extId = String(raw.extId || '').trim();
    let extType = String(raw.extType || '').trim();
    if (source === 'spotify') {
      const sp = sourceUrl ? parseSpotifyUrl(sourceUrl) : null;
      if (sp) { extId = extId || sp.id; extType = extType || sp.type; sourceUrl = sp.sourceUrl; }
      if (!embedSrc && extId) embedSrc = buildSpotifyEmbedSrc(extType || 'track', extId);
      const em = /^https:\/\/open\.spotify\.com\/embed\/(track|album|playlist)\/([A-Za-z0-9]+)\/?(\?[^\s]*)?$/i.exec(embedSrc);
      if (!em) return null;
      extType = extType || em[1].toLowerCase();
      extId = extId || em[2];
      if (!sourceUrl) sourceUrl = 'https://open.spotify.com/' + em[1].toLowerCase() + '/' + em[2];
    } else {
      sourceUrl = normalizeScUrl(sourceUrl) || sourceUrl;
      if (!embedSrc && sourceUrl) embedSrc = buildScEmbedSrc(sourceUrl);
      if (!/^https:\/\/w\.soundcloud\.com\/player\//i.test(embedSrc)) return null;
      if (!extId) {
        try { const api = new URL(embedSrc).searchParams.get('url') || ''; const m = /tracks\/(\d+)/.exec(api); if (m) extId = m[1]; } catch (e) {}
        if (!extId) { const m2 = /tracks%2F(\d+)/i.exec(embedSrc); if (m2) extId = m2[1]; }
      }
    }
    if (!sourceUrl && !embedSrc) return null;
    const rawTitle = typeof raw.title === 'string' ? raw.title : '';
    let title = rawTitle.trim();
    if (!title) title = rawTitle === SHARED_TITLE_FIX ? SHARED_TITLE_FIX : '제목 없음';
    if (title.length > 200) title = title.slice(0, 200);
    let artist = String(raw.artist || '').trim().slice(0, 200);
    if (!artist) artist = source === 'spotify' ? (extType === 'playlist' ? 'Spotify 플레이리스트' : extType === 'album' ? 'Spotify 앨범' : 'Spotify') : '알 수 없음';
    let artworkUrl = String(raw.artworkUrl || '').trim();
    if (!/^https:\/\//i.test(artworkUrl)) artworkUrl = '';
    let id = String(raw.id || '').trim();
    if (!id) id = (source === 'spotify' ? 'sp-' : 'sc-') + 'shared-' + (extId || simpleHash(sourceUrl || embedSrc));
    return {
      id, source, title, artist,
      sourceUrl: source === 'soundcloud' ? buildScApiPageOrSource(sourceUrl, embedSrc) : sourceUrl,
      embedSrc, artworkUrl, extId, extType
    };
  }
  /* SoundCloud: sourceUrl 이 없으면 임베드의 api url 에서 원본 트랙 링크를 유추 */
  function buildScApiPageOrSource(sourceUrl, embedSrc) {
    if (sourceUrl) return sourceUrl;
    try {
      const api = new URL(embedSrc).searchParams.get('url') || '';
      const m = /api\.soundcloud\.com\/tracks\/(\d+)/.exec(api);
      if (m) return 'https://api.soundcloud.com/tracks/' + m[1];
    } catch (e) {}
    return '';
  }

  function findSharedExisting(it) {
    if (!it) return null;
    return state.tracks.find((t) => isExtTrack(t) && (
      (it.id && t.id === it.id) ||
      (it.sourceUrl && t.sourceUrl === it.sourceUrl) ||
      (t.source === it.source && it.extId && t.extId === it.extId)
    )) || null;
  }
  function nextSharedTrackId(it) {
    let id = it.id;
    if (state.trackMap.has(id)) {
      const holder = state.trackMap.get(id);
      if (!(isExtTrack(holder) && ((it.sourceUrl && holder.sourceUrl === it.sourceUrl) || (holder.source === it.source && it.extId && holder.extId === it.extId)))) {
        id = (it.source === 'spotify' ? 'sp-' : 'sc-') + 'shared-' + uid();
      }
    }
    return id;
  }
  function trackFromSharedItem(it, addedAt, builtin) {
    return {
      id: nextSharedTrackId(it), source: it.source, title: it.title, artist: it.artist, album: '',
      sourceUrl: it.sourceUrl || '', embedSrc: it.embedSrc || '', artworkUrl: it.artworkUrl || '',
      extId: it.extId || '', extType: it.extType || '',
      fileName: '', mime: it.source, size: 0, duration: 0,
      addedAt, lastPlayedAt: null, playCount: 0, liked: false, lyrics: '', hasCover: false,
      defaultExt: !!builtin, shared: true
    };
  }

  /* '세' 로 저장돼 있던 Spotify 플레이리스트 제목을 'ㅤ'(U+3164)로 옮긴다 */
  async function migrateSpotifyPlaylistTitle() {
    let migrated = 0;
    for (const t of state.tracks) {
      if (!isExtTrack(t) || t.source !== 'spotify') continue;
      const matches = (t.extId === SHARED_SPOTIFY_PLAYLIST_ID) || /0kedPZofh0gHZrj6i9RVjk/.test(t.sourceUrl || '') || /0kedPZofh0gHZrj6i9RVjk/.test(t.embedSrc || '');
      if (matches && t.title === '세') {
        t.title = SHARED_TITLE_FIX;
        try { await idbPut('tracks', t); } catch (e) { console.warn('title migrate', e); }
        migrated++;
      }
    }
    return migrated;
  }

  async function syncSharedEmbeds() {
    let res = null;
    try {
      const r = await fetch(SHARED_EMBEDS_URL + '?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) throw new Error('shared-embeds ' + r.status);
      res = await r.json();
    } catch (e) { console.warn('shared-embeds fetch 실패 — 내장 기본값 폴백', e); res = null; }

    let list = [];
    let source = 'builtin';
    let updatedAt = '';
    if (res && Array.isArray(res.items)) {
      source = 'json';
      updatedAt = String(res.updatedAt || '');
      list = res.items.map(normalizeSharedEmbedItem).filter(Boolean);
    } else {
      source = 'builtin';
      list = DEFAULT_EXTERNAL_TRACKS.map(normalizeSharedEmbedItem).filter(Boolean);
    }

    const migrated = await migrateSpotifyPlaylistTitle();

    let removed = [];
    try { const m = await idbGet('meta', 'sc_removed_ids'); if (m && Array.isArray(m.value)) removed = m.value.slice(); } catch (e) {}

    const base = Date.now() - 10000;
    let added = 0, skippedRemoved = 0;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (removed.indexOf(it.id) >= 0) { skippedRemoved++; continue; }
      const ex = findSharedExisting(it);
      if (ex) {
        // 한 번 공유 목록에서 받은 기본 임베드 표시(삭제 시 재추가 방지용)
        if (!ex.shared && (ex.id === it.id || (DEFAULT_EXTERNAL_TRACKS.some((d) => d.id === ex.id)))) { ex.shared = true; try { await idbPut('tracks', ex); } catch (e) {} }
        continue;
      }
      const track = trackFromSharedItem(it, base + (list.length - i) * 1000, source !== 'json');
      try { await idbPut('tracks', track); } catch (e) { console.warn('shared embed add', e); }
      state.tracks.push(track);
      state.trackMap.set(track.id, track);
      added++;
    }
    if (added) sortTracks();
    state.sharedMeta = { source, updatedAt, count: list.length, added, migrated, skippedRemoved };
    return state.sharedMeta;
  }

  async function rememberDefaultExtRemoved(id) {
    try {
      const m = await idbGet('meta', 'sc_removed_ids');
      const arr = (m && Array.isArray(m.value)) ? m.value.slice() : [];
      if (arr.indexOf(id) < 0) arr.push(id);
      await idbPut('meta', { key: 'sc_removed_ids', value: arr });
    } catch (e) { console.warn('removed flag', e); }
  }
  function isDefaultExtTrack(t) {
    return !!(t && (t.defaultExt || t.shared || DEFAULT_EXTERNAL_TRACKS.some((d) => d.id === t.id)));
  }

  /* ---------- 공유 목록 내보내기 / 가져오기 (공식 임베드 링크만, MP3 파일 절대 제외) ---------- */
  function buildSharedEmbedsPayload() {
    const items = state.tracks.filter(isExtTrack).map((t) => ({
      id: t.id, source: t.source, title: t.title || '', artist: t.artist || '',
      sourceUrl: t.sourceUrl || '', embedSrc: t.embedSrc || '', artworkUrl: t.artworkUrl || '',
      extId: t.extId || '', extType: t.extType || ''
    }));
    return {
      version: 1,
      updatedAt: new Date().toISOString(),
      app: 'gini-music',
      note: '기니 뮤직 공유 임베드 목록 — SoundCloud·Spotify 공식 임베드 링크만 담겨 있어요. MP3 음원 파일은 포함되지 않습니다.',
      items
    };
  }
  async function exportSharedEmbeds() {
    const payload = buildSharedEmbedsPayload();
    const text = JSON.stringify(payload, null, 2);
    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); copied = true; }
    } catch (e) { copied = false; }
    try {
      const blob = new Blob([text], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'gini-shared-embeds-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 4000);
    } catch (e) { console.warn('shared export download', e); }
    const n = payload.items.length;
    toast(n ? '📤 공유 임베드 ' + n + '개 내보냈어요 (' + (copied ? 'JSON 복사·다운로드' : 'JSON 다운로드') + ') — MP3 파일은 포함되지 않아요'
           : '내보낼 공식 임베드가 없어요');
    return payload;
  }
  async function importSharedEmbedsText(text) {
    let data = null;
    try { data = JSON.parse(String(text || '')); } catch (e) { toast('공유 목록 JSON을 읽을 수 없어요'); return null; }
    const rawItems = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
    if (!rawItems) { toast('공유 임베드 목록 파일이 아니에요 (items 배열 없음)'); return null; }
    const items = rawItems.map(normalizeSharedEmbedItem).filter(Boolean);
    if (!items.length) { toast('가져올 수 있는 공식 임베드 링크가 없어요'); return null; }
    let removed = [];
    try { const m = await idbGet('meta', 'sc_removed_ids'); if (m && Array.isArray(m.value)) removed = m.value.slice(); } catch (e) {}
    const base = Date.now();
    let added = 0, updated = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (findSharedExisting(it)) { updated++; continue; }
      const track = trackFromSharedItem(it, base + (items.length - i) * 1000, false);
      try { await idbPut('tracks', track); } catch (e) { console.warn('shared import add', e); }
      state.tracks.push(track);
      state.trackMap.set(track.id, track);
      added++;
    }
    const importedIds = new Set(items.map((it) => it.id));
    if (removed.some((id) => importedIds.has(id))) {
      try { await idbPut('meta', { key: 'sc_removed_ids', value: removed.filter((id) => !importedIds.has(id)) }); } catch (e) {}
    }
    if (added) sortTracks();
    refreshAll();
    toast('📥 공유 목록에서 임베드 ' + added + '개를 가져왔어요' + (updated ? ' · 이미 있던 ' + updated + '개 유지' : '') + ' (MP3 파일 없음)');
    return { added, updated, total: items.length };
  }
  async function importSharedEmbedsFile(file) {
    if (!file) return null;
    let text = '';
    try { text = await file.text(); } catch (e) { toast('파일을 읽을 수 없어요'); return null; }
    return importSharedEmbedsText(text);
  }

  /* =========================================================
   * 4. 커버 / 트랙 목록 정렬
   * ======================================================= */
  function sortTracks() {
    state.tracks.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    state.tracks.forEach((t) => state.trackMap.set(t.id, t));
  }
  function sortTracksBy(mode) {
    const arr = state.tracks.slice();
    if (mode === 'title') arr.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ko'));
    else if (mode === 'artist') arr.sort((a, b) => (a.artist || '').localeCompare(b.artist || '', 'ko') || (a.title || '').localeCompare(b.title || '', 'ko'));
    else if (mode === 'plays') arr.sort((a, b) => (b.playCount || 0) - (a.playCount || 0) || (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0));
    else arr.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    return arr;
  }

  /* =========================================================
   * 5. 트랙 행 템플릿
   * ======================================================= */
  const eqOverlay = (cur) => (cur ? '<span class="t-eq" aria-hidden="true"><i></i><i></i><i></i></span>' : '');
  function trackRow(t, opts) {
    opts = opts || {};
    const cur = state.currentId === t.id;
    return '<li class="trow' + (cur ? ' is-cur' : '') + (isExtTrack(t) ? ' is-ext' : '') + '" data-id="' + t.id + '">' +
      (opts.rank ? '<span class="rank' + (opts.rank <= 3 ? ' is-top' : '') + '">' + opts.rank + '</span>' : '') +
      '<button type="button" class="trow-main" data-act="play-row" data-id="' + t.id + '" data-ctx="' + esc(opts.ctx || '') + '">' +
        '<span class="trow-cover">' + coverInner(t) + eqOverlay(cur) + '</span>' +
        '<span class="trow-text">' + trackTitleHtml(t) + '<span class="trow-sub">' + esc(trackSubText(t)) + '</span></span>' +
      '</button>' +
      '<span class="trow-dur">' + trackDurText(t) + '</span>' +
      '<button type="button" class="trow-ico like-btn' + (t.liked ? ' is-on' : '') + '" data-act="like" data-id="' + t.id + '" aria-label="좋아요" aria-pressed="' + (!!t.liked) + '">' +
        '<svg class="ic ic-line" aria-hidden="true"><use href="#i-heart-o"></use></svg><svg class="ic ic-fill" aria-hidden="true"><use href="#i-heart"></use></svg></button>' +
      '<button type="button" class="trow-ico" data-act="menu" data-id="' + t.id + '" aria-label="곡 메뉴"><svg class="ic" aria-hidden="true"><use href="#i-more"></use></svg></button>' +
    '</li>';
  }
  function plTrackRow(t, i, pl, total) {
    const cur = state.currentId === t.id;
    return '<li class="trow' + (cur ? ' is-cur' : '') + (isExtTrack(t) ? ' is-ext' : '') + '" data-id="' + t.id + '">' +
      '<button type="button" class="trow-main" data-act="play-row" data-id="' + t.id + '" data-ctx="pl:' + pl.id + '">' +
        '<span class="trow-cover">' + coverInner(t) + eqOverlay(cur) + '</span>' +
        '<span class="trow-text">' + trackTitleHtml(t) + '<span class="trow-sub">' + esc(trackSubText(t)) + '</span></span>' +
      '</button>' +
      '<span class="trow-dur">' + trackDurText(t) + '</span>' +
      '<div class="pd-tools">' +
        '<button type="button" class="trow-ico" data-act="pl-up" data-id="' + t.id + '"' + (i === 0 ? ' disabled' : '') + ' aria-label="위로"><svg class="ic" aria-hidden="true"><use href="#i-up"></use></svg></button>' +
        '<button type="button" class="trow-ico" data-act="pl-down" data-id="' + t.id + '"' + (i === total - 1 ? ' disabled' : '') + ' aria-label="아래로"><svg class="ic" aria-hidden="true"><use href="#i-down"></use></svg></button>' +
        '<button type="button" class="trow-ico" data-act="pl-remove" data-id="' + t.id + '" aria-label="곡 빼기"><svg class="ic" aria-hidden="true"><use href="#i-close"></use></svg></button>' +
      '</div>' +
    '</li>';
  }

  /* =========================================================
   * 6. 렌더링 — 홈 / 보관함 / 플리 상세 / 검색 / 설정
   * ======================================================= */
  function renderHome() {
    const tracks = state.tracks;
    const n = tracks.length;
    const liked = tracks.filter((t) => t.liked).length;
    const totalSec = tracks.reduce((a, t) => a + (t.duration || 0), 0);
    const totalBytes = tracks.reduce((a, t) => a + (t.size || 0), 0);

    $('homeHero').innerHTML =
      '<div class="hero"><div class="hero-inner">' +
        '<div class="hero-card">' +
          '<div class="hero-cover"><img src="./icon-512.png" alt="" width="118" height="118" decoding="async"></div>' +
          '<div class="hero-info">' +
            '<div class="hero-kicker">LOCAL · PRIVATE · OFFLINE</div>' +
            '<h1 class="hero-title">내 폰에 담은 음원만으로 듣는 나만의 플레이어</h1>' +
            '<p class="hero-sub">기니 뮤직' + (n ? ' · ' + n + '곡' : '') + '</p>' +
            '<p class="hero-desc">MP3 · M4A · WAV · FLAC · OGG · AAC 파일을 올리면 이 브라우저에만 저장돼. 인터넷 없이도, 계정 없이도 재생! SoundCloud · Spotify 링크도 공식 임베드로 앱 안에서 바로 들어.</p>' +
          '</div>' +
        '</div>' +
        '<div class="hero-actions">' +
          '<button type="button" class="btn btn-primary" data-act="add-files"><svg class="ic" aria-hidden="true"><use href="#i-plus"></use></svg>내 폰 파일 추가</button>' +
          '<button type="button" class="btn btn-ghost" data-act="ext-add">＋ 외부 링크 추가</button>' +
        '</div>' +
        '<div class="hero-dots" aria-label="내 음악 요약">' +
          '<span class="hero-dot"><b>' + n + '곡</b>내 음악</span>' +
          '<span class="hero-dot"><b>' + liked + '곡</b>좋아요</span>' +
          '<span class="hero-dot"><b>' + fmtDurLong(totalSec) + '</b>총 재생시간</span>' +
          '<span class="hero-dot"><b>' + fmtBytes(totalBytes) + '</b>저장 용량</span>' +
          (n ? '<button type="button" class="hero-dot is-on" data-act="play-all"><svg class="ic" aria-hidden="true"><use href="#i-play"></use></svg><span>전체 재생</span></button>' +
               '<button type="button" class="hero-dot" data-act="shuffle-all"><svg class="ic" aria-hidden="true"><use href="#i-shuffle"></use></svg><span>셔플</span></button>' : '') +
        '</div>' +
      '</div></div>';

    $('homeEmpty').hidden = n > 0;
    $('homeBody').hidden = n === 0;
    if (n === 0) {
      $('homeEmpty').innerHTML =
        '<div class="empty">' +
          '<div class="empty-ic" aria-hidden="true"><svg class="ic"><use href="#i-note"></use></svg></div>' +
          '<h2>아직 곡이 없어</h2>' +
          '<p>내 폰에 있는 음원 파일을 골라서 올리면, 이 브라우저(IndexedDB)에만 저장되고 바로 재생할 수 있어. SoundCloud · Spotify 링크도 공식 임베드로 바로 담을 수 있어!</p>' +
          '<div class="empty-actions">' +
            '<button type="button" class="btn btn-primary" data-act="add-files"><svg class="ic" aria-hidden="true"><use href="#i-plus"></use></svg>내 폰 파일 추가</button>' +
            '<button type="button" class="btn btn-ghost" data-act="ext-add">＋ 외부 링크 추가 (사클 / 스포티파이)</button>' +
          '</div>' +
          '<div class="empty-fmt">MP3 · M4A · WAV · FLAC · OGG · AAC · 여러 개 한 번에 선택 가능</div>' +
          '<div class="dropzone-hint">PC에서는 파일을 화면에 끌어다 놓아도 돼</div>' +
        '</div>';
      return;
    }

    // 최근 들은 곡
    const recent = tracks.filter((t) => t.lastPlayedAt).sort((a, b) => b.lastPlayedAt - a.lastPlayedAt).slice(0, 10);
    state.listIds.homeRecent = recent.map((t) => t.id);
    $('homeRecent').innerHTML = recent.length
      ? '<section class="section"><div class="sec-head"><h2>🕒 최근 들은 곡</h2>' +
        '<button type="button" class="sec-more" data-act="play-recent">전체 재생</button></div>' +
        '<ol class="tracks">' + recent.map((t) => trackRow(t, { ctx: 'homeRecent' })).join('') + '</ol></section>'
      : '';

    // 많이 들은 TOP 10
    const top = tracks.filter((t) => (t.playCount || 0) > 0).sort((a, b) => (b.playCount || 0) - (a.playCount || 0) || (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)).slice(0, 10);
    state.listIds.homeTop = top.map((t) => t.id);
    $('homeTop').innerHTML = top.length
      ? '<section class="section"><div class="sec-head"><h2>🔥 많이 들은 TOP 10</h2>' +
        '<button type="button" class="sec-more" data-act="play-top">전체 재생</button></div>' +
        '<ol class="tracks">' + top.map((t, i) => trackRow(t, { ctx: 'homeTop', rank: i + 1 })).join('') + '</ol></section>'
      : '';

    // 최근 추가한 곡
    const added = tracks.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)).slice(0, 8);
    state.listIds.homeAdded = added.map((t) => t.id);
    $('homeAdded').innerHTML =
      '<section class="section"><div class="sec-head"><h2>✨ 최근 추가한 곡</h2>' +
      '<button type="button" class="sec-more" data-nav="library">보관함에서 보기</button></div>' +
      '<ol class="tracks">' + added.map((t) => trackRow(t, { ctx: 'homeAdded' })).join('') + '</ol></section>';

    // 플레이리스트 바로가기
    $('homePlaylists').innerHTML = state.playlists.length
      ? '<section class="section"><div class="sec-head"><h2>🎵 내 플레이리스트</h2>' +
        '<button type="button" class="sec-more" data-nav="library">보관함에서 보기</button></div>' +
        '<div class="pl-grid">' + state.playlists.slice(0, 4).map(plCard).join('') + '</div></section>'
      : '';
  }

  function plCard(pl) {
    return '<button type="button" class="pl-card" data-act="pl-open" data-id="' + pl.id + '">' +
      '<span class="pl-card-ic" aria-hidden="true"><svg class="ic"><use href="#i-folder"></use></svg></span>' +
      '<span class="pl-name">' + esc(pl.name) + '</span>' +
      (pl.memo ? '<span class="pl-memo">' + esc(pl.memo) + '</span>' : '') +
      '<span class="pl-meta">' + (pl.trackIds || []).length + '곡</span>' +
    '</button>';
  }

  function renderLibrary() {
    const libStats = $('libStats');
    const likedTracks = state.tracks.filter((t) => t.liked);
    libStats.innerHTML =
      '<div class="lib-stat"><b>' + state.tracks.length + '</b><span>전체 곡</span></div>' +
      '<div class="lib-stat"><b>' + likedTracks.length + '</b><span>좋아요</span></div>' +
      '<div class="lib-stat"><b>' + state.playlists.length + '</b><span>플레이리스트</span></div>';

    $('likedCount').textContent = likedTracks.length + '곡';
    $('likedActions').innerHTML = likedTracks.length
      ? '<button type="button" class="btn btn-primary btn-sm" data-act="play-liked"><svg class="ic" aria-hidden="true"><use href="#i-play"></use></svg>전체 재생</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="shuffle-liked"><svg class="ic" aria-hidden="true"><use href="#i-shuffle"></use></svg>셔플</button>'
      : '';
    $('likedList').innerHTML = likedTracks.length
      ? likedTracks.map((t) => trackRow(t, { ctx: 'liked' })).join('')
      : '<li class="trow-note">아직 좋아요한 곡이 없어요. 곡 옆 ♥ 를 눌러 담아 봐!</li>';
    state.listIds.liked = likedTracks.map((t) => t.id);

    $('plCount').textContent = state.playlists.length + '개';
    $('plList').innerHTML = state.playlists.length
      ? state.playlists.map(plCard).join('') + '<button type="button" class="pl-new" data-act="pl-new">＋ 새 플레이리스트</button>'
      : '<button type="button" class="pl-new pl-new-wide" data-act="pl-new">＋ 첫 플레이리스트 만들기 — 좋아하는 곡을 모아 봐</button>';

    const mode = state.settings.allSort || 'added';
    const sorted = sortTracksBy(mode);
    $('allCount').textContent = sorted.length + '곡';
    $('allActions').innerHTML = sorted.length
      ? '<button type="button" class="btn btn-primary btn-sm" data-act="play-all"><svg class="ic" aria-hidden="true"><use href="#i-play"></use></svg>전체 재생</button>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="shuffle-all"><svg class="ic" aria-hidden="true"><use href="#i-shuffle"></use></svg>셔플</button>'
      : '';
    $('allList').innerHTML = sorted.length
      ? sorted.map((t) => trackRow(t, { ctx: 'all' })).join('')
      : '<li class="trow-note">아직 추가한 곡이 없어요. 상단 <b>＋ 내 폰 파일 추가</b>로 시작해 봐!</li>';
    state.listIds.all = sorted.map((t) => t.id);
    const sel = $('allSort');
    if (sel && sel.value !== mode) sel.value = mode;
  }

  function renderPlaylistDetail() {
    const detail = $('playlistDetail');
    const idx = $('libraryIndex');
    const pl = state.playlists.find((p) => p.id === state.activePlId);
    if (!pl) { detail.hidden = true; idx.hidden = false; state.activePlId = null; return; }
    idx.hidden = true; detail.hidden = false;
    const tracks = (pl.trackIds || []).map((id) => state.trackMap.get(id)).filter(Boolean);
    state.listIds['pl:' + pl.id] = tracks.map((t) => t.id);
    const totalSec = tracks.reduce((a, t) => a + (t.duration || 0), 0);
    detail.innerHTML =
      '<div class="pd-head"><button type="button" class="pd-back" data-act="pl-back"><svg class="ic" aria-hidden="true"><use href="#i-chev-left"></use></svg>보관함</button></div>' +
      '<h1 class="pd-title">' + esc(pl.name) + '</h1>' +
      (pl.memo ? '<p class="pd-memo">' + esc(pl.memo) + '</p>' : '') +
      '<p class="pd-meta">' + tracks.length + '곡 · ' + fmtDurLong(totalSec) + '</p>' +
      '<div class="pd-actions">' +
        '<button type="button" class="btn btn-primary" data-act="play-pl" data-id="' + pl.id + '"><svg class="ic" aria-hidden="true"><use href="#i-play"></use></svg>전체 재생</button>' +
        '<button type="button" class="btn btn-ghost" data-act="shuffle-pl" data-id="' + pl.id + '"><svg class="ic" aria-hidden="true"><use href="#i-shuffle"></use></svg>셔플</button>' +
        '<button type="button" class="btn btn-primary" data-act="pl-add-tracks" data-id="' + pl.id + '"><svg class="ic" aria-hidden="true"><use href="#i-plus"></use></svg>곡 추가</button>' +
      '</div>' +
      '<div class="pd-actions" style="margin-top:8px">' +
        '<button type="button" class="btn btn-ghost btn-sm" data-act="pl-edit" data-id="' + pl.id + '"><svg class="ic" aria-hidden="true"><use href="#i-edit"></use></svg>이름·메모</button>' +
        '<button type="button" class="btn btn-ghost btn-sm danger" data-act="pl-delete" data-id="' + pl.id + '"><svg class="ic" aria-hidden="true"><use href="#i-trash"></use></svg>삭제</button>' +
      '</div>' +
      (tracks.length
        ? '<ol class="tracks" style="margin-top:14px">' + tracks.map((t, i) => plTrackRow(t, i, pl, tracks.length)).join('') + '</ol>'
        : '<div class="pd-empty">아직 담은 곡이 없어요.<br><b>＋ 곡 추가</b> 버튼으로 보관함에 있는 곡을 검색해서 여러 개 한 번에 담아 봐!</div>');
  }
  function showLibraryIndex() { state.activePlId = null; $('playlistDetail').hidden = true; $('libraryIndex').hidden = false; }
  function openPlaylist(id) {
    state.activePlId = id;
    goView('library');
    renderPlaylistDetail();
    window.scrollTo(0, 0);
  }

  function renderSearch() {
    const q = state.searchQuery.trim().toLowerCase();
    const res = $('searchResult');
    if (!q) {
      res.innerHTML = '<div class="trow-note">' + (state.tracks.length ? '검색어를 입력해 보세요. 제목 · 아티스트 · 앨범 · 가사에서 찾아요.' : '아직 추가한 곡이 없어요. 상단 ＋ 내 폰 파일 추가로 시작해 봐!') + '</div>';
      state.listIds.search = [];
      return;
    }
    const found = state.tracks.filter((t) =>
      (t.title || '').toLowerCase().includes(q) || (t.artist || '').toLowerCase().includes(q) ||
      (t.album || '').toLowerCase().includes(q) || (t.lyrics || '').toLowerCase().includes(q) ||
      (t.fileName || '').toLowerCase().includes(q));
    found.sort((a, b) => (a.title || '').localeCompare(b.title || '', 'ko'));
    state.listIds.search = found.map((t) => t.id);
    res.innerHTML = '<div class="search-info">‘' + esc(q) + '’ 검색 결과 ' + found.length + '곡</div>' +
      (found.length ? '<ol class="tracks">' + found.map((t) => trackRow(t, { ctx: 'search' })).join('') + '</ol>' : '<div class="trow-note">검색 결과가 없어요.</div>');
  }

  async function renderStorage() {
    const localTracks = state.tracks.filter((t) => !isExtTrack(t));
    const extTracks = state.tracks.filter(isExtTrack);
    const totalBytes = localTracks.reduce((a, t) => a + (t.size || 0), 0);
    $('storageTracks').textContent = fmtBytes(totalBytes) + ' (' + localTracks.length + '곡' + (extTracks.length ? ' + 임베드 ' + extTracks.length + '개' : '') + ')';
    const usageEl = $('storageUsage'), quotaEl = $('storageQuota'), fill = $('storageFill'), hint = $('storageHint');
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        const usage = est.usage || 0, quota = est.quota || 0;
        usageEl.textContent = fmtBytes(usage);
        quotaEl.textContent = quota ? fmtBytes(quota) : '-';
        const pct = quota ? Math.min(100, (usage / quota) * 100) : 0;
        fill.style.width = Math.max(pct, usage ? 1.5 : 0).toFixed(1) + '%';
        hint.textContent = '브라우저 저장소 사용량 ' + pct.toFixed(pct < 1 ? 2 : 1) + '% · 음원 파일은 이 기기 브라우저(IndexedDB)에만 보관돼요.' + (extTracks.length ? ' SoundCloud · Spotify 임베드 트랙은 링크만 저장해서 용량을 차지하지 않아요.' : '');
      } catch (e) {
        usageEl.textContent = '확인 불가'; quotaEl.textContent = '-';
      }
    } else {
      usageEl.textContent = '이 브라우저는 저장 용량 API를 지원하지 않아요';
      quotaEl.textContent = '-';
      hint.textContent = '음원 파일 합계 ' + fmtBytes(totalBytes) + '이 이 기기 브라우저에 보관 중이에요.';
    }
  }

  function renderThemeSwatches() {
    $$('.theme-swatch').forEach((b) => {
      const on = b.dataset.themePick === (state.settings.theme || 'hiphop');
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /* =========================================================
   * 7. 재생 엔진
   * ======================================================= */
  const audio = $('audio');
  let currentObjectURL = null;
  let seeking = false;

  function playFromList(ctx, id) {
    let ids = (state.listIds[ctx] || []).slice();
    if (!ids.length || ids.indexOf(id) < 0) ids = [id];
    state.queue = ids;
    const idx = Math.max(0, ids.indexOf(id));
    state.qi = idx;
    applyFx();
    loadTrack(ids[idx], true);
  }
  function playIndex(i, autoplay) {
    if (i < 0 || i >= state.queue.length) return;
    state.qi = i;
    applyFx();
    loadTrack(state.queue[i], autoplay !== false);
  }
  function playAll(shuffle) {
    if (!state.tracks.length) { toast('먼저 ＋ 내 폰 파일 추가로 음원을 담아 줘'); return; }
    const ids = sortTracksBy(state.settings.allSort || 'added').map((t) => t.id);
    if (shuffle) shuffleArr(ids);
    state.queue = ids; state.qi = 0;
    applyFx();
    loadTrack(ids[0], true);
    toast(shuffle ? '🔀 셔플 재생 시작' : '전체 재생 시작');
  }
  function playCollection(ids, shuffle, label) {
    if (!ids.length) { toast('재생할 곡이 없어요'); return; }
    const copy = ids.slice();
    if (shuffle) shuffleArr(copy);
    state.queue = copy; state.qi = 0;
    applyFx();
    loadTrack(copy[0], true);
    if (label) toast(label);
  }

  let loadSeq = 0;
  async function loadTrack(id, autoplay) {
    const t = state.trackMap.get(id);
    if (!t) return;
    if (isExtTrack(t)) { loadExtTrack(t, autoplay); return; }
    unmountExtFrame();
    if (state.currentId === id && audio.src) {
      if (autoplay) { applyFx(); audio.play().catch(handlePlayError); }
      return;
    }
    const token = ++loadSeq;
    let rec = null;
    try { rec = await idbGet('audio', id); } catch (e) { console.warn(e); }
    if (token !== loadSeq) return; // 그사이 다른 곡을 눌렀으면 무시
    if (!rec || !rec.blob) { toast('음원 파일을 찾을 수 없어요'); return; }
    if (state.currentId !== id) resetAB(false);
    state.currentId = id;
    if (currentObjectURL) { try { URL.revokeObjectURL(currentObjectURL); } catch (e) {} }
    currentObjectURL = URL.createObjectURL(rec.blob);
    audio.src = currentObjectURL;
    try { audio.playbackRate = clamp(Number(state.settings.speed) || 1, 0.5, 2); } catch (e) {}
    try { audio.load(); } catch (e) {}
    updateNowUI();
    updateMediaSession();
    if (autoplay !== false) {
      try { await audio.play(); } catch (err) { handlePlayError(err); }
    }
  }

  /* 외부 임베드(사클 · 스포티파이) 재생 — 로컬 <audio> 정지 후 공식 iframe 마운트 */
  function loadExtTrack(t, autoplay) {
    ++loadSeq; // 대기 중인 로컬 로드 취소
    try { audio.pause(); } catch (e) {}
    try { audio.removeAttribute('src'); audio.load(); } catch (e) {}
    if (currentObjectURL) { try { URL.revokeObjectURL(currentObjectURL); } catch (e) {} currentObjectURL = null; }
    if (state.currentId !== t.id) resetAB(false);
    state.currentId = t.id;
    state.countedId = t.id;
    t.playCount = (t.playCount || 0) + 1;
    t.lastPlayedAt = Date.now();
    idbPut('tracks', t).catch(() => {});
    mountExtFrame(t, autoplay !== false);
    updateNowUI();
    updateMediaSession();
  }
  function wasActivelyPlaying() {
    const t = currentTrack();
    return !!(t && isExtTrack(t)) || !audio.paused;
  }
  function handlePlayError(err) {
    if (!err) return;
    if (err.name === 'AbortError') return;
    console.warn('play error', err);
    if (err.name === 'NotAllowedError') toast('재생 버튼을 한 번 눌러 줘');
    else toast('이 곡은 재생할 수 없어요');
  }

  function togglePlay() {
    const t = currentTrack();
    if (t && isExtTrack(t)) { openNP(); return; }
    if (!state.currentId) {
      if (!state.tracks.length) { openFilePicker(); return; }
      playAll(false);
      return;
    }
    if (audio.paused) { applyFx(); audio.play().catch(handlePlayError); }
    else audio.pause();
  }
  function nextTrack(auto) {
    if (!state.queue.length) { playAll(false); return; }
    if (auto && state.settings.repeat === 'one') {
      const cur = currentTrack();
      if (cur && isExtTrack(cur)) { mountExtFrame(cur, true); return; }
      audio.currentTime = 0; audio.play().catch(handlePlayError); return;
    }
    let ni = state.qi + 1;
    if (ni >= state.queue.length) {
      if (auto && state.settings.repeat === 'off') {
        audio.pause();
        try { if (scWidget) scWidget.pause(); } catch (e) {}
        return;
      }
      if (state.settings.shuffle) shuffleArr(state.queue);
      ni = 0;
    }
    playIndex(ni, true);
  }
  function prevTrack() {
    if (!state.queue.length) return;
    const cur = currentTrack();
    if (cur && isExtTrack(cur)) {
      if (state.qi > 0) { playIndex(state.qi - 1, true); return; }
      if (state.settings.repeat === 'all' && state.queue.length > 1) { playIndex(state.queue.length - 1, true); return; }
      mountExtFrame(cur, true);
      return;
    }
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    if (state.qi > 0) { playIndex(state.qi - 1, true); return; }
    if (state.settings.repeat === 'all' && state.queue.length > 1) { playIndex(state.queue.length - 1, true); return; }
    audio.currentTime = 0;
  }
  function toggleShuffle() {
    const s = state.settings;
    s.shuffle = !s.shuffle;
    if (s.shuffle) {
      if (state.queue.length && state.qi >= 0 && state.currentId) {
        const cur = state.queue[state.qi];
        const rest = state.queue.filter((_, i) => i !== state.qi);
        shuffleArr(rest);
        state.queue = [cur].concat(rest);
        state.qi = 0;
      } else if (state.queue.length) shuffleArr(state.queue);
    }
    saveSettings(); updateRepeatUI();
    toast(s.shuffle ? '🔀 셔플 켬' : '셔플 끔');
  }
  function cycleRepeat() {
    const order = ['all', 'one', 'off'];
    const cur = state.settings.repeat || 'all';
    const next = order[(order.indexOf(cur) + 1) % 3];
    state.settings.repeat = next; saveSettings(); updateRepeatUI();
    toast(next === 'all' ? '🔁 전체 반복' : next === 'one' ? '🔂 한 곡 반복' : '반복 끔');
  }
  function updateRepeatUI() {
    const m = state.settings.repeat || 'all';
    const sh = !!state.settings.shuffle;
    ['npRepeat', 'pbRepeat'].forEach((id) => {
      const b = $(id); if (!b) return;
      b.dataset.mode = m;
      b.classList.toggle('is-on', m !== 'off');
      b.setAttribute('aria-label', '반복 모드: ' + (m === 'all' ? '전체 반복' : m === 'one' ? '한 곡 반복' : '반복 끔'));
    });
    const shf = $('npShuffle');
    if (shf) { shf.classList.toggle('is-on', sh); shf.setAttribute('aria-pressed', sh ? 'true' : 'false'); shf.setAttribute('aria-label', sh ? '셔플 켬' : '셔플 끔'); }
    const pbs = $('pbShuffle');
    if (pbs) pbs.classList.toggle('is-on', sh);
  }

  async function toggleLike(id) {
    const t = state.trackMap.get(id);
    if (!t) return;
    t.liked = !t.liked;
    try { await idbPut('tracks', t); } catch (e) { console.warn(e); }
    refreshAll();
    toast(t.liked ? '❤️ 좋아요에 담았어요' : '좋아요에서 뺐어요');
  }
  function toggleLikeCurrent() { if (state.currentId) toggleLike(state.currentId); }

  /* ---------- 오디오 이벤트 ---------- */
  audio.addEventListener('play', () => {
    state.playing = true;
    document.body.classList.add('is-playing');
    updateMediaSessionState();
    if (state.ab.b != null) startAbLoop();
    if (state.sleep.endsAt) { /* timer keeps running */ }
  });
  audio.addEventListener('pause', () => {
    state.playing = false;
    document.body.classList.remove('is-playing');
    updateMediaSessionState();
    stopAbLoop();
  });
  audio.addEventListener('playing', () => {
    const t = state.trackMap.get(state.currentId);
    if (t && state.countedId !== t.id) {
      state.countedId = t.id;
      t.playCount = (t.playCount || 0) + 1;
      t.lastPlayedAt = Date.now();
      idbPut('tracks', t).catch(() => {});
    }
    updateMediaSessionPosition(true);
  });
  audio.addEventListener('ended', () => {
    if (state.sleep.endOfTrack) {
      state.sleep.endOfTrack = false;
      clearSleep(false);
      audio.pause();
      toast('취침 타이머 — 곡이 끝나서 재생을 멈췄어요');
      updateSleepUI();
      return;
    }
    const t = state.trackMap.get(state.currentId);
    if (t) { t.lastPlayedAt = Date.now(); idbPut('tracks', t).catch(() => {}); }
    nextTrack(true);
  });
  audio.addEventListener('loadedmetadata', () => {
    if (isFinite(audio.duration) && audio.duration > 0) {
      const t = state.trackMap.get(state.currentId);
      if (t && (!t.duration || Math.abs(t.duration - audio.duration) > 1)) {
        t.duration = audio.duration;
        idbPut('tracks', t).catch(() => {});
        refreshAll();
      }
    }
    updateTimeUI();
    updateMediaSessionPosition(true);
  });
  audio.addEventListener('durationchange', updateTimeUI);
  audio.addEventListener('timeupdate', () => {
    if (!seeking) updateTimeUI();
    if (state.playing) updateSleepCheck();
    throttleMediaPosition();
  });
  audio.addEventListener('error', () => {
    if (!audio.src) return;
    console.warn('audio error', audio.error);
    toast('이 파일은 재생할 수 없어요');
  });

  function updateTimeUI() {
    const dur = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (state.trackMap.get(state.currentId) || {}).duration || 0;
    const cur = audio.currentTime || 0;
    if (!seeking) {
      const seekNp = $('seekNp');
      if (seekNp) seekNp.value = dur > 0 ? Math.round((cur / dur) * 1000) : 0;
    }
    $('npCur').textContent = fmtTime(cur);
    $('npDur').textContent = fmtTime(dur);
    const pct = dur > 0 ? Math.min(100, (cur / dur) * 100) : 0;
    $('pbFill').style.width = pct.toFixed(2) + '%';
    updateAbUI();
  }

  /* =========================================================
   * 8. 지금 재생 UI
   * ======================================================= */
  function currentTrack() { return state.currentId ? state.trackMap.get(state.currentId) : null; }

  function updateNowUI() {
    const t = currentTrack();
    const npOpenEl = $('npSheet');
    const ext = !!(t && isExtTrack(t));
    document.body.classList.toggle('is-ext', ext);
    document.body.classList.toggle('is-spotify-cur', !!(t && t.source === 'spotify'));
    document.body.classList.toggle('is-sc-cur', !!(t && t.source === 'soundcloud'));
    document.body.classList.toggle('sp-track', !!(t && t.source === 'spotify' && t.extType !== 'playlist' && t.extType !== 'album'));
    document.body.classList.toggle('sp-long', !!(t && t.source === 'spotify' && (t.extType === 'playlist' || t.extType === 'album')));
    const pbPlayBtn = $('pbPlay');
    if (pbPlayBtn) pbPlayBtn.setAttribute('aria-label', ext ? '지금 재생 화면에서 임베드 플레이어 크게 보기' : '재생');
    if (!t) {
      $('pbTitle').textContent = '재생할 곡을 골라 봐';
      $('pbArtist').textContent = state.tracks.length ? '＋ 외부 링크 추가' : '기니 뮤직';
      $('pbCover').innerHTML = '<span class="cov-fallback" aria-hidden="true">♪</span>';
      $('npTitle').textContent = '재생할 곡이 없어';
      $('npArtist').textContent = '＋ 내 폰 파일 추가로 시작해 봐';
      $('npAlbumLabel').textContent = '';
      $('npArtWrap').innerHTML = '<span class="cov-fallback" aria-hidden="true">♪</span>';
      $('npBg').style.backgroundImage = '';
      $('pbLike').classList.remove('is-on');
      if ($('npLike')) $('npLike').classList.remove('is-on');
      $('npLikeM').classList.remove('is-on');
      $('npLyrics').hidden = true;
      $('seekNp').value = 0;
      $('npCur').textContent = '0:00'; $('npDur').textContent = '0:00';
      $('pbFill').style.width = '0%';
      document.title = '기니 뮤직';
      return;
    }
    const coverUrl = coverSrc(t) || '';
    const artistLine = t.artist || '알 수 없음';
    const extSub = ext
      ? (t.source === 'spotify'
          ? (t.extType === 'playlist' ? 'Spotify 플레이리스트' : t.extType === 'album' ? 'Spotify 앨범' : 'Spotify 임베드')
          : 'SoundCloud 임베드')
      : '';
    const nowSub = ext
      ? (t.source === 'spotify' && t.artist === 'Spotify 플레이리스트' ? 'Spotify 플레이리스트' : artistLine + ' · ' + extSub)
      : artistLine + (t.album ? ' · ' + t.album : '');
    const albumLine = ext ? extSub : (t.album || (t.fileName || ''));
    $('pbTitle').textContent = t.title || '제목 없음';
    $('pbArtist').textContent = nowSub;
    $('pbCover').innerHTML = coverInner(t);
    $('npTitle').textContent = t.title || '제목 없음';
    $('npArtist').textContent = nowSub;
    $('npAlbumLabel').textContent = albumLine;
    $('npArtWrap').innerHTML = coverUrl ? '<img class="np-art" src="' + esc(coverUrl) + '" alt="" decoding="async">' : '<span class="cov-fallback' + (ext ? ' ext-cov' : '') + '" aria-hidden="true">' + (ext ? (t.source === 'spotify' ? 'SP' : '☁') : '♪') + '</span>';
    $('npBg').style.backgroundImage = coverUrl ? 'url("' + coverUrl + '")' : '';
    $('pbLike').classList.toggle('is-on', !!t.liked);
    $('pbLike').setAttribute('aria-pressed', t.liked ? 'true' : 'false');
    ['npLike', 'npLikeM'].forEach((id) => {
      const b = $(id); if (!b) return;
      b.classList.toggle('is-on', !!t.liked);
      b.setAttribute('aria-pressed', t.liked ? 'true' : 'false');
    });
    $('npSpeedTxt').textContent = (Number(state.settings.speed) || 1).toFixed(2).replace(/0$/, '').replace(/\.$/, '.0') + 'x';
    document.title = (t.title || '제목 없음') + ' — 기니 뮤직';
    updateLyricsUI();
    updateFXLabels();
    updateAbUI();
    updateSleepUI();
    if (npOpenEl.classList.contains('is-open') && $('queueSheet').classList.contains('is-open')) renderQueueSheet();
  }

  function updateLyricsUI() {
    const t = currentTrack();
    const box = $('npLyrics');
    if (!box || box.hidden) return;
    if (!t || !t.lyrics || !t.lyrics.trim()) {
      box.classList.add('is-empty');
      box.textContent = '가사가 없어요. 오른쪽 위 ✎ 곡 정보 수정에서 가사를 직접 입력할 수 있어!';
    } else {
      box.classList.remove('is-empty');
      box.textContent = t.lyrics;
    }
  }
  function toggleLyrics() {
    const box = $('npLyrics');
    const show = box.hidden;
    box.hidden = !show;
    $('npLyricsBtn').classList.toggle('is-on', show);
    $('npLyricsBtn').setAttribute('aria-pressed', show ? 'true' : 'false');
    $('npLyricsBtn').setAttribute('aria-selected', show ? 'true' : 'false');
    $('npLyricsBtn').classList.toggle('is-on', show);
    updateLyricsUI();
    if (show) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* ---------- MediaSession ---------- */
  function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const t = currentTrack();
    if (!t) { try { navigator.mediaSession.metadata = null; } catch (e) {} return; }
    const art = coverSrc(t) || './icon-512.png';
    const artType = art.startsWith('blob:') ? 'image/jpeg' : (/\.png(\?|$)/i.test(art) ? 'image/png' : 'image/jpeg');
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title || '제목 없음',
        artist: t.artist || '알 수 없음',
        album: t.album || (isExtTrack(t) ? providerLabel(t) + ' 임베드' : '기니 뮤직'),
        artwork: [96, 192, 384, 512].map((s) => ({ src: art, sizes: s + 'x' + s, type: artType }))
      });
    } catch (e) { console.warn('mediaSession metadata', e); }
  }
  function updateMediaSessionState() {
    if (!('mediaSession' in navigator)) return;
    const t = currentTrack();
    if (t && isExtTrack(t)) return; // 외부 임베드 iframe 은 MediaSession 으로 제어하지 않음
    try { navigator.mediaSession.playbackState = audio.paused ? 'paused' : 'playing'; } catch (e) {}
  }
  let lastPosUpdate = 0;
  function updateMediaSessionPosition(force) {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const now = Date.now();
    if (!force && now - lastPosUpdate < 900) return;
    lastPosUpdate = now;
    const dur = audio.duration;
    if (!isFinite(dur) || dur <= 0) return;
    try { navigator.mediaSession.setPositionState({ duration: dur, playbackRate: audio.playbackRate || 1, position: clamp(audio.currentTime || 0, 0, dur) }); } catch (e) {}
  }
  function throttleMediaPosition() { updateMediaSessionPosition(false); }
  function bindMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const set = (act, fn) => { try { ms.setActionHandler(act, fn); } catch (e) {} };
    set('play', () => { applyFx(); audio.play().catch(handlePlayError); });
    set('pause', () => audio.pause());
    set('stop', () => { audio.pause(); audio.currentTime = 0; });
    set('previoustrack', () => prevTrack());
    set('nexttrack', () => nextTrack(false));
    set('seekbackward', (d) => { audio.currentTime = Math.max(0, audio.currentTime - ((d && d.seekOffset) || 10)); });
    set('seekforward', (d) => { audio.currentTime = Math.min(audio.duration || 1e9, audio.currentTime + ((d && d.seekOffset) || 10)); });
    set('seekto', (d) => { if (d && typeof d.seekTime === 'number') { audio.currentTime = d.seekTime; if (d.fastSeek === false) audio.play().catch(() => {}); } });
  }

  /* =========================================================
   * 9. WebAudio: 5밴드 EQ · 808 베이스 · 이어폰 공간감
   * ======================================================= */
  const EQ_PRESETS = {
    off: { label: 'OFF', gains: [0, 0, 0, 0, 0] },
    hiphop: { label: '힙합', gains: [5, 3, -1, 2, 4] },
    bass: { label: '베이스 부스트', gains: [9, 5, 1, -1, 0] },
    vocal: { label: '보컬', gains: [-2, 0, 4, 5, 2] },
    dawn: { label: '새벽 감성', gains: [3, 1, 2, 0, -2] },
    custom: { label: '커스텀', gains: [0, 0, 0, 0, 0] }
  };
  const EQ_BANDS = ['60Hz', '230Hz', '910Hz', '3.6kHz', '14kHz'];
  const fx = { ctx: null, source: null, filters: [], bass: null, convolver: null, wet: null, analyser: null, ready: false };

  function makeImpulse(ctx, seconds, decay) {
    const rate = ctx.sampleRate, len = Math.floor(rate * seconds);
    const buf = ctx.createBuffer(2, len, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      const pre = Math.floor(rate * 0.014);
      for (let i = 0; i < len; i++) {
        const t = i / len;
        const fade = i < pre ? i / pre : 1;
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, decay) * fade * 0.7;
      }
    }
    return buf;
  }
  function ensureAudioGraph() {
    if (fx.ctx) return true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return false;
    try {
      fx.ctx = new AC();
      fx.source = fx.ctx.createMediaElementSource(audio);
      const freqs = [60, 230, 910, 3600, 14000];
      fx.filters = freqs.map((f, i) => {
        const b = fx.ctx.createBiquadFilter();
        b.type = i === 0 ? 'lowshelf' : i === 4 ? 'highshelf' : 'peaking';
        b.frequency.value = f;
        if (b.type === 'peaking') b.Q.value = 1.0;
        b.gain.value = 0;
        return b;
      });
      fx.bass = fx.ctx.createBiquadFilter();
      fx.bass.type = 'lowshelf';
      fx.bass.frequency.value = 90;
      fx.bass.gain.value = 0;
      fx.convolver = fx.ctx.createConvolver();
      fx.convolver.buffer = makeImpulse(fx.ctx, 1.4, 3.2);
      fx.wet = fx.ctx.createGain();
      fx.wet.gain.value = 0;
      fx.analyser = fx.ctx.createAnalyser();
      fx.analyser.fftSize = 128;
      fx.analyser.smoothingTimeConstant = 0.82;

      let node = fx.source;
      fx.filters.forEach((f) => { node.connect(f); node = f; });
      node.connect(fx.bass);
      fx.bass.connect(fx.analyser);
      fx.bass.connect(fx.ctx.destination);
      fx.bass.connect(fx.convolver);
      fx.convolver.connect(fx.wet);
      fx.wet.connect(fx.ctx.destination);
      fx.ready = true;
    } catch (e) {
      console.warn('audio graph', e);
      fx.ctx = null; fx.ready = false;
      return false;
    }
    return true;
  }
  function fxActive() {
    const s = state.settings;
    return (s.eqPreset && s.eqPreset !== 'off') || (s.bassBoost || 0) > 0 || (s.spatial || 0) > 0;
  }
  function applyFx() {
    const s = state.settings;
    if (!fxActive()) {
      if (fx.ctx) {
        fx.filters.forEach((f) => { f.gain.value = 0; });
        fx.bass.gain.value = 0; fx.wet.gain.value = 0;
      }
      return;
    }
    if (!ensureAudioGraph()) return;
    if (fx.ctx.state === 'suspended') fx.ctx.resume().catch(() => {});
    const gains = s.eqPreset === 'off' ? [0, 0, 0, 0, 0] : (s.eq || [0, 0, 0, 0, 0]);
    fx.filters.forEach((f, i) => { f.gain.value = clamp(Number(gains[i]) || 0, -12, 12); });
    fx.bass.gain.value = clamp(Number(s.bassBoost) || 0, 0, 12);
    fx.wet.gain.value = clamp(Number(s.spatial) || 0, 0, 100) / 100 * 0.45;
  }
  function updateFXLabels() {
    const s = state.settings;
    let label = 'EQ';
    if (s.eqPreset && s.eqPreset !== 'off') label = EQ_PRESETS[s.eqPreset] ? EQ_PRESETS[s.eqPreset].label : 'EQ';
    else if ((s.bassBoost || 0) > 0 || (s.spatial || 0) > 0) label = 'FX';
    const btn = $('npEqBtn');
    $('npEqTxt').textContent = label;
    btn.classList.toggle('is-on', fxActive());
    btn.setAttribute('aria-pressed', fxActive() ? 'true' : 'false');
  }

  /* =========================================================
   * 10. 비주얼라이저
   * ======================================================= */
  let vizRaf = 0, vizTs = 0, vizAccent = '#1ed760';
  function sizeVizCanvas() {
    const c = $('npViz');
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, c.clientWidth), h = Math.max(1, c.clientHeight);
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
    }
  }
  function startViz() {
    if (vizRaf) return;
    vizAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1ed760';
    const loop = (ts) => {
      vizRaf = requestAnimationFrame(loop);
      drawViz(ts);
    };
    vizRaf = requestAnimationFrame(loop);
  }
  function stopViz() { if (vizRaf) cancelAnimationFrame(vizRaf); vizRaf = 0; }
  function drawViz(ts) {
    const c = $('npViz');
    if (!c) return;
    sizeVizCanvas();
    const g = c.getContext('2d');
    const W = c.width, H = c.height;
    g.clearRect(0, 0, W, H);
    const bars = 32;
    const levels = new Float32Array(bars);
    const running = fx.analyser && fx.ctx && fx.ctx.state === 'running';
    if (running) {
      const arr = new Uint8Array(fx.analyser.frequencyBinCount);
      fx.analyser.getByteFrequencyData(arr);
      for (let i = 0; i < bars; i++) {
        const idx = Math.min(arr.length - 1, Math.floor(Math.pow(i / bars, 1.6) * arr.length * 0.85));
        levels[i] = Math.pow(arr[idx] / 255, 1.15);
      }
    } else {
      const t = (ts || 0) / 1000;
      const on = !audio.paused;
      const amp = on ? 1 : 0.22;
      for (let i = 0; i < bars; i++) {
        const x = i / (bars - 1);
        const env = Math.sin(Math.PI * x);
        let v = 0.16 + 0.52 * Math.abs(Math.sin(t * 2.6 + i * 0.52)) * (0.55 + 0.45 * Math.sin(t * 1.15 + i * 0.23));
        v += 0.12 * Math.sin(t * 6.1 + i * 1.3);
        levels[i] = clamp(v * env * amp + 0.04, 0, 1);
      }
    }
    const slot = W / bars;
    const bw = Math.max(1.5, slot * 0.56);
    const grad = g.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, gradColor(vizAccent, 0.35));
    grad.addColorStop(0.5, vizAccent);
    grad.addColorStop(1, gradColor(vizAccent, 0.5));
    g.fillStyle = grad;
    const mid = H / 2;
    for (let i = 0; i < bars; i++) {
      const h = Math.max(2, levels[i] * (H * 0.92));
      const x = i * slot + (slot - bw) / 2;
      const y = mid - h / 2;
      g.beginPath();
      if (g.roundRect) g.roundRect(x, y, bw, h, bw / 2);
      else g.rect(x, y, bw, h);
      g.fill();
    }
  }
  function gradColor(hex, alpha) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')';
  }

  /* =========================================================
   * 11. A-B 반복 / 배속 / 취침 타이머
   * ======================================================= */
  let abRaf = 0;
  function resetAB(showToast) {
    state.ab.a = null; state.ab.b = null;
    stopAbLoop();
    updateAbUI();
    if (showToast) toast('A-B 반복 해제');
  }
  function abCycle() {
    const cur = audio.currentTime || 0;
    if (state.ab.a == null) {
      state.ab.a = cur; state.ab.b = null;
      toast('A 지점 설정 — ' + fmtTime(cur));
    } else if (state.ab.b == null) {
      if (cur <= state.ab.a + 0.4) { toast('B 지점은 A보다 뒤에 설정해 줘'); return; }
      state.ab.b = cur;
      toast('A-B 반복 켬 — ' + fmtTime(state.ab.a) + ' ~ ' + fmtTime(state.ab.b));
      startAbLoop();
    } else {
      resetAB(true);
      return;
    }
    updateAbUI();
  }
  function startAbLoop() {
    if (abRaf) return;
    const loop = () => {
      abRaf = requestAnimationFrame(loop);
      if (state.ab.b != null && !audio.paused && audio.currentTime >= state.ab.b - 0.02) {
        audio.currentTime = state.ab.a || 0;
      }
    };
    abRaf = requestAnimationFrame(loop);
  }
  function stopAbLoop() { if (abRaf) cancelAnimationFrame(abRaf); abRaf = 0; }
  function updateAbUI() {
    const btn = $('npAbBtn'), txt = $('npAbTxt'), info = $('npAbInfo'), band = $('abBand');
    if (!btn) return;
    const { a, b } = state.ab;
    const active = a != null;
    btn.classList.toggle('is-on', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    txt.textContent = a == null ? 'A-B' : b == null ? 'A →' : 'A-B';
    if (a != null && b != null) {
      info.hidden = false;
      info.textContent = 'A-B ' + fmtTime(a) + ' – ' + fmtTime(b) + ' (한 번 더 누르면 해제)';
      const dur = audio.duration;
      if (isFinite(dur) && dur > 0) {
        band.hidden = false;
        band.style.left = ((a / dur) * 100).toFixed(2) + '%';
        band.style.width = Math.max(0.5, ((b - a) / dur) * 100).toFixed(2) + '%';
      }
    } else {
      info.hidden = true;
      band.hidden = true;
    }
    if (a != null && b == null) {
      info.hidden = false;
      info.textContent = 'A 지점 ' + fmtTime(a) + ' — 원하는 B 지점에서 한 번 더!';
    }
  }

  function setSpeed(v) {
    v = clamp(Math.round(Number(v) * 100) / 100, 0.5, 2);
    state.settings.speed = v;
    try { audio.playbackRate = v; } catch (e) {}
    saveSettings();
    $('npSpeedTxt').textContent = (v === 1 ? '1.0' : String(v)) + 'x';
    const big = $('speedBig');
    if (big) big.textContent = v.toFixed(2) + 'x';
    const sl = $('speedSlider');
    if (sl) sl.value = v;
    $$('#speedSheet .opt-btn').forEach((b) => b.classList.toggle('is-on', Math.abs(parseFloat(b.dataset.v) - v) < 0.001));
    updateMediaSessionPosition(true);
  }

  function setSleep(min) {
    clearSleep(false);
    if (min === 'end') {
      state.sleep.endOfTrack = true;
      toast('현재 곡이 끝나면 재생을 멈출게');
    } else {
      const m = Number(min) || 30;
      state.sleep.endsAt = Date.now() + m * 60000;
      state.sleep.timer = setInterval(sleepTick, 500);
      toast('취침 타이머 ' + m + '분 설정');
    }
    updateSleepUI();
    if ($('sleepSheet').classList.contains('is-open')) renderSleepSheet();
  }
  function clearSleep(notify) {
    if (state.sleep.timer) clearInterval(state.sleep.timer);
    state.sleep.endsAt = 0; state.sleep.endOfTrack = false; state.sleep.timer = 0;
    updateSleepUI();
    if (notify) toast('취침 타이머 해제');
  }
  function sleepRemainMs() { return state.sleep.endsAt ? Math.max(0, state.sleep.endsAt - Date.now()) : 0; }
  function sleepLabel() {
    if (state.sleep.endsAt) {
      const s = Math.ceil(sleepRemainMs() / 1000);
      return Math.floor(s / 60) + ':' + pad2(s % 60);
    }
    if (state.sleep.endOfTrack) return '곡끝';
    return '취침';
  }
  function sleepTick() {
    if (state.sleep.endsAt && Date.now() >= state.sleep.endsAt) {
      audio.pause();
      clearSleep(false);
      toast('취침 타이머 — 재생을 멈췄어요');
      if ($('sleepSheet').classList.contains('is-open')) renderSleepSheet();
      return;
    }
    updateSleepUI();
    const st = $('sleepStatus');
    if (st) st.innerHTML = '취침 타이머 <b>' + sleepLabel() + '</b> 남음';
  }
  function updateSleepCheck() {
    if (state.sleep.endsAt && Date.now() >= state.sleep.endsAt) {
      audio.pause();
      clearSleep(false);
      toast('취침 타이머 — 재생을 멈췄어요');
    }
  }
  function updateSleepUI() {
    const txt = $('npSleepTxt'), btn = $('npSleepBtn');
    if (!txt) return;
    txt.textContent = sleepLabel();
    const on = !!(state.sleep.endsAt || state.sleep.endOfTrack);
    btn.classList.toggle('is-on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  /* =========================================================
   * 12. 시트(모달) 관리
   * ======================================================= */
  const openSheets = [];
  function openSheet(id) {
    const el = $(id);
    if (!el) return;
    populateSheet(id);
    el.classList.add('is-open');
    el.setAttribute('aria-hidden', 'false');
    if (openSheets.indexOf(id) < 0) openSheets.push(id);
    document.body.classList.add('sheet-open');
  }
  function closeSheet(id) {
    const el = $(id);
    if (el) { el.classList.remove('is-open'); el.setAttribute('aria-hidden', 'true'); }
    const i = openSheets.indexOf(id);
    if (i >= 0) openSheets.splice(i, 1);
    if (!openSheets.length) document.body.classList.remove('sheet-open');
    if (id === 'confirmSheet' && confirmResolve) { const r = confirmResolve; confirmResolve = null; r(false); }
  }
  function closeTopSheet() {
    if (!openSheets.length) return false;
    closeSheet(openSheets[openSheets.length - 1]);
    return true;
  }

  function populateSheet(id) {
    if (id === 'fxSheet') renderFxSheet();
    else if (id === 'sleepSheet') renderSleepSheet();
    else if (id === 'speedSheet') renderSpeedSheet();
    else if (id === 'queueSheet') renderQueueSheet();
    else if (id === 'plPickSheet') renderPlPickSheet();
    else if (id === 'addTracksSheet') renderAddTracksSheet();
    else if (id === 'trackMenuSheet') renderTrackMenu();
    else if (id === 'trackEditSheet') renderTrackEdit();
    else if (id === 'plEditSheet') renderPlEdit();
    else if (id === 'extAddSheet') renderExtAddSheet();
  }

  /* ---------- 외부 링크 추가 시트 (SoundCloud · Spotify) ---------- */
  let extAddState = { url: '', loading: false, error: '', draft: null, manual: false, title: '', artist: '', duplicated: null };
  function openExtAddSheet() {
    extAddState = { url: '', loading: false, error: '', draft: null, manual: false, title: '', artist: '', duplicated: null };
    openSheet('extAddSheet');
  }
  function renderExtAddSheet() {
    const body = $('extAddBody');
    if (!body) return;
    const st = extAddState;
    let html = '<p class="ext-add-intro">SoundCloud 트랙이나 Spotify <b>트랙 · 앨범 · 플레이리스트</b> 링크를 붙여 넣으면 공식 oEmbed로 정보를 불러와 <b>앱 안에서 공식 임베드 플레이어</b>로 바로 재생해요. (음원 추출·프록시 없음)</p>' +
      '<div class="field"><label for="extUrlInput">외부 링크</label>' +
      '<input id="extUrlInput" type="url" inputmode="url" autocapitalize="off" autocomplete="off" spellcheck="false" placeholder="https://soundcloud.com/... 또는 https://open.spotify.com/..." value="' + esc(st.url) + '"></div>' +
      '<button type="button" class="btn btn-ghost btn-block" id="extFetchBtn"' + (st.loading ? ' disabled' : '') + '>' + (st.loading ? '불러오는 중…' : '🔎 정보 불러오기') + '</button>';

    if (st.error) html += '<div class="ext-msg is-err">' + esc(st.error) + '</div>';

    if (st.duplicated) {
      const dup = st.duplicated;
      html += '<div class="ext-msg">이미 보관함에 있어요 — <b>' + esc(dup.title || '') + '</b> <span class="ext-badge ' + (dup.source === 'spotify' ? 'sp' : 'sc') + '">' + (dup.source === 'spotify' ? 'SP' : 'SC') + '</span></div>';
    } else if (st.draft || st.manual) {
      const d = st.draft || {};
      const prov = d.source === 'spotify' ? 'Spotify' : 'SoundCloud';
      const badgeCls = d.source === 'spotify' ? 'sp' : 'sc';
      const badgeTxt = d.source === 'spotify' ? 'SP' : 'SC';
      html += '<div class="ext-preview">' +
        '<div class="ext-preview-art">' + (d.artworkUrl ? '<img src="' + esc(d.artworkUrl) + '" alt="" referrerpolicy="no-referrer">' : '<span class="cov-fallback ext-cov">' + (d.source === 'spotify' ? 'SP' : '☁') + '</span>') + '</div>' +
        '<div class="ext-preview-txt"><div class="ext-preview-head"><span class="ext-badge ' + badgeCls + '">' + badgeTxt + '</span><b>' + prov + ' 공식 임베드</b></div>' +
        '<small>' + esc(st.manual ? '제목·아티스트를 직접 적어 주세요' : ((d.title || '제목 없음') + (d.artist ? ' — ' + d.artist : ''))) + '</small>' +
        '<small class="ext-preview-url">' + esc(d.sourceUrl || st.url) + '</small></div>' +
      '</div>' +
      '<div class="field"><label for="extTitleInput">제목' + (st.manual ? ' (필수)' : '') + '</label><input id="extTitleInput" maxlength="120" value="' + esc(st.title) + '" placeholder="곡 제목" autocomplete="off"></div>' +
      '<div class="field"><label for="extArtistInput">아티스트</label><input id="extArtistInput" maxlength="120" value="' + esc(st.artist) + '" placeholder="알 수 없음" autocomplete="off"></div>' +
      '<div class="ext-add-actions">' +
        '<button type="button" class="btn btn-ghost" data-close-sheet="extAddSheet">취소</button>' +
        '<button type="button" class="btn btn-primary" id="extAddBtn"' + (!(st.title || '').trim() ? ' disabled' : '') + '>＋ 보관함에 추가</button>' +
      '</div>';
    } else {
      html += '<div class="ext-msg">아직 불러온 링크가 없어요. 링크를 붙여 넣고 <b>정보 불러오기</b>를 눌러 줘.</div>';
    }
    html += '<div class="share-box">' +
        '<b>📤📥 공유 임베드 목록</b> — 친구와 공식 임베드 링크 목록을 주고받아요. <b>MP3 음원 파일은 절대 포함되지 않아요.</b>' +
        '<div class="share-row">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="extShareExportBtn">📤 공유 목록 내보내기</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="extShareImportBtn">📥 공유 목록 가져오기</button>' +
        '</div>' +
      '</div>';
    body.innerHTML = html;
    if ($('extShareExportBtn')) $('extShareExportBtn').addEventListener('click', exportSharedEmbeds);
    if ($('extShareImportBtn')) $('extShareImportBtn').addEventListener('click', () => $('sharedFileInput').click());

    const urlInput = $('extUrlInput');
    if (urlInput) {
      urlInput.addEventListener('input', () => {
        extAddState.url = urlInput.value;
        if (extAddState.draft || extAddState.manual || extAddState.duplicated || extAddState.error) {
          extAddState.draft = null; extAddState.manual = false; extAddState.duplicated = null; extAddState.error = ''; extAddState.title = ''; extAddState.artist = '';
          const b = $('extAddBtn'); if (b) b.disabled = true;
        }
      });
      urlInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); extFetchFromInput(); } });
    }
    const fetchBtn = $('extFetchBtn');
    if (fetchBtn) fetchBtn.addEventListener('click', extFetchFromInput);
    if ($('extTitleInput')) $('extTitleInput').addEventListener('input', () => {
      extAddState.title = $('extTitleInput').value;
      const b = $('extAddBtn'); if (b) b.disabled = !extAddState.title.trim();
    });
    if ($('extArtistInput')) $('extArtistInput').addEventListener('input', () => { extAddState.artist = $('extArtistInput').value; });
    const addBtn = $('extAddBtn');
    if (addBtn) addBtn.addEventListener('click', commitExtAdd);
  }
  async function extFetchFromInput() {
    const raw = (($('extUrlInput') && $('extUrlInput').value) || extAddState.url || '').trim();
    if (!raw) { toast('SoundCloud 또는 Spotify 링크를 붙여 넣어 줘'); return; }
    extAddState.url = raw;
    extAddState.loading = true; extAddState.error = ''; extAddState.draft = null; extAddState.manual = false; extAddState.duplicated = null; extAddState.title = ''; extAddState.artist = '';
    renderExtAddSheet();
    try {
      const info = await resolveExternalLink(raw);
      const dup = findDuplicateExtTrack(info);
      if (dup) {
        extAddState.duplicated = dup;
      } else {
        extAddState.draft = info;
        extAddState.title = info.title || '';
        extAddState.artist = info.artist || '';
      }
    } catch (e) {
      const fb = buildFallbackExtInfo(raw);
      if (!fb) {
        extAddState.error = '지원하지 않는 링크예요. SoundCloud 트랙(https://soundcloud.com/...) 또는 Spotify 트랙·앨범·플레이리스트(https://open.spotify.com/...) 링크만 추가할 수 있어요.';
      } else {
        extAddState.manual = true;
        extAddState.draft = fb;
        extAddState.title = '';
        extAddState.artist = '';
        extAddState.error = '자동으로 정보를 가져오지 못했어요(oEmbed 응답 실패). 제목·아티스트를 직접 적으면 링크 그대로 공식 임베드로 추가돼요.';
      }
    }
    extAddState.loading = false;
    renderExtAddSheet();
  }
  async function commitExtAdd() {
    const st = extAddState;
    const d = st.draft;
    if (!d || st.duplicated) return;
    const title = (st.title || '').trim();
    if (!title) { toast('제목을 적어 줘'); return; }
    const artist = (st.artist || '').trim() || '알 수 없음';
    const dup = findDuplicateExtTrack(d);
    if (dup) { st.duplicated = dup; renderExtAddSheet(); toast('이미 보관함에 있어요'); return; }
    const track = {
      id: (d.source === 'spotify' ? 'sp-' : 'sc-') + uid(),
      source: d.source, title, artist, album: '',
      sourceUrl: d.sourceUrl, embedSrc: d.embedSrc, artworkUrl: d.artworkUrl || '',
      extId: d.extId || '', extType: d.extType || '',
      fileName: '', mime: d.source, size: 0, duration: 0,
      addedAt: Date.now(), lastPlayedAt: null, playCount: 0, liked: false, lyrics: '', hasCover: false,
      defaultExt: false
    };
    try { await idbPut('tracks', track); } catch (e) { console.warn('ext add', e); toast('저장하지 못했어요'); return; }
    state.tracks.push(track);
    state.trackMap.set(track.id, track);
    sortTracks();
    refreshAll();
    closeSheet('extAddSheet');
    toast('「' + title + '」을(를) ' + (d.source === 'spotify' ? 'Spotify' : 'SoundCloud') + ' 임베드로 추가했어요');
  }

  /* ---------- 확인 시트 ---------- */
  let confirmResolve = null;
  function confirmDialog(opts) {
    return new Promise((resolve) => {
      confirmResolve = resolve;
      $('confirmBody').innerHTML =
        '<div class="confirm-box">' +
          '<div class="confirm-ic" aria-hidden="true"><svg class="ic"><use href="#i-' + (opts.icon || 'trash') + '"></use></svg></div>' +
          '<h2 class="confirm-title" id="confirmTitle">' + esc(opts.title || '확인') + '</h2>' +
          '<p class="confirm-msg">' + esc(opts.msg || '') + '</p>' +
          '<div class="confirm-actions">' +
            '<button type="button" class="btn btn-ghost" id="confirmCancel">' + esc(opts.cancel || '취소') + '</button>' +
            '<button type="button" class="btn ' + (opts.danger === false ? 'btn-primary' : 'btn-danger') + '" id="confirmOk">' + esc(opts.ok || '확인') + '</button>' +
          '</div>' +
        '</div>';
      $('confirmOk').onclick = () => { const r = confirmResolve; confirmResolve = null; closeSheet('confirmSheet'); if (r) r(true); };
      $('confirmCancel').onclick = () => { const r = confirmResolve; confirmResolve = null; closeSheet('confirmSheet'); if (r) r(false); };
      const el = $('confirmSheet');
      el.classList.add('is-open'); el.setAttribute('aria-hidden', 'false');
      if (openSheets.indexOf('confirmSheet') < 0) openSheets.push('confirmSheet');
      document.body.classList.add('sheet-open');
    });
  }

  /* ---------- EQ · FX 시트 ---------- */
  function renderFxSheet() {
    const s = state.settings;
    const preset = s.eqPreset || 'off';
    const gains = s.eq || [0, 0, 0, 0, 0];
    const fmtDb = (v) => (v > 0 ? '+' : '') + v + ' dB';
    let html = '<div class="fx-presets" role="group" aria-label="EQ 프리셋">';
    Object.keys(EQ_PRESETS).forEach((k) => {
      html += '<button type="button" class="fx-preset' + (preset === k ? ' is-on' : '') + '" data-act="fx-preset" data-preset="' + k + '" aria-pressed="' + (preset === k) + '">' + EQ_PRESETS[k].label + '</button>';
    });
    html += '</div>';
    html += '<div class="fx-title">5밴드 이퀄라이저</div>';
    EQ_BANDS.forEach((b, i) => {
      const v = clamp(Number(gains[i]) || 0, -12, 12);
      html += '<div class="fx-row"><label for="fxBand' + i + '">' + b + '</label>' +
        '<input type="range" class="slider" id="fxBand' + i + '" data-band="' + i + '" min="-12" max="12" step="1" value="' + v + '" aria-label="' + b + ' 이득">' +
        '<span class="fx-val" id="fxBandVal' + i + '">' + (v === 0 ? '0 dB' : fmtDb(v)) + '</span></div>';
    });
    html += '<div class="fx-title">808 베이스 부스트</div>' +
      '<div class="fx-row"><label for="fxBass">808</label><input type="range" class="slider" id="fxBass" min="0" max="12" step="1" value="' + (s.bassBoost || 0) + '" aria-label="808 베이스 부스트">' +
      '<span class="fx-val" id="fxBassVal">' + ((s.bassBoost || 0) > 0 ? '+' : '') + (s.bassBoost || 0) + ' dB</span></div>';
    html += '<div class="fx-title">이어폰 공간감</div>' +
      '<div class="fx-row"><label for="fxSpatial">공간감</label><input type="range" class="slider" id="fxSpatial" min="0" max="100" step="5" value="' + (s.spatial || 0) + '" aria-label="이어폰 공간감">' +
      '<span class="fx-val" id="fxSpatialVal">' + (s.spatial || 0) + '%</span></div>';
    html += '<button type="button" class="btn btn-ghost btn-sm btn-block" data-act="fx-all-off">모두 끄기 (원음으로)</button>';
    html += '<div class="fx-note">기본은 전부 OFF예요. 켰을 때만 지연 연결(AudioContext)되고, 모두 끄면 기본 &lt;audio&gt; 경로로 돌아갑니다. 백그라운드 재생 중 소리가 끊기면 OFF를 권장해요.</div>';
    const body = $('fxBody');
    body.innerHTML = html;

    EQ_BANDS.forEach((_, i) => {
      const inp = $('fxBand' + i);
      if (!inp) return;
      inp.addEventListener('input', () => {
        const v = parseInt(inp.value, 10) || 0;
        if (!Array.isArray(state.settings.eq)) state.settings.eq = [0, 0, 0, 0, 0];
        state.settings.eq[i] = v;
        if (state.settings.eqPreset !== 'custom') {
          state.settings.eqPreset = 'custom';
          $$('#fxBody .fx-preset').forEach((b) => { const on = b.dataset.preset === 'custom'; b.classList.toggle('is-on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
        }
        $('fxBandVal' + i).textContent = v === 0 ? '0 dB' : fmtDb(v);
        applyFx(); saveSettings(); updateFXLabels();
      });
    });
    const bass = $('fxBass');
    if (bass) bass.addEventListener('input', () => {
      const v = parseInt(bass.value, 10) || 0;
      state.settings.bassBoost = v;
      $('fxBassVal').textContent = (v > 0 ? '+' : '') + v + ' dB';
      applyFx(); saveSettings(); updateFXLabels();
    });
    const sp = $('fxSpatial');
    if (sp) sp.addEventListener('input', () => {
      const v = parseInt(sp.value, 10) || 0;
      state.settings.spatial = v;
      $('fxSpatialVal').textContent = v + '%';
      applyFx(); saveSettings(); updateFXLabels();
    });
  }
  function fxPickPreset(key) {
    const p = EQ_PRESETS[key];
    if (!p) return;
    state.settings.eqPreset = key;
    if (key !== 'custom') state.settings.eq = p.gains.slice();
    applyFx(); saveSettings(); updateFXLabels();
    renderFxSheet();
    if (key === 'off' && !(state.settings.bassBoost > 0) && !(state.settings.spatial > 0)) {
      toast('EQ OFF — 원음 그대로(기본 오디오 경로)로 돌아갔어요');
    } else {
      toast('EQ 프리셋: ' + p.label);
    }
  }
  function fxAllOff() {
    state.settings.eqPreset = 'off';
    state.settings.eq = [0, 0, 0, 0, 0];
    state.settings.bassBoost = 0;
    state.settings.spatial = 0;
    applyFx(); saveSettings(); updateFXLabels();
    renderFxSheet();
    toast('모두 OFF — 원음 그대로(기본 오디오 경로)로 돌아갔어요');
  }

  /* ---------- 취침 시트 ---------- */
  function renderSleepSheet() {
    const on = !!(state.sleep.endsAt || state.sleep.endOfTrack);
    let html = '<div class="sheet-status" id="sleepStatus">' + (on ? '취침 타이머 <b>' + sleepLabel() + '</b> 남음' : '취침 타이머가 꺼져 있어요.') + '</div>';
    html += '<div class="opt-grid">';
    [15, 30, 45, 60].forEach((m) => { html += '<button type="button" class="opt-btn" data-act="sleep-set" data-min="' + m + '">' + m + '분</button>'; });
    html += '<button type="button" class="opt-btn' + (state.sleep.endOfTrack ? ' is-on' : '') + '" data-act="sleep-set" data-min="end">현재 곡 끝<small>곡이 끝나면 정지</small></button>';
    html += '<button type="button" class="opt-btn" data-act="sleep-clear">끄기<small>타이머 해제</small></button>';
    html += '</div>';
    html += '<p class="hint" style="margin-top:12px">설정한 시간이 되면 재생이 자동으로 멈춰요. 화면을 꺼 둬도 숙면용으로 쓰기 좋아!</p>';
    $('sleepBody').innerHTML = html;
  }

  /* ---------- 배속 시트 ---------- */
  function renderSpeedSheet() {
    const v = clamp(Number(state.settings.speed) || 1, 0.5, 2);
    let html = '<div class="speed-big" id="speedBig">' + v.toFixed(2) + 'x</div>';
    html += '<input type="range" class="slider" id="speedSlider" min="0.5" max="2" step="0.05" value="' + v + '" aria-label="재생 배속">';
    html += '<div class="opt-grid" style="grid-template-columns:repeat(5,1fr)">';
    [0.75, 1.0, 1.25, 1.5, 2.0].forEach((p) => {
      html += '<button type="button" class="opt-btn' + (Math.abs(v - p) < 0.001 ? ' is-on' : '') + '" data-act="speed-set" data-v="' + p + '">' + (p === 1 ? '1.0x' : p + 'x') + '</button>';
    });
    html += '</div><p class="hint" style="margin-top:12px">0.5x ~ 2.0x · 배속을 바꾸면 목소리도 함께 빨라지거나 느려져요.</p>';
    $('speedBody').innerHTML = html;
    const sl = $('speedSlider');
    if (sl) sl.addEventListener('input', () => setSpeed(parseFloat(sl.value)));
  }

  /* ---------- 대기열 시트 ---------- */
  function renderQueueSheet() {
    const q = state.queue;
    const body = $('queueBody');
    if (!q.length) { body.innerHTML = '<div class="trow-note">대기열이 비어 있어요. 곡을 재생하면 여기에 순서대로 모여요.</div>'; return; }
    let html = '<div class="sheet-status">대기열 <b>' + q.length + '곡</b>' + (state.qi >= 0 ? ' · 지금 ' + (state.qi + 1) + '번째' : '') + '</div><div class="tracks">';
    q.forEach((id, i) => {
      const t = state.trackMap.get(id);
      if (!t) return;
      const cur = i === state.qi;
      html += '<div class="qrow' + (cur ? ' is-cur' : '') + '" data-id="' + id + '">' +
        '<button type="button" class="qrow-main" data-act="queue-jump" data-idx="' + i + '">' +
          '<span class="qrow-idx">' + (cur ? '♪' : (i + 1)) + '</span>' +
          '<span class="trow-text">' + trackTitleHtml(t) + '<span class="trow-sub">' + esc(isExtTrack(t) ? trackSubText(t) : (t.artist || '알 수 없음') + ' · ' + fmtTime(t.duration)) + '</span></span>' +
        '</button>' +
        '<div class="qrow-acts">' +
          '<button type="button" class="trow-ico" data-act="queue-up" data-idx="' + i + '"' + (i === 0 ? ' disabled' : '') + ' aria-label="위로"><svg class="ic" aria-hidden="true"><use href="#i-up"></use></svg></button>' +
          '<button type="button" class="trow-ico" data-act="queue-down" data-idx="' + i + '"' + (i === q.length - 1 ? ' disabled' : '') + ' aria-label="아래로"><svg class="ic" aria-hidden="true"><use href="#i-down"></use></svg></button>' +
          '<button type="button" class="trow-ico" data-act="queue-remove" data-idx="' + i + '" aria-label="대기열에서 빼기"><svg class="ic" aria-hidden="true"><use href="#i-close"></use></svg></button>' +
        '</div>' +
      '</div>';
    });
    html += '</div>';
    body.innerHTML = html;
  }

  /* ---------- 플리 담기 시트 (현재 곡 / 메뉴에서 고른 곡) ---------- */
  let plPickTrackId = null;
  function plPickTarget() {
    return state.trackMap.get(plPickTrackId || state.currentId) || null;
  }
  function renderPlPickSheet() {
    const body = $('plPickBody');
    const t = plPickTarget();
    if (!t) { body.innerHTML = '<div class="trow-note">재생 중인 곡이 없어요.</div>'; return; }
    let html = '<div class="sheet-status">' + extBadge(t) + ' 「' + esc(t.title) + '」을(를) 어디에 담을까?</div>';
    if (state.playlists.length) {
      state.playlists.forEach((p) => {
        const isIn = (p.trackIds || []).indexOf(t.id) >= 0;
        html += '<button type="button" class="pickpl" data-act="pick-pl" data-pl="' + p.id + '">' +
          '<span class="pickpl-ic" aria-hidden="true"><svg class="ic"><use href="#i-folder"></use></svg></span>' +
          '<span class="pickpl-txt"><span class="pickpl-name">' + esc(p.name) + '</span><span class="pickpl-sub">' + (p.trackIds || []).length + '곡' + (p.memo ? ' · ' + esc(p.memo) : '') + '</span></span>' +
          '<span class="pickpl-state' + (isIn ? ' is-in' : '') + '">' + (isIn ? '<svg class="ic" aria-hidden="true"><use href="#i-check"></use></svg>담김' : '＋ 담기') + '</span>' +
        '</button>';
      });
    } else {
      html += '<div class="trow-note">아직 플레이리스트가 없어요. 아래에서 첫 플리를 만들어 봐!</div>';
    }
    html += '<button type="button" class="btn btn-ghost btn-block" data-act="pl-new">＋ 새 플레이리스트 만들기</button>';
    body.innerHTML = html;
  }

  /* ---------- 플리에 여러 곡 추가 시트 ---------- */
  let atState = { plId: null, q: '', selected: new Set() };
  function renderAddTracksSheet() {
    const pl = state.playlists.find((p) => p.id === atState.plId);
    if (!pl) { $('addTracksBody').innerHTML = '<div class="trow-note">플레이리스트를 찾을 수 없어요.</div>'; return; }
    $('addTracksTitle').textContent = '「' + pl.name + '」에 곡 추가';
    const body = $('addTracksBody');
    if (!state.tracks.length) {
      body.innerHTML = '<div class="trow-note">보관함에 곡이 없어요. 먼저 ＋ 내 폰 파일 추가로 음원을 담아 줘!</div>';
      return;
    }
    body.innerHTML =
      '<div class="at-search"><svg class="ic" aria-hidden="true"><use href="#i-search"></use></svg>' +
      '<input type="search" id="atSearchInput" placeholder="보관함에서 곡 검색 (제목·아티스트·앨범)" autocomplete="off" aria-label="추가할 곡 검색"></div>' +
      '<div id="atList"></div>' +
      '<div class="at-foot"><button type="button" class="btn btn-primary" id="atConfirmBtn" disabled>0곡 담기</button></div>';
    const si = $('atSearchInput');
    si.value = atState.q;
    si.addEventListener('input', () => { atState.q = si.value; renderAtList(); });
    $('atConfirmBtn').addEventListener('click', commitAddTracks);
    renderAtList();
  }
  function renderAtList() {
    const list = $('atList');
    if (!list) return;
    const pl = state.playlists.find((p) => p.id === atState.plId);
    if (!pl) return;
    const inPl = new Set(pl.trackIds || []);
    const q = (atState.q || '').trim().toLowerCase();
    const items = state.tracks.filter((t) => {
      if (inPl.has(t.id)) return false;
      if (!q) return true;
      return (t.title || '').toLowerCase().includes(q) || (t.artist || '').toLowerCase().includes(q) || (t.album || '').toLowerCase().includes(q) || (t.fileName || '').toLowerCase().includes(q);
    });
    // 이미 담긴 곡도 검색 결과에 있으면 '담김'으로 보여 주기
    const already = q ? state.tracks.filter((t) => inPl.has(t.id) && ((t.title || '').toLowerCase().includes(q) || (t.artist || '').toLowerCase().includes(q) || (t.album || '').toLowerCase().includes(q))) : [];
    if (!items.length && !already.length) {
      list.innerHTML = '<div class="trow-note">' + (q ? '검색 결과가 없어요.' : '보관함의 모든 곡이 이미 이 플리에 담겨 있어!') + '</div>';
    } else {
      let html = '<div class="tracks">';
      items.forEach((t) => {
        const checked = atState.selected.has(t.id);
        html += '<label class="pick-row">' +
          '<input type="checkbox" class="pick-check-input" data-id="' + t.id + '"' + (checked ? ' checked' : '') + '>' +
          '<span class="pick-box" aria-hidden="true"><svg class="ic"><use href="#i-check"></use></svg></span>' +
          '<span class="trow-cover">' + coverInner(t) + '</span>' +
          '<span class="trow-text">' + trackTitleHtml(t) + '<span class="trow-sub">' + esc(trackSubText(t)) + (isExtTrack(t) ? '' : ' · ' + fmtTime(t.duration)) + '</span></span>' +
        '</label>';
      });
      already.forEach((t) => {
        html += '<label class="pick-row is-in">' +
          '<input type="checkbox" checked disabled>' +
          '<span class="pick-box" aria-hidden="true"><svg class="ic"><use href="#i-check"></use></svg></span>' +
          '<span class="trow-cover">' + coverInner(t) + '</span>' +
          '<span class="trow-text">' + trackTitleHtml(t) + '<span class="trow-sub">이미 담김</span></span>' +
        '</label>';
      });
      html += '</div>';
      list.innerHTML = html;
    }
    // 이벤트
    $$('.pick-check-input', list).forEach((cb) => {
      cb.addEventListener('change', () => {
        if (cb.checked) atState.selected.add(cb.dataset.id);
        else atState.selected.delete(cb.dataset.id);
        updateAtConfirm();
      });
    });
    updateAtConfirm();
  }
  function updateAtConfirm() {
    const btn = $('atConfirmBtn');
    if (!btn) return;
    // 이미 담긴 곡이 사라지면 selected 정리
    const n = atState.selected.size;
    btn.textContent = n + '곡 담기';
    btn.disabled = n === 0;
  }
  async function commitAddTracks() {
    const pl = state.playlists.find((p) => p.id === atState.plId);
    if (!pl || !atState.selected.size) return;
    const ids = Array.from(atState.selected);
    // 보관함 정렬 순서대로 추가
    const ordered = state.tracks.filter((t) => atState.selected.has(t.id)).map((t) => t.id);
    ordered.forEach((id) => { if (pl.trackIds.indexOf(id) < 0) pl.trackIds.push(id); });
    pl.updatedAt = Date.now();
    await idbPut('playlists', pl);
    toast(ordered.length + '곡을 「' + pl.name + '」에 담았어요');
    atState.selected = new Set();
    closeSheet('addTracksSheet');
    refreshAll();
  }

  /* ---------- 곡 메뉴 시트 ---------- */
  let tmTrackId = null;
  function renderTrackMenu() {
    const t = state.trackMap.get(tmTrackId);
    const body = $('tmBody');
    if (!t) { body.innerHTML = ''; return; }
    $('tmTitle').textContent = t.title || '곡 메뉴';
    body.innerHTML =
      '<button type="button" class="menu-item" data-act="tm-play" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-play"></use></svg>재생하기</button>' +
      '<button type="button" class="menu-item" data-act="tm-queue-next" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-queue"></use></svg>다음 곡으로 대기열에 넣기</button>' +
      '<button type="button" class="menu-item" data-act="tm-like" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-' + (t.liked ? 'heart' : 'heart-o') + '"></use></svg>' + (t.liked ? '좋아요 해제' : '좋아요 추가') + '</button>' +
      '<button type="button" class="menu-item" data-act="tm-plpick" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-folder"></use></svg>플레이리스트에 담기</button>' +
      '<button type="button" class="menu-item" data-act="tm-edit" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-edit"></use></svg>곡 정보 수정</button>' +
      '<button type="button" class="menu-item danger" data-act="tm-delete" data-id="' + t.id + '"><svg class="ic" aria-hidden="true"><use href="#i-trash"></use></svg>곡 삭제</button>';
  }

  /* ---------- 곡 정보 수정 시트 ---------- */
  let teState = { id: null, coverBlob: null, coverRemoved: false, previewUrl: null };
  function renderTrackEdit() {
    const t = state.trackMap.get(teState.id);
    const body = $('teBody');
    if (!t) { body.innerHTML = ''; return; }
    const coverUrl = teState.previewUrl || coverSrc(t) || '';
    body.innerHTML =
      '<div class="cover-edit">' +
        '<div class="cover-prev" id="teCoverPrev">' + (coverUrl ? '<img src="' + esc(coverUrl) + '" alt="커버 미리보기">' : '<span class="cov-fallback' + (isExtTrack(t) ? ' ext-cov' : '') + '" aria-hidden="true">' + (isExtTrack(t) ? '☁' : '♪') + '</span>') + '</div>' +
        '<div class="cover-edit-btns">' +
          '<button type="button" class="btn btn-ghost btn-sm" id="teCoverPick">커버 사진 바꾸기</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="teCoverReset">기본 커버로</button>' +
        '</div>' +
      '</div>' +
      '<div class="field"><label for="teTitleInput">제목</label><input id="teTitleInput" maxlength="120" value="' + esc(t.title || '') + '" autocomplete="off"></div>' +
      '<div class="field"><label for="teArtistInput">아티스트</label><input id="teArtistInput" maxlength="120" value="' + esc(t.artist === '알 수 없음' ? '' : (t.artist || '')) + '" placeholder="알 수 없음" autocomplete="off"></div>' +
      '<div class="field"><label for="teAlbumInput">앨범</label><input id="teAlbumInput" maxlength="120" value="' + esc(t.album || '') + '" autocomplete="off"></div>' +
      '<div class="field"><label for="teLyricsInput">가사</label><textarea id="teLyricsInput" maxlength="8000" placeholder="가사를 직접 입력할 수 있어요">' + esc(t.lyrics || '') + '</textarea></div>' +
      '<div class="te-actions"><button type="button" class="btn btn-ghost" data-close-sheet="trackEditSheet">취소</button><button type="button" class="btn btn-primary" id="teSaveBtn">저장</button></div>' +
      (isExtTrack(t)
        ? '<div class="te-fileinfo">' + providerLabel(t) + ' 공식 임베드 · ' + esc(t.sourceUrl || '') + '</div>'
        : '<div class="te-fileinfo">파일: ' + esc(t.fileName || '') + ' · ' + fmtBytes(t.size || 0) + ' · ' + fmtTime(t.duration || 0) + '</div>');
    $('teCoverPick').addEventListener('click', () => $('coverInput').click());
    $('teCoverReset').addEventListener('click', () => {
      teState.coverBlob = null; teState.coverRemoved = true;
      if (teState.previewUrl) { URL.revokeObjectURL(teState.previewUrl); teState.previewUrl = null; }
      $('teCoverPrev').innerHTML = '<span class="cov-fallback" aria-hidden="true">♪</span>';
    });
    $('teSaveBtn').addEventListener('click', saveTrackEdit);
  }
  async function saveTrackEdit() {
    const t = state.trackMap.get(teState.id);
    if (!t) return;
    t.title = ($('teTitleInput').value || '').trim() || '제목 없음';
    t.artist = ($('teArtistInput').value || '').trim() || '알 수 없음';
    t.album = ($('teAlbumInput').value || '').trim();
    t.lyrics = $('teLyricsInput').value || '';
    try {
      if (teState.coverBlob) {
        await idbPut('covers', { id: t.id, blob: teState.coverBlob });
        const old = state.coverUrls.get(t.id);
        if (old) { try { URL.revokeObjectURL(old); } catch (e) {} }
        state.coverUrls.set(t.id, URL.createObjectURL(teState.coverBlob));
        t.hasCover = true;
      } else if (teState.coverRemoved) {
        await idbDel('covers', t.id);
        const old = state.coverUrls.get(t.id);
        if (old) { try { URL.revokeObjectURL(old); } catch (e) {} }
        state.coverUrls.delete(t.id);
        t.hasCover = false;
      }
      await idbPut('tracks', t);
    } catch (e) { console.warn('save edit', e); }
    if (teState.previewUrl) { URL.revokeObjectURL(teState.previewUrl); teState.previewUrl = null; }
    closeSheet('trackEditSheet');
    refreshAll();
    updateNowUI();
    updateMediaSession();
    toast('곡 정보를 저장했어요');
  }
  function openTrackEdit(id, fromMenu) {
    const t = state.trackMap.get(id);
    if (!t) return;
    if (fromMenu) closeSheet('trackMenuSheet');
    teState = { id, coverBlob: null, coverRemoved: false, previewUrl: null };
    openSheet('trackEditSheet');
  }

  /* ---------- 플리 이름·메모 시트 ---------- */
  let peState = { id: null };
  function renderPlEdit() {
    const pl = peState.id ? state.playlists.find((p) => p.id === peState.id) : null;
    $('peTitle').textContent = pl ? '플레이리스트 수정' : '새 플레이리스트';
    $('peBody').innerHTML =
      '<div class="field"><label for="peNameInput">이름</label><input id="peNameInput" maxlength="60" placeholder="예: 새벽 드라이브" value="' + esc(pl ? pl.name : '') + '" autocomplete="off"></div>' +
      '<div class="field"><label for="peMemoInput">메모 (선택)</label><input id="peMemoInput" maxlength="200" placeholder="이 플리의 분위기나 메모" value="' + esc(pl ? (pl.memo || '') : '') + '" autocomplete="off"></div>' +
      '<div class="te-actions"><button type="button" class="btn btn-ghost" data-close-sheet="plEditSheet">취소</button><button type="button" class="btn btn-primary" id="peSaveBtn">' + (pl ? '저장' : '만들기') + '</button></div>';
    $('peSaveBtn').addEventListener('click', savePlaylistEdit);
    setTimeout(() => { const n = $('peNameInput'); if (n && !pl) n.focus(); }, 120);
  }
  async function savePlaylistEdit() {
    const name = ($('peNameInput').value || '').trim();
    const memo = ($('peMemoInput').value || '').trim();
    if (!name) { toast('플레이리스트 이름을 적어 줘'); return; }
    if (peState.id) {
      const pl = state.playlists.find((p) => p.id === peState.id);
      if (pl) { pl.name = name; pl.memo = memo; pl.updatedAt = Date.now(); await idbPut('playlists', pl); toast('플레이리스트를 수정했어요'); }
    } else {
      const pl = { id: 'pl-' + uid(), name, memo, trackIds: [], createdAt: Date.now(), updatedAt: Date.now() };
      state.playlists.unshift(pl);
      await idbPut('playlists', pl);
      toast('「' + name + '」 플레이리스트를 만들었어요');
      state.activePlId = pl.id;
    }
    closeSheet('plEditSheet');
    refreshAll();
    if ($('plPickSheet').classList.contains('is-open')) renderPlPickSheet();
    if (state.view === 'library' && state.activePlId) { renderPlaylistDetail(); }
  }

  /* =========================================================
   * 13. 파일 추가 / 삭제 / 플리 조작
   * ======================================================= */
  function openFilePicker() { $('fileInput').click(); }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []).filter(isAudioFile);
    if (!files.length) { toast('음원 파일(MP3·M4A·WAV·FLAC·OGG·AAC)만 추가할 수 있어요'); return; }
    toast('음원을 분석하는 중… (' + files.length + '곡)');
    let added = 0, skipped = 0;
    for (const f of files) {
      try {
        const dup = state.tracks.find((t) => t.fileName === f.name && t.size === f.size);
        if (dup) { skipped++; continue; }
        const parsed = await parseAudioMeta(f);
        const duration = await probeDuration(f);
        const id = uid();
        const track = {
          id,
          title: parsed.title, artist: parsed.artist, album: parsed.album,
          fileName: f.name, mime: f.type || '', size: f.size, duration: duration || 0,
          addedAt: Date.now(), lastPlayedAt: null, playCount: 0, liked: false, lyrics: '',
          hasCover: !!parsed.cover
        };
        await idbPut('audio', { id, blob: f });
        if (parsed.cover && parsed.cover.bytes && parsed.cover.bytes.length > 200) {
          const blob = new Blob([parsed.cover.bytes], { type: parsed.cover.mime || 'image/jpeg' });
          await idbPut('covers', { id, blob });
          state.coverUrls.set(id, URL.createObjectURL(blob));
        }
        await idbPut('tracks', track);
        state.tracks.push(track);
        state.trackMap.set(id, track);
        added++;
      } catch (e) {
        console.warn('add failed', f && f.name, e);
        skipped++;
      }
    }
    if (!state.currentId && state.tracks.length) state.queue = sortTracksBy(state.settings.allSort || 'added').map((t) => t.id);
    refreshAll();
    if (state.view === 'settings') renderStorage();
    toast(added ? added + '곡을 추가했어요' + (skipped ? ' · ' + skipped + '곡은 건너뜀' : '') : (skipped ? '이미 있거나 추가할 수 없는 파일이에요' : '추가한 곡이 없어요'));
  }

  async function deleteTrack(id) {
    const t = state.trackMap.get(id);
    if (!t) return;
    const ext = isExtTrack(t);
    const ok = await confirmDialog({
      title: '이 곡을 삭제할까요?',
      msg: ext
        ? '「' + (t.title || '제목 없음') + '」 ' + providerLabel(t) + ' 임베드 트랙을 보관함에서 지웁니다. 플레이리스트에서도 빠지고, 기본 트랙이면 다시 자동으로 추가되지 않아요.'
        : '「' + (t.title || '제목 없음') + '」 음원 파일이 이 기기 브라우저에서 완전히 지워집니다. 되돌릴 수 없어요.',
      ok: '삭제', cancel: '취소', danger: true, icon: 'trash'
    });
    if (!ok) return;
    const wasCur = state.currentId === id;
    const wasPlaying = wasActivelyPlaying();
    if (isDefaultExtTrack(t)) await rememberDefaultExtRemoved(t.id);
    try {
      await idbDel('tracks', id);
      await idbDel('audio', id);
      await idbDel('covers', id);
    } catch (e) { console.warn('delete', e); }
    state.tracks = state.tracks.filter((x) => x.id !== id);
    state.trackMap.delete(id);
    const cu = state.coverUrls.get(id);
    if (cu) { try { URL.revokeObjectURL(cu); } catch (e) {} state.coverUrls.delete(id); }
    for (const pl of state.playlists) {
      if ((pl.trackIds || []).indexOf(id) >= 0) {
        pl.trackIds = pl.trackIds.filter((x) => x !== id);
        pl.updatedAt = Date.now();
        try { await idbPut('playlists', pl); } catch (e) {}
      }
    }
    const oldQi = state.qi;
    state.queue = state.queue.filter((x) => x !== id);
    if (wasCur) {
      state.countedId = null;
      if (state.queue.length) {
        state.qi = Math.min(Math.max(0, oldQi), state.queue.length - 1);
        state.currentId = null;
        loadTrack(state.queue[state.qi], wasPlaying);
      } else {
        clearNowPlaying();
      }
    } else {
      state.qi = state.queue.indexOf(state.currentId);
    }
    if (state.activePlId && !state.playlists.find((p) => p.id === state.activePlId)) showLibraryIndex();
    refreshAll();
    if (state.view === 'settings') renderStorage();
    toast('곡을 삭제했어요');
  }

  function clearNowPlaying() {
    unmountExtFrame();
    try { audio.pause(); } catch (e) {}
    try { audio.removeAttribute('src'); audio.load(); } catch (e) {}
    if (currentObjectURL) { try { URL.revokeObjectURL(currentObjectURL); } catch (e) {} currentObjectURL = null; }
    state.currentId = null; state.qi = -1; state.countedId = null;
    state.queue = [];
    resetAB(false);
    document.body.classList.remove('is-playing');
    if ('mediaSession' in navigator) { try { navigator.mediaSession.metadata = null; navigator.mediaSession.playbackState = 'none'; } catch (e) {} }
    updateNowUI();
  }

  async function clearAllData() {
    try {
      await idbClear('tracks'); await idbClear('audio'); await idbClear('covers'); await idbClear('playlists');
      // 기본/공유 임베드 트랙도 다시 자동 추가되지 않도록 삭제 플래그 저장
      const removedIds = Array.from(new Set([].concat(
        DEFAULT_EXTERNAL_TRACKS.map((d) => d.id),
        state.tracks.filter(isExtTrack).map((t) => t.id)
      )));
      await idbPut('meta', { key: 'sc_removed_ids', value: removedIds });
    } catch (e) { console.warn(e); }
    state.coverUrls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
    state.coverUrls.clear();
    state.tracks = []; state.trackMap.clear(); state.playlists = []; state.activePlId = null;
    showLibraryIndex();
    clearNowPlaying();
    refreshAll();
    if (state.view === 'settings') renderStorage();
    toast('모든 곡과 플레이리스트를 지웠어요');
  }

  /* ---------- 플레이리스트 조작 ---------- */
  async function savePlaylist(pl) { pl.updatedAt = Date.now(); try { await idbPut('playlists', pl); } catch (e) { console.warn(e); } }

  async function deletePlaylist(id) {
    const pl = state.playlists.find((p) => p.id === id);
    if (!pl) return;
    const ok = await confirmDialog({
      title: '플레이리스트를 삭제할까요?',
      msg: '「' + pl.name + '」 플리(' + (pl.trackIds || []).length + '곡)가 삭제됩니다. 곡 자체는 보관함에 그대로 남아요.',
      ok: '삭제', cancel: '취소', danger: true, icon: 'trash'
    });
    if (!ok) return;
    state.playlists = state.playlists.filter((p) => p.id !== id);
    try { await idbDel('playlists', id); } catch (e) {}
    if (state.activePlId === id) showLibraryIndex();
    refreshAll();
    toast('플레이리스트를 삭제했어요');
  }
  async function movePlaylistTrack(id, dir) {
    const pl = state.playlists.find((p) => p.id === state.activePlId);
    if (!pl) return;
    const i = pl.trackIds.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= pl.trackIds.length) return;
    [pl.trackIds[i], pl.trackIds[j]] = [pl.trackIds[j], pl.trackIds[i]];
    await savePlaylist(pl);
    refreshAll();
  }
  async function removePlaylistTrack(id) {
    const pl = state.playlists.find((p) => p.id === state.activePlId);
    if (!pl) return;
    pl.trackIds = pl.trackIds.filter((x) => x !== id);
    await savePlaylist(pl);
    refreshAll();
    toast('플리에서 뺐어요');
  }
  async function togglePickPlaylist(plId, trackId) {
    const pl = state.playlists.find((p) => p.id === plId);
    if (!pl) return;
    const i = pl.trackIds.indexOf(trackId);
    if (i >= 0) { pl.trackIds.splice(i, 1); toast('「' + pl.name + '」에서 뺐어요'); }
    else { pl.trackIds.push(trackId); toast('「' + pl.name + '」에 담았어요'); }
    await savePlaylist(pl);
    renderPlPickSheet();
    refreshAll();
  }
  async function queueNextTrack(id) {
    const t = state.trackMap.get(id);
    if (!t) return;
    const existing = state.queue.indexOf(id);
    if (existing >= 0) {
      state.queue.splice(existing, 1);
      if (existing < state.qi) state.qi--;
    }
    if (!state.queue.length) { state.queue = [id]; state.qi = -1; }
    const ins = state.qi + 1;
    state.queue.splice(ins, 0, id);
    state.qi = state.queue.indexOf(state.currentId);
    updateNowUI();
    toast('다음 곡으로 대기열에 넣었어요' + (state.currentId ? '' : ' — 곡을 누르면 바로 재생돼요'));
  }

  /* ---------- 대기열 조작 ---------- */
  function queueJump(idx) {
    if (idx < 0 || idx >= state.queue.length) return;
    closeSheet('queueSheet');
    playIndex(idx, true);
  }
  function queueMove(idx, dir) {
    const j = idx + dir;
    if (idx < 0 || j < 0 || j >= state.queue.length) return;
    const curId = state.currentId;
    [state.queue[idx], state.queue[j]] = [state.queue[j], state.queue[idx]];
    state.qi = state.queue.indexOf(curId);
    renderQueueSheet();
    if (state.activePlId) { /* noop */ }
  }
  function queueRemove(idx) {
    if (idx < 0 || idx >= state.queue.length) return;
    const wasCur = idx === state.qi;
    const curId = state.currentId;
    state.queue.splice(idx, 1);
    if (wasCur) {
      state.countedId = null;
      if (state.queue.length) {
        state.qi = Math.min(idx, state.queue.length - 1);
        state.currentId = null;
        loadTrack(state.queue[state.qi], !audio.paused);
      } else {
        clearNowPlaying();
      }
      closeSheet('queueSheet');
    } else {
      state.qi = state.queue.indexOf(curId);
      renderQueueSheet();
    }
  }

  /* =========================================================
   * 14. 백업 내보내기 / 가져오기
   * ======================================================= */
  function exportBackup() {
    const data = {
      app: 'gini-music', version: 3, exportedAt: new Date().toISOString(),
      note: '메타데이터 백업입니다. 음원 파일 자체는 포함되지 않으며 기기에 그대로 남습니다. 외부 임베드 트랙은 링크 정보로 다시 붙습니다.',
      tracks: state.tracks.map((t) => ({
        id: t.id, fileName: t.fileName || '', size: t.size || 0,
        title: t.title || '', artist: t.artist || '', album: t.album || '',
        liked: !!t.liked, lyrics: t.lyrics || '', playCount: t.playCount || 0,
        lastPlayedAt: t.lastPlayedAt || null, addedAt: t.addedAt || 0, duration: t.duration || 0,
        source: t.source || 'local', sourceUrl: t.sourceUrl || '', embedSrc: t.embedSrc || '',
        artworkUrl: t.artworkUrl || '', extId: t.extId || '', extType: t.extType || '', defaultExt: !!t.defaultExt, shared: !!t.shared
      })),
      playlists: state.playlists.map((p) => ({
        id: p.id, name: p.name, memo: p.memo || '', trackIds: (p.trackIds || []).slice(),
        createdAt: p.createdAt || 0, updatedAt: p.updatedAt || 0
      }))
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'gini-music-backup-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 4000);
    toast('메타데이터 백업을 내보냈어요 (음원 파일은 기기에 그대로)');
  }
  async function importBackupFile(file) {
    let data = null;
    try { data = JSON.parse(await file.text()); } catch (e) { toast('백업 파일을 읽을 수 없어요'); return; }
    if (!data || data.app !== 'gini-music' || !Array.isArray(data.tracks)) { toast('기니 뮤직 백업 파일이 아니에요'); return; }
    let matched = 0, unmatched = 0;
    for (const bt of data.tracks) {
      let t = state.trackMap.get(bt.id);
      if (!t && bt.fileName) t = state.tracks.find((x) => x.fileName === bt.fileName && (!bt.size || x.size === bt.size));
      if (!t && (bt.source === 'soundcloud' || bt.source === 'spotify') && bt.sourceUrl && bt.embedSrc) {
        // 외부 임베드 트랙은 파일이 없어도 링크 정보로 바로 복원
        t = {
          id: bt.id, source: bt.source, title: bt.title || '제목 없음', artist: bt.artist || '알 수 없음', album: bt.album || '',
          sourceUrl: bt.sourceUrl, embedSrc: bt.embedSrc, artworkUrl: bt.artworkUrl || '',
          extId: bt.extId || '', extType: bt.extType || '',
          fileName: '', mime: bt.source, size: 0, duration: 0,
          addedAt: bt.addedAt || Date.now(), lastPlayedAt: bt.lastPlayedAt || null, playCount: bt.playCount || 0,
          liked: !!bt.liked, lyrics: bt.lyrics || '', hasCover: false, defaultExt: !!bt.defaultExt, shared: !!bt.shared
        };
        state.tracks.push(t);
        state.trackMap.set(t.id, t);
        try { await idbPut('tracks', t); } catch (e) {}
        matched++;
        continue;
      }
      if (!t) { unmatched++; continue; }
      if (typeof bt.title === 'string' && bt.title) t.title = bt.title;
      if (typeof bt.artist === 'string' && bt.artist) t.artist = bt.artist;
      if (typeof bt.album === 'string') t.album = bt.album;
      t.liked = !!bt.liked;
      if (typeof bt.lyrics === 'string') t.lyrics = bt.lyrics;
      if (typeof bt.playCount === 'number') t.playCount = bt.playCount;
      if (bt.lastPlayedAt) t.lastPlayedAt = bt.lastPlayedAt;
      if (bt.sourceUrl && !t.sourceUrl) t.sourceUrl = bt.sourceUrl;
      if (bt.embedSrc && !t.embedSrc) t.embedSrc = bt.embedSrc;
      if (bt.artworkUrl && !t.artworkUrl) t.artworkUrl = bt.artworkUrl;
      try { await idbPut('tracks', t); } catch (e) {}
      matched++;
    }
    let plCount = 0;
    for (const bp of (data.playlists || [])) {
      if (!bp || !bp.id) continue;
      const ids = (bp.trackIds || []).filter((tid) => state.trackMap.has(tid));
      let ex = state.playlists.find((p) => p.id === bp.id) || state.playlists.find((p) => p.name === bp.name);
      if (ex) {
        ex.name = bp.name || ex.name;
        ex.memo = bp.memo || '';
        ex.trackIds = Array.from(new Set([].concat(ex.trackIds || [], ids)));
        ex.updatedAt = Date.now();
        await savePlaylist(ex);
      } else {
        ex = { id: bp.id, name: bp.name || '가져온 플리', memo: bp.memo || '', trackIds: ids, createdAt: bp.createdAt || Date.now(), updatedAt: Date.now() };
        state.playlists.push(ex);
        await savePlaylist(ex);
      }
      plCount++;
    }
    refreshAll();
    if (state.view === 'settings') renderStorage();
    toast('백업 적용: 곡 정보 ' + matched + '개 · 플리 ' + plCount + '개' + (unmatched ? ' · 기기에 없는 곡 ' + unmatched + '개는 나중에 파일을 추가하면 붙어요' : ''));
  }

  /* =========================================================
   * 15. 테마 / 설치 / 검색 / 뷰 전환
   * ======================================================= */
  const THEME_COLORS = { hiphop: '#0b0d10', purple: '#0c0916', emerald: '#06110f', crimson: '#0f0709' };
  function applyTheme(name) {
    if (!/^(hiphop|purple|emerald|crimson)$/.test(name || '')) name = 'hiphop';
    state.settings.theme = name;
    if (name === 'hiphop') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', name);
    try { localStorage.setItem('gini_theme_v1', name === 'hiphop' ? '' : name); } catch (e) {}
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', THEME_COLORS[name]);
    renderThemeSwatches();
    vizAccent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#1ed760';
    saveSettings();
  }
  function triggerInstall() {
    if (state.deferredPrompt) {
      const dp = state.deferredPrompt;
      state.deferredPrompt = null;
      dp.prompt();
      if (dp.userChoice && dp.userChoice.then) {
        dp.userChoice.then((r) => toast(r && r.outcome === 'accepted' ? '설치를 시작해요!' : '설치를 취소했어요')).catch(() => {});
      }
      return;
    }
    if (state.view !== 'settings') goView('settings');
    const help = $('installHelp');
    if (help) { help.hidden = false; help.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
    toast('브라우저 메뉴에서 「홈 화면에 추가 / 앱 설치」를 골라 줘');
  }

  function goView(name) {
    if (['home', 'library', 'search', 'settings'].indexOf(name) < 0) name = 'home';
    state.view = name;
    $$('.view').forEach((v) => { v.hidden = v.dataset.view !== name; });
    $$('.tab').forEach((t) => {
      const on = t.dataset.nav === name;
      t.classList.toggle('is-on', on);
      if (on) t.setAttribute('aria-current', 'page'); else t.removeAttribute('aria-current');
    });
    try { window.scrollTo(0, 0); } catch (e) {}
    if (name === 'settings') renderStorage();
  }

  let npOpen = false;
  function openNP() {
    npOpen = true;
    $('npSheet').classList.add('is-open');
    $('npSheet').setAttribute('aria-hidden', 'false');
    document.body.classList.add('np-open');
    updateNowUI();
    setTimeout(() => { sizeVizCanvas(); startViz(); }, 60);
  }
  function closeNP() {
    npOpen = false;
    $('npSheet').classList.remove('is-open');
    $('npSheet').setAttribute('aria-hidden', 'true');
    document.body.classList.remove('np-open');
    stopViz();
  }

  function refreshAll() {
    sortTracks();
    renderHome();
    renderLibrary();
    if (state.activePlId) renderPlaylistDetail();
    renderSearch();
    updateNowUI();
    updateRepeatUI();
    if (state.view === 'settings') renderStorage();
  }

  /* =========================================================
   * 16. 이벤트 바인딩
   * ======================================================= */
  function bindSwipe(el, onPrev, onNext) {
    let sx = 0, sy = 0, tracking = false, moved = false;
    el.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      sx = e.touches[0].clientX; sy = e.touches[0].clientY; tracking = true; moved = false;
    }, { passive: true });
    el.addEventListener('touchmove', (e) => {
      if (!tracking) return;
      const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
      if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.2) moved = true;
    }, { passive: true });
    el.addEventListener('touchend', (e) => {
      if (!tracking) return;
      tracking = false;
      const t = e.changedTouches[0];
      const dx = t.clientX - sx, dy = t.clientY - sy;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        if (dx < 0) onNext(); else onPrev();
        if (el === $('miniOpen')) { el._swipedAt = Date.now(); }
      }
    }, { passive: true });
  }

  function bindEvents() {
    /* 파일 추가 */
    $('topAddBtn').addEventListener('click', openFilePicker);
    $('fileInput').addEventListener('change', () => {
      const files = $('fileInput').files;
      if (files && files.length) addFiles(files);
      $('fileInput').value = '';
    });
    // 드래그 앤 드롭 (PC)
    window.addEventListener('dragover', (e) => { if (e.dataTransfer && Array.from(e.dataTransfer.types || []).indexOf('Files') >= 0) e.preventDefault(); });
    window.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files || !e.dataTransfer.files.length) return;
      e.preventDefault();
      if (e.dataTransfer.files[0] && e.dataTransfer.files[0].type && e.dataTransfer.files[0].type.startsWith('image/')) return;
      addFiles(e.dataTransfer.files);
    });

    /* 설치 */
    $('topInstallBtn').addEventListener('click', triggerInstall);
    $('installBtn').addEventListener('click', triggerInstall);
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.deferredPrompt = e; });
    window.addEventListener('appinstalled', () => { state.deferredPrompt = null; toast('기니 뮤직을 홈 화면에 설치했어요!'); });

    /* 보관함 */
    $('plNewBtn').addEventListener('click', () => { peState = { id: null }; openSheet('plEditSheet'); });
    $('allSort').addEventListener('change', () => {
      state.settings.allSort = $('allSort').value;
      saveSettings();
      renderLibrary();
      updateNowUI();
    });
    $('backupExportBtn').addEventListener('click', exportBackup);
    $('backupExportBtn2').addEventListener('click', exportBackup);
    $('backupImportBtn').addEventListener('click', () => $('backupFileInput').click());
    $('backupImportBtn2').addEventListener('click', () => $('backupFileInput').click());
    $('backupFileInput').addEventListener('change', () => {
      const f = $('backupFileInput').files && $('backupFileInput').files[0];
      if (f) importBackupFile(f);
      $('backupFileInput').value = '';
    });
    /* v3 공유 임베드 목록 내보내기 / 가져오기 */
    $('shareExportBtn').addEventListener('click', exportSharedEmbeds);
    $('shareImportBtn').addEventListener('click', () => $('sharedFileInput').click());
    $('sharedFileInput').addEventListener('change', () => {
      const f = $('sharedFileInput').files && $('sharedFileInput').files[0];
      if (f) importSharedEmbedsFile(f);
      $('sharedFileInput').value = '';
    });
    $('storageRefreshBtn').addEventListener('click', renderStorage);
    $('clearAllBtn').addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '모든 곡과 플리를 지울까요?',
        msg: '이 기기 브라우저에 저장된 음원 파일(' + state.tracks.length + '곡)과 플레이리스트(' + state.playlists.length + '개), 좋아요·가사가 전부 삭제됩니다. 되돌릴 수 없어요.',
        ok: '전부 지우기', cancel: '취소', danger: true, icon: 'trash'
      });
      if (ok) clearAllData();
    });

    /* 검색 */
    $('searchInput').addEventListener('input', () => {
      state.searchQuery = $('searchInput').value;
      $('searchClear').hidden = !state.searchQuery;
      renderSearch();
    });
    $('searchClear').addEventListener('click', () => {
      $('searchInput').value = ''; state.searchQuery = ''; $('searchClear').hidden = true;
      renderSearch(); $('searchInput').focus();
    });

    /* 미니 플레이어 */
    $('miniOpen').addEventListener('click', () => {
      const el = $('miniOpen');
      if (el._swipedAt && Date.now() - el._swipedAt < 500) return;
      openNP();
    });
    bindSwipe($('miniOpen'), () => prevTrack(), () => nextTrack(false));
    $('pbPlay').addEventListener('click', togglePlay);
    $('pbNext').addEventListener('click', () => nextTrack(false));
    $('pbLike').addEventListener('click', toggleLikeCurrent);

    /* 외부 임베드 도크 (SoundCloud · Spotify) */
    $('extDockOpen').addEventListener('click', openNP);
    $('extDockClose').addEventListener('click', () => {
      const t = currentTrack();
      if (t && isExtTrack(t)) { clearNowPlaying(); toast('임베드 재생을 닫았어요'); }
    });

    /* 지금 재생 */
    $('npClose').addEventListener('click', closeNP);
    $('npBackdrop').addEventListener('click', closeNP);
    $('npPlay').addEventListener('click', togglePlay);
    $('npPrev').addEventListener('click', prevTrack);
    $('npNext').addEventListener('click', () => nextTrack(false));
    $('npShuffle').addEventListener('click', toggleShuffle);
    $('npRepeat').addEventListener('click', cycleRepeat);
    if ($('npLike')) $('npLike').addEventListener('click', toggleLikeCurrent);
    if ($('npLikeM')) $('npLikeM').addEventListener('click', toggleLikeCurrent);
    if ($('npPlBtnM')) $('npPlBtnM').addEventListener('click', () => { if (state.currentId) { plPickTrackId = state.currentId; openSheet('plPickSheet'); } else toast('재생 중인 곡이 없어요'); });
    $('npEdit').addEventListener('click', () => { if (state.currentId) openTrackEdit(state.currentId, false); else toast('재생 중인 곡이 없어요'); });
    $('npPlBtn').addEventListener('click', () => { if (state.currentId) { plPickTrackId = state.currentId; openSheet('plPickSheet'); } else toast('재생 중인 곡이 없어요'); });
    $('npEqBtn').addEventListener('click', () => openSheet('fxSheet'));
    $('npAbBtn').addEventListener('click', abCycle);
    $('npSpeedBtn').addEventListener('click', () => openSheet('speedSheet'));
    $('npSleepBtn').addEventListener('click', () => openSheet('sleepSheet'));
    $('npQueueBtn').addEventListener('click', () => openSheet('queueSheet'));
    $('npLyricsBtn').addEventListener('click', toggleLyrics);
    bindSwipe($('npStage'), () => prevTrack(), () => nextTrack(false));

    const seekNp = $('seekNp');
    seekNp.addEventListener('input', () => {
      seeking = true;
      const dur = isFinite(audio.duration) ? audio.duration : 0;
      if (dur > 0) $('npCur').textContent = fmtTime((seekNp.value / 1000) * dur);
    });
    seekNp.addEventListener('change', () => {
      const dur = isFinite(audio.duration) ? audio.duration : 0;
      if (dur > 0) { try { audio.currentTime = (seekNp.value / 1000) * dur; } catch (e) {} }
      seeking = false;
      updateTimeUI();
    });

    /* 커버 이미지 선택 */
    $('coverInput').addEventListener('change', async () => {
      const f = $('coverInput').files && $('coverInput').files[0];
      $('coverInput').value = '';
      if (!f) return;
      try {
        const blob = await fileToCoverBlob(f);
        if (teState.previewUrl) { try { URL.revokeObjectURL(teState.previewUrl); } catch (e) {} }
        teState.coverBlob = blob; teState.coverRemoved = false;
        teState.previewUrl = URL.createObjectURL(blob);
        const prev = $('teCoverPrev');
        if (prev) prev.innerHTML = '<img src="' + teState.previewUrl + '" alt="커버 미리보기">';
      } catch (e) { toast('이미지를 읽을 수 없어요'); }
    });

    /* 전역 클릭 위임 */
    document.addEventListener('click', (e) => {
      const closeBtn = e.target.closest('[data-close-sheet]');
      if (closeBtn) { closeSheet(closeBtn.dataset.closeSheet); return; }
      const themeBtn = e.target.closest('[data-theme-pick]');
      if (themeBtn) { applyTheme(themeBtn.dataset.themePick); return; }
      const navBtn = e.target.closest('[data-nav]');
      if (navBtn) {
        const name = navBtn.dataset.nav;
        if (name === 'library') showLibraryIndex();
        goView(name);
        return;
      }
      const actBtn = e.target.closest('[data-act]');
      if (actBtn) { handleAct(actBtn.dataset.act, actBtn, e); }
    });

    /* 키보드 */
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (closeTopSheet()) return;
        if (npOpen) closeNP();
      }
    });

    window.addEventListener('resize', () => { if (npOpen) sizeVizCanvas(); });
  }

  async function handleAct(act, el, e) {
    const id = el.dataset.id;
    switch (act) {
      case 'add-files': openFilePicker(); break;
      case 'ext-add': openExtAddSheet(); break;

      /* 재생 */
      case 'play-row': playFromList(el.dataset.ctx || '', id); break;
      case 'play-all': playAll(false); break;
      case 'shuffle-all': playAll(true); break;
      case 'play-liked': playCollection(state.listIds.liked || [], false, '좋아요한 곡 전체 재생'); break;
      case 'shuffle-liked': playCollection(state.listIds.liked || [], true, '좋아요한 곡 셔플'); break;
      case 'play-recent': playCollection(state.listIds.homeRecent || [], false, '최근 들은 곡 재생'); break;
      case 'play-top': playCollection(state.listIds.homeTop || [], false, 'TOP 10 재생'); break;
      case 'play-pl': {
        const pl = state.playlists.find((p) => p.id === id);
        if (!pl) break;
        playCollection((pl.trackIds || []).filter((t) => state.trackMap.has(t)), false, '「' + pl.name + '」 전체 재생');
        break;
      }
      case 'shuffle-pl': {
        const pl = state.playlists.find((p) => p.id === id);
        if (!pl) break;
        playCollection((pl.trackIds || []).filter((t) => state.trackMap.has(t)), true, '「' + pl.name + '」 셔플');
        break;
      }
      case 'like': toggleLike(id); break;
      case 'menu': tmTrackId = id; openSheet('trackMenuSheet'); break;

      /* 곡 메뉴 */
      case 'tm-play': {
        closeSheet('trackMenuSheet');
        const ctx = state.listIds.all && state.listIds.all.indexOf(id) >= 0 ? 'all' : '';
        if (ctx) playFromList('all', id);
        else { state.queue = [id]; state.qi = 0; applyFx(); loadTrack(id, true); }
        break;
      }
      case 'tm-queue-next': closeSheet('trackMenuSheet'); queueNextTrack(id); break;
      case 'tm-like': closeSheet('trackMenuSheet'); toggleLike(id); break;
      case 'tm-plpick': closeSheet('trackMenuSheet'); plPickTrackId = id; openSheet('plPickSheet'); break;
      case 'tm-edit': openTrackEdit(id, true); break;
      case 'tm-delete': closeSheet('trackMenuSheet'); deleteTrack(id); break;

      /* 플레이리스트 */
      case 'pl-new': closeSheet('plPickSheet'); peState = { id: null }; openSheet('plEditSheet'); break;
      case 'pl-open': openPlaylist(id); break;
      case 'pl-back': showLibraryIndex(); renderLibrary(); window.scrollTo(0, 0); break;
      case 'pl-edit': peState = { id }; openSheet('plEditSheet'); break;
      case 'pl-delete': deletePlaylist(id); break;
      case 'pl-add-tracks': atState = { plId: id, q: '', selected: new Set() }; openSheet('addTracksSheet'); break;
      case 'pl-up': movePlaylistTrack(id, -1); break;
      case 'pl-down': movePlaylistTrack(id, 1); break;
      case 'pl-remove': removePlaylistTrack(id); break;
      case 'pick-pl': if (plPickTarget()) togglePickPlaylist(el.dataset.pl, plPickTarget().id); break;

      /* EQ · FX */
      case 'fx-preset': fxPickPreset(el.dataset.preset); break;
      case 'fx-all-off': fxAllOff(); break;

      /* 취침 · 배속 */
      case 'sleep-set': setSleep(el.dataset.min === 'end' ? 'end' : parseInt(el.dataset.min, 10)); break;
      case 'sleep-clear': clearSleep(true); renderSleepSheet(); break;
      case 'speed-set': setSpeed(parseFloat(el.dataset.v)); break;

      /* 대기열 */
      case 'queue-jump': queueJump(parseInt(el.dataset.idx, 10)); break;
      case 'queue-up': queueMove(parseInt(el.dataset.idx, 10), -1); break;
      case 'queue-down': queueMove(parseInt(el.dataset.idx, 10), 1); break;
      case 'queue-remove': queueRemove(parseInt(el.dataset.idx, 10)); break;
      default: break;
    }
  }

  function fileToCoverBlob(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const S = 512;
          const c = document.createElement('canvas'); c.width = S; c.height = S;
          const g = c.getContext('2d');
          const scale = Math.max(S / img.width, S / img.height);
          const dw = img.width * scale, dh = img.height * scale;
          g.drawImage(img, (S - dw) / 2, (S - dh) / 2, dw, dh);
          URL.revokeObjectURL(url);
          c.toBlob((b) => { if (b) resolve(b); else reject(new Error('toBlob')); }, 'image/jpeg', 0.86);
        } catch (err) { URL.revokeObjectURL(url); reject(err); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('image load')); };
      img.src = url;
    });
  }

  /* =========================================================
   * 17. 초기화
   * ======================================================= */
  async function init() {
    try { db = await openDB(); } catch (e) { console.error('indexedDB open', e); toast('브라우저 저장소를 열 수 없어요'); return; }
    const [tracks, playlists, metaSettings, covers] = await Promise.all([
      idbGetAll('tracks').catch(() => []),
      idbGetAll('playlists').catch(() => []),
      idbGet('meta', 'settings').catch(() => null),
      idbGetAll('covers').catch(() => [])
    ]);
    state.settings = Object.assign({}, DEFAULT_SETTINGS, metaSettings && metaSettings.value ? metaSettings.value : {});
    if (!Array.isArray(state.settings.eq) || state.settings.eq.length !== 5) state.settings.eq = [0, 0, 0, 0, 0];
    state.settings.speed = clamp(Number(state.settings.speed) || 1, 0.5, 2);

    (covers || []).forEach((c) => {
      if (c && c.blob) { try { state.coverUrls.set(c.id, URL.createObjectURL(c.blob)); } catch (e) {} }
    });
    state.tracks = (tracks || []).slice();
    sortTracks();
    /* v3: ./shared-embeds.json 공유 목록 동기화(+ '세'→'ㅤ' 제목 마이그레이션) — 실패 시 내장 기본값 폴백 */
    try { await syncSharedEmbeds(); } catch (e) { console.warn('syncSharedEmbeds', e); }
    state.playlists = (playlists || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    state.queue = sortTracksBy(state.settings.allSort || 'added').map((t) => t.id);
    state.qi = -1;

    applyTheme(state.settings.theme || 'hiphop');
    if ($('appVer')) $('appVer').textContent = APP_VERSION;
    bindEvents();
    bindMediaSession();
    refreshAll();
    goView('home');
    updateNowUI();
    updateSleepUI();
    if (!state.tracks.length) $('homeEmpty').hidden = false;

    /* Service Worker 등록 (앱 셸 오프라인 캐시) */
    if ('serviceWorker' in navigator) {
      const registerSW = () => {
        /* v3.0.1: 구버전(v2) SW가 캐시한 옛 CSS·JS로 첫 화면이 섞이지 않게, 새 SW가 제어권을 가져오면 한 번만 새로고침 */
        const hadController = !!navigator.serviceWorker.controller;
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!hadController) return;
          try {
            if (sessionStorage.getItem('gini_sw_reloaded') === '1') return;
            sessionStorage.setItem('gini_sw_reloaded', '1');
          } catch (e) {}
          location.reload();
        });
        navigator.serviceWorker.register('./sw.js').then((reg) => {
          try { reg.update(); } catch (e) {}
          document.addEventListener('visibilitychange', () => {
            if (!document.hidden) { try { reg.update(); } catch (e) {} }
          });
        }).catch((err) => console.warn('SW 등록 실패', err));
      };
      if (document.readyState === 'complete') registerSW();
      else window.addEventListener('load', registerSW, { once: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
