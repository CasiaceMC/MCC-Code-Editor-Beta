/*world-Archiver-worker.js*/
/*
 * Runs off the main thread so building a .mcworld (or a plain .zip
 * download) never freezes the page. Self-contained: a Worker can't reach
 * into main.js's closures, so the zip writer and the minimal Bedrock NBT
 * writer are duplicated here rather than shared. No CDN — offline-first —
 * so both are hand-rolled instead of pulling in a library. Zip entries use
 * "store" (no compression), which is valid per the zip spec and lets this
 * skip implementing deflate.
 */

(function () {
  "use strict";

  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }

  function utf8Bytes(str) { return new TextEncoder().encode(str); }
  function u16(n) { return new Uint8Array([n & 0xFF, (n >>> 8) & 0xFF]); }
  function u32(n) { return new Uint8Array([n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF]); }

  function concatBytes(arrays) {
    let total = 0;
    arrays.forEach((a) => { total += a.length; });
    const out = new Uint8Array(total);
    let offset = 0;
    arrays.forEach((a) => { out.set(a, offset); offset += a.length; });
    return out;
  }

  function buildZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    const dosTime = 0;
    const dosDate = 0x21; // arbitrary fixed date — irrelevant to Minecraft loading the world

    entries.forEach((entry) => {
      const nameBytes = utf8Bytes(entry.name);
      const data = entry.data;
      const crc = crc32(data);
      const size = data.length;
      const externalAttrs = entry.isDir ? 0x10 : 0; // DOS "directory" attribute bit

      const localHeader = concatBytes([
        u32(0x04034b50), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
        u32(crc), u32(size), u32(size), u16(nameBytes.length), u16(0)
      ]);
      localParts.push(localHeader, nameBytes, data);

      const centralHeader = concatBytes([
        u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(dosTime), u16(dosDate),
        u32(crc), u32(size), u32(size), u16(nameBytes.length), u16(0), u16(0), u16(0), u16(0), u32(externalAttrs), u32(offset)
      ]);
      centralParts.push(centralHeader, nameBytes);

      offset += localHeader.length + nameBytes.length + data.length;
    });

    const centralDirStart = offset;
    const centralDirBytes = concatBytes(centralParts);
    const endRecord = concatBytes([
      u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
      u32(centralDirBytes.length), u32(centralDirStart), u16(0)
    ]);

    return concatBytes([...localParts, centralDirBytes, endRecord]);
  }

  // ── Minimal little-endian (Bedrock) NBT writer ───────────────────────────
  function createNbtWriter() {
    const chunks = [];
    return {
      pushU8(n) { chunks.push(new Uint8Array([n & 0xFF])); },
      pushU16(n) { chunks.push(u16(n)); },
      pushI32(n) { chunks.push(u32(n >>> 0)); },
      pushI64(big) {
        const buf = new ArrayBuffer(8);
        new DataView(buf).setBigInt64(0, big, true);
        chunks.push(new Uint8Array(buf));
      },
      pushString(str) {
        const bytes = utf8Bytes(str);
        chunks.push(u16(bytes.length));
        chunks.push(bytes);
      },
      toBytes() { return concatBytes(chunks); }
    };
  }

  function nbtTagHeader(w, type, name) { w.pushU8(type); w.pushString(name); }
  function nbtByte(w, name, value) { nbtTagHeader(w, 1, name); w.pushU8(value & 0xFF); }
  function nbtInt(w, name, value) { nbtTagHeader(w, 3, name); w.pushI32(value); }
  function nbtLong(w, name, big) { nbtTagHeader(w, 4, name); w.pushI64(big); }
  function nbtString(w, name, value) { nbtTagHeader(w, 8, name); w.pushString(value); }
  function nbtCompoundStart(w, name) { nbtTagHeader(w, 10, name); }
  function nbtCompoundEnd(w) { w.pushU8(0); }

  function buildLevelDatBytes(levelName) {
    const w = createNbtWriter();
    w.pushU8(10); w.pushString(""); // root compound, unnamed

    nbtInt(w, "StorageVersion", 9);
    nbtString(w, "LevelName", levelName);
    nbtInt(w, "GameType", 1);
    nbtInt(w, "Generator", 1);
    nbtInt(w, "SpawnX", 0);
    nbtInt(w, "SpawnY", 100);
    nbtInt(w, "SpawnZ", 0);
    nbtLong(w, "RandomSeed", 0n);
    nbtInt(w, "Difficulty", 1);
    nbtLong(w, "Time", 0n);
    nbtLong(w, "LastPlayed", BigInt(Math.floor(Date.now() / 1000)));
    nbtLong(w, "currentTick", 0n);
    nbtByte(w, "commandsEnabled", 1);
    nbtByte(w, "MultiplayerGame", 1);
    nbtByte(w, "spawnMobs", 1);
    nbtByte(w, "texturePacksRequired", 0);
    nbtCompoundStart(w, "experiments");
    nbtByte(w, "experiments_ever_used", 1);
    nbtByte(w, "saved_with_toggled_experiments", 1);
    nbtCompoundEnd(w);

    nbtCompoundEnd(w); // close root

    const nbtBytes = w.toBytes();
    const header = concatBytes([u32(9), u32(nbtBytes.length)]);
    return concatBytes([header, nbtBytes]);
  }

  function collectDirPaths(filePath, dirSet) {
    const parts = filePath.split("/");
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? cur + "/" + parts[i] : parts[i];
      dirSet.add(cur);
    }
  }

  // packs: [{ packType, folderName, uuid, version, files: [{relPath, content}] }]
  // dbFiles: [{relPath, content}] or [{relPath, bytes}] — gathered by
  //   files-panel.js from the fixed "test_world/db" path, written here as
  //   real db/ entries instead of the old bare placeholder-only directory.
  //   Real LevelDB files (000003.log, CURRENT, MANIFEST-000002) are
  //   binary, not text — `bytes` (a Uint8Array, e.g. from
  //   fetch().arrayBuffer()) is used as-is when present so that binary
  //   content is never routed through utf8Bytes() and corrupted; `content`
  //   (a string) is still supported and gets text-encoded as before, for
  //   any caller that only has text. This does not attempt to generate
  //   real LevelDB/chunk data on its own, it only carries over whatever
  //   already exists under that fixed path.
  // world_behavior_packs.json / world_resource_packs.json are only
  // written when there's at least one pack of that type — an export with
  // only a resource pack should not produce an empty behavior-packs
  // manifest file (and vice versa).
  function buildWorldArchive(packs, levelName, dbFiles) {
    const fileEntries = [];
    const dirPaths = new Set();
    const behaviorEntries = [];
    const resourceEntries = [];

    (packs || []).forEach((pack) => {
      const containerDir = pack.packType === "behavior" ? "behavior_packs" : "resource_packs";
      dirPaths.add(containerDir);
      dirPaths.add(containerDir + "/" + pack.folderName);
      (pack.files || []).forEach((f) => {
        const zipPath = containerDir + "/" + pack.folderName + "/" + f.relPath;
        collectDirPaths(zipPath, dirPaths);
        fileEntries.push({ name: zipPath, data: utf8Bytes(f.content) });
      });
      const record = { pack_id: pack.uuid, version: pack.version };
      if (pack.packType === "behavior") behaviorEntries.push(record);
      else resourceEntries.push(record);
    });

    dirPaths.add("db");
    (dbFiles || []).forEach((f) => {
      const zipPath = "db/" + f.relPath;
      collectDirPaths(zipPath, dirPaths);
      const data = f.bytes instanceof Uint8Array ? f.bytes : utf8Bytes(f.content || "");
      fileEntries.push({ name: zipPath, data });
    });

    const dirEntries = Array.from(dirPaths)
      .sort((a, b) => a.split("/").length - b.split("/").length) // parents before children
      .map((p) => ({ name: p + "/", data: new Uint8Array(0), isDir: true }));

    const zipEntries = dirEntries.concat(fileEntries);
    if (behaviorEntries.length) {
      zipEntries.push({ name: "world_behavior_packs.json", data: utf8Bytes(JSON.stringify(behaviorEntries, null, 2)) });
    }
    if (resourceEntries.length) {
      zipEntries.push({ name: "world_resource_packs.json", data: utf8Bytes(JSON.stringify(resourceEntries, null, 2)) });
    }
    zipEntries.push({ name: "level.dat", data: buildLevelDatBytes(levelName || "test_world") });

    return buildZip(zipEntries);
  }

  // ── Generic .zip build (used for per-file/folder and multi-select
  //    downloads from the Files panel — no NBT/level.dat wrapping, just a
  //    plain zip of whatever entries the main thread hands over). Files
  //    arrive as { name, content (string), isDir } — content is converted
  //    to bytes here so the main thread never has to touch TextEncoder
  //    itself for this path.
  function buildGenericArchive(entries) {
    const zipEntries = (entries || []).map((en) => (
      en.isDir
        ? { name: en.name, data: new Uint8Array(0), isDir: true }
        : { name: en.name, data: utf8Bytes(en.content || "") }
    ));
    return buildZip(zipEntries);
  }

  self.addEventListener("message", (e) => {
    const msg = e.data || {};

    if (msg.type === "export") {
      try {
        const bytes = buildWorldArchive(msg.packs, msg.levelName, msg.dbFiles);
        // Transfer the underlying buffer back instead of structured-cloning
        // (copying) it — free for large archives.
        self.postMessage({ type: "done", bytes: bytes }, [bytes.buffer]);
      } catch (err) {
        self.postMessage({ type: "error", message: (err && err.message) || String(err) });
      }
      return;
    }

    if (msg.type === "zip") {
      try {
        const bytes = buildGenericArchive(msg.entries);
        self.postMessage({ type: "zip-done", bytes: bytes }, [bytes.buffer]);
      } catch (err) {
        self.postMessage({ type: "zip-error", message: (err && err.message) || String(err) });
      }
      return;
    }
  });
})();
