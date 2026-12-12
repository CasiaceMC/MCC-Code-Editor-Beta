const CACHE_NAME = 'casiacemc-app-v3';

const FILES_TO_CACHE = [
  './',
  './index.html',
  './main.css',
  './main.js',
  './editor-overlays.js',
  './files-panel.js',
  './keyboard-toolbar.js',
  './storage.js',
  './touch-input.js',
  './archiver/world-Archiver.js',
  './archiver/world-Archiver-worker.js',
  './assets/languages/javascript/jsCode-Helper.js',
  './assets/languages/javascript/server.d.ts',
  './assets/languages/javascript/server-ui.d.ts',
  './assets/languages/json/jsonCode-Helper.js',
  './assets/languages/json/schema/languages.json',
  './assets/languages/json/schema/manifest.json',
  './assets/languages/json/schema/world_x_packs.json',
  './assets/languages/json/schema/behavior/animation_controller.json',
  './assets/languages/json/schema/behavior/animations.json',
  './assets/languages/json/schema/behavior/blocks.json',
  './assets/languages/json/schema/behavior/crafting_item_catalog.json',
  './assets/languages/json/schema/behavior/entities.json',
  './assets/languages/json/schema/behavior/items.json',
  './assets/languages/json/schema/behavior/loot_tables.json',
  './assets/languages/json/schema/behavior/recipes.json',
  './assets/languages/json/schema/behavior/spawn_rules.json',
  './assets/languages/json/schema/behavior/trading.json',
  './assets/languages/json/schema/resources/actor_animation.json',
  './assets/languages/json/schema/resources/animation_controller.json',
  './assets/languages/json/schema/resources/attachables.json',
  './assets/languages/json/schema/resources/biomes.json',
  './assets/languages/json/schema/resources/biomes_client.json',
  './assets/languages/json/schema/resources/blocks.json',
  './assets/languages/json/schema/resources/entity.json',
  './assets/languages/json/schema/resources/flipbook_textures.json',
  './assets/languages/json/schema/resources/fog.json',
  './assets/languages/json/schema/resources/item_texture.json',
  './assets/languages/json/schema/resources/items.json',
  './assets/languages/json/schema/resources/materials.json',
  './assets/languages/json/schema/resources/model_entity.json',
  './assets/languages/json/schema/resources/music_definitions.json',
  './assets/languages/json/schema/resources/particles.json',
  './assets/languages/json/schema/resources/render_controllers.json',
  './assets/languages/json/schema/resources/sound_definitions.json',
  './assets/languages/json/schema/resources/terrain_texture.json',
  './assets/languages/json/schema/resources/texture_set.json',
  './assets/languages/json/schema/resources/textures_list.json',
  './assets/languages/text/txt-Helper.js',
  './test_world/level.dat',
  './test_world/world_behavior_packs.json',
  './test_world/world_resource_packs.json',
  './test_world/db/000003.log',
  './test_world/db/CURRENT',
  './test_world/db/MANIFEST-000002'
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

  event.respondWith(
    caches.match(event.request).then((cachedResponse) => {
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
