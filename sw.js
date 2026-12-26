// Bump CACHE_NAME whenever any cached file changes — the fetch handler
// below serves from the cache first, so this is what makes users pick up
// the new files.
const CACHE_NAME = 'casiacemc-app-v1.3.4';

const FILES_TO_CACHE = [
  './',
  './index.html',
  './manifest.json',
  './main.css',
  './main.js',
  './storage.js',
  './assets/icons/media/play.svg',
  './assets/icons/media/pause.svg',
  './assets/icons/files/file-changed.svg',
  './assets/icons/files/saved-file.svg',
  './assets/icons/files/saved-folder.svg',
  './assets/icons/common/export-package.svg',
  './assets/icons/common/home.svg',
  './assets/icons/common/pencil.svg',
  './assets/icons/common/rotate-ccw.svg',
  './assets/icons/common/save.svg',
  './assets/icons/common/settings.svg',
  './assets/icons/common/trash.svg',
  './assets/icons/files/copy-files.svg',
  './assets/icons/files/copy-folders.svg',
  './assets/icons/files/create-file.svg',
  './assets/icons/files/create-folder.svg',
  './assets/icons/files/upload-file.svg',
  './assets/icons/files/upload-folder.svg',
  './assets/icons/common/files.svg',
  './assets/icons/common/options.svg',
  './assets/icons/editor/bug.svg',
  './assets/icons/editor/comment.svg',
  './assets/icons/editor/copy.svg',
  './assets/icons/editor/cut.svg',
  './assets/icons/editor/delete.svg',
  './assets/icons/editor/diagnose.svg',
  './assets/icons/editor/dup-line.svg',
  './assets/icons/editor/find.svg',
  './assets/icons/editor/format.svg',
  './assets/icons/editor/paste.svg',
  './assets/icons/editor/redo.svg',
  './assets/icons/editor/select-all.svg',
  './assets/icons/editor/select-brackets.svg',
  './assets/icons/editor/undo.svg',
  './error-console.js',
  './assets/editor-overlays.js',
  './assets/files-panel.js',
  './assets/settings-panel.js',
  './assets/keyboard-toolbar.js',
  './assets/touch-input.js',
  './assets/world-archiver/world-Archiver.js',
  './assets/world-archiver/world-Archiver-worker.js',
  './assets/language-helpers/jsCode-Helper.js',
  './assets/language-helpers/jsonCode-Helper.js',
  './assets/language-helpers/txt-Helper.js',
  './assets/world-archiver/test_world/level.dat',
  './assets/world-archiver/test_world/world_behavior_packs.json',
  './assets/world-archiver/test_world/world_resource_packs.json',
  './assets/world-archiver/test_world/db/000003.log',
  './assets/world-archiver/test_world/db/CURRENT',
  './assets/world-archiver/test_world/db/MANIFEST-000002'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(FILES_TO_CACHE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (!url.protocol.startsWith('http')) return;
  if (url.origin !== self.location.origin) return;

  // ignoreSearch: index.html requests files like "main.css?v=..." but the
  // precache above stores them without the query string, so without this
  // the versioned requests never matched the precache.
  event.respondWith(
    caches.match(event.request, { ignoreSearch: true }).then((cachedResponse) => {
      if (cachedResponse) {
        return cachedResponse;
      }

      return fetch(event.request).then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return networkResponse;
      });
    })
  );
});
