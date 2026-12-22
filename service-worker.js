/* =========================================
   EDUREACH SERVICE WORKER
   - Precaches the application shell (pages, scripts, styles, icons).
   - Caches the Firebase SDK scripts so pages can start offline.
   - Never touches Firebase/Firestore network traffic: lesson, quiz and
     progress DATA is stored in IndexedDB by edureach-store.js.

   Bump CACHE_NAME whenever you deploy changed files so users
   receive the new version.
========================================= */
'use strict';

const CACHE_NAME = 'edureach-shell-v3';
const BASE = self.registration.scope;

const FILES = [
  '', 'index.html', 'login.html', 'register.html', 'teacher-register.html',
  'student-dashboard.html', 'student-lessons.html', 'student-quiz.html',
  'teacher-dashboard.html', 'teacher-courses.html', 'teacher-lessons.html',
  'teacher-quizzes.html', 'teacher-students.html', 'teacher-analytics.html',
  'admin-dashboard.html', 'profile.html',
  'app.js', 'login.js', 'register.js', 'teacher-register.js', 'firebase.js',
  'edureach-store.js', 'offline.js', 'style.css',
  'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png'
];

const SDK_URLS = [
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js',
  'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore-compat.js'
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);

    // Cache files one by one: a single missing file must not break installation.
    await Promise.all(FILES.map(async file => {
      const url = new URL(file || './', BASE).href;
      try {
        const response = await fetch(url, { cache: 'reload' });
        if (response.ok) await cache.put(url, response);
        else console.warn('[EduReach SW] not cached (HTTP ' + response.status + '):', url);
      } catch (err) {
        console.warn('[EduReach SW] could not cache:', url);
      }
    }));

    await Promise.all(SDK_URLS.map(async url => {
      try {
        const response = await fetch(url, { mode: 'no-cors', cache: 'reload' });
        if (response && (response.ok || response.type === 'opaque')) await cache.put(url, response);
      } catch (err) {
        console.warn('[EduReach SW] Firebase SDK not cached:', url);
      }
    }));

    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys.filter(key => key.startsWith('edureach-shell-') && key !== CACHE_NAME)
          .map(key => caches.delete(key))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

function isFirebaseTraffic(url) {
  return /(^|\.)firestore\.googleapis\.com$|(^|\.)identitytoolkit\.googleapis\.com$|(^|\.)securetoken\.googleapis\.com$|(^|\.)firebaseinstallations\.googleapis\.com$/.test(url.hostname);
}

// Network first for pages (so deployments show up), but give up quickly on a
// bad connection and serve the cached copy.
async function handleNavigation(req, url) {
  const cache = await caches.open(CACHE_NAME);
  const pageUrl = new URL(url.pathname, BASE).href;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(req, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) cache.put(pageUrl, res.clone()).catch(() => {});
    return res;
  } catch (err) {
    const cached = (await cache.match(pageUrl)) || (await cache.match(req, { ignoreSearch: true }));
    if (cached) return cached;

    const fallback = await cache.match(new URL('index.html', BASE).href);
    return fallback || new Response(
      'This EduReach page has not been saved for offline use yet. Reconnect and open it once.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    );
  }
}

// Static assets: serve the cached copy immediately, refresh it in the background.
async function handleAsset(req) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req, { ignoreSearch: true });

  const refresh = fetch(req).then(res => {
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  });

  if (cached) {
    refresh.catch(() => {});
    return cached;
  }

  try {
    return await refresh;
  } catch (err) {
    return new Response('This EduReach resource has not been cached yet.', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
}

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (isFirebaseTraffic(url)) return;

  // Cross-origin: only the Firebase SDK scripts are cached.
  if (url.origin !== self.location.origin) {
    if (!SDK_URLS.includes(req.url)) return;

    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(req.url);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && (res.ok || res.type === 'opaque')) cache.put(req.url, res.clone()).catch(() => {});
        return res;
      } catch (err) {
        return new Response('Firebase library is not cached. Reconnect and open EduReach once.', { status: 503 });
      }
    })());
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(handleNavigation(req, url));
  } else {
    event.respondWith(handleAsset(req));
  }
});
