/* 기니 뮤직 — 오프라인 앱 셸 Service Worker (gini-music-v2)
 *
 * · 앱 셸(HTML·CSS·JS·manifest·아이콘)만 캐시한다.
 * · 오디오/비디오 요청, Range 요청, blob:·data: URL, 외부 도메인(SoundCloud·Spotify 임베드 등)은
 *   절대 가로채지 않는다. (음원은 IndexedDB → blob URL 로 재생되므로 네트워크를 타지 않는다)
 * · 페이지 이동(navigation)은 network-first, 오프라인이면 캐시된 셸.
 * · 정적 셸 자산은 cache-first.
 */
var CACHE_NAME = 'gini-music-v2';
var SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png'
];
var AUDIO_RE = /\.(mp3|m4a|mp4|aac|wav|flac|ogg|oga|opus|weba|webm)$/i;

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(SHELL);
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
