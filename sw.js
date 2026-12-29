/* 기니 뮤직 — 오프라인 앱 셸 Service Worker (gini-music-v3.1)
 *
 * · [v3.1] 캐시 이름 gini-music-v3.1 — SoundCloud 공식 Widget API(w.soundcloud.com/player/api.js)는
 *   외부 도메인이라 이 SW 가 가로채지 않는다(url.origin !== self.location.origin → 그대로 통과).
 * · [v3.0.1] 셸 설치 시 cache:'reload' 로 받아 GitHub Pages HTTP 캐시(10분)의 옛 CSS·JS가
 *   새 캐시에 들어가지 않게 한다. (v2 → v3 첫 업그레이드 화면 섞임 방지)
 * · 앱 셸(HTML·CSS·JS·manifest·아이콘·shared-embeds.json)만 캐시한다.
 * · shared-embeds.json(공유 임베드 목록)은 network-first — 온라인이면 최신 목록을 받아
 *   캐시도 갱신하고, 오프라인이면 캐시된 목록을 돌려준다. 새로고침 한 번에 최신 반영.
 * · 오디오/비디오 요청, Range 요청, blob:·data: URL, 외부 도메인(SoundCloud·Spotify 임베드 등)은
 *   절대 가로채지 않는다. (임베드 iframe·oEmbed 는 사이트 기본 동작 그대로)
 * · 페이지 이동(navigation)은 network-first, 오프라인이면 캐시된 셸.
 * · 정적 셸 자산은 cache-first.
 */
var CACHE_NAME = 'gini-music-v3.1';
var SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './shared-embeds.json'
];
var SHARED_EMBEDS = './shared-embeds.json';
var AUDIO_RE = /\.(mp3|m4a|mp4|aac|wav|flac|ogg|oga|opus|weba|webm)$/i;

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE_NAME; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isSharedEmbeds(url) {
  return /\/shared-embeds\.json$/i.test(url.pathname);
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;

  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (url.origin !== self.location.origin) return;

  /* 오디오·Range 요청은 손대지 않는다 (브라우저 기본 스트리밍에 맡김) */
  if (request.headers.has('range')) return;
  var dest = request.destination;
  if (dest === 'audio' || dest === 'video' || dest === 'track') return;
  if (AUDIO_RE.test(url.pathname)) return;

  /* 공유 임베드 목록: network-first (최신을 받아 캐시 갱신, 오프라인이면 캐시 폴백) */
  if (isSharedEmbeds(url)) {
    event.respondWith(
      fetch(request, { cache: 'no-store' }).then(function (res) {
        if (res && res.ok) {
          var copy = res.clone();
          caches.open(CACHE_NAME).then(function (c) { c.put(SHARED_EMBEDS, copy); }).catch(function () {});
        }
        return res;
      }).catch(function () {
        return caches.match(SHARED_EMBEDS, { ignoreSearch: true }).then(function (cached) {
          return cached || new Response('{"version":1,"items":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        });
      })
    );
    return;
  }

  /* 페이지 이동: network-first → 오프라인 캐시 폴백 */
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function (c) { c.put('./index.html', copy); }).catch(function () {});
        return res;
      }).catch(function () {
        return caches.match(request, { ignoreSearch: true }).then(function (cached) {
          return cached || caches.match('./index.html');
        });
      })
    );
    return;
  }

  /* 정적 자산: cache-first, 없으면 네트워크 */
  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(function (cached) {
      if (cached) return cached;
      return fetch(request).then(function (res) {
        if (res && res.status === 200 && res.type === 'basic') {
          var copy = res.clone();
          caches.open(CACHE_NAME).then(function (c) { c.put(request, copy); }).catch(function () {});
        }
        return res;
      });
    })
  );
});
