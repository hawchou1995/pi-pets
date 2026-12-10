"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { MAX_DESCRIPTION, cleanDescription } = require("./atlas.cjs");
const builtin = { id: "sprout", name: "Moss", revision: "builtin", description: null, source: "builtin" };
const SOURCES = new Set(["builtin", "petdex", "codex", "zip", "unknown"]);
const SIZE_MIN = 60;
const SIZE_MAX = 150;
const DEFAULT_SIZE = 100;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const hex = /^[a-f0-9]{64}$/;
const mimeTypes = new Set(["image/png", "image/webp"]);
function atomic(dest, bytes) {
  const tmp = `${dest}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { flag: "wx" });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function petSource(value, fallback = "unknown") {
  return SOURCES.has(value) ? value : fallback;
}
function petSize(value) {
  return Number.isInteger(value) && value >= SIZE_MIN && value <= SIZE_MAX ? value : DEFAULT_SIZE;
}
function petDescription(value) {
  return cleanDescription(value, MAX_DESCRIPTION);
}
function openLibrary(root) {
  const dir = path.join(root, "library-v1");
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, "pets.json");
  let data = { active: builtin.id, bubbles: true, pets: [], size: DEFAULT_SIZE };
  if (fs.existsSync(index)) {
    const loaded = JSON.parse(fs.readFileSync(index, "utf8"));
    if (!Array.isArray(loaded.pets)) throw Error("Invalid pet library");
    const pets = loaded.pets
      .filter(
        (p) =>
          p &&
          hex.test(p.id) &&
          hex.test(p.revision) &&
          mimeTypes.has(p.mime) &&
          typeof p.name === "string" &&
          fs.existsSync(path.join(dir, p.revision)),
      )
      .map((p) => ({
        id: p.id,
        name: p.name,
        mime: p.mime,
        revision: p.revision,
        description: petDescription(p.description),
        source: petSource(p.source),
      }));
    data = {
      pets,
      active: pets.some((p) => p.id === loaded.active)
        ? loaded.active
        : builtin.id,
      bubbles: loaded.bubbles !== false,
      manualSelection: loaded.manualSelection === true,
      size: petSize(loaded.size),
    };
  }
  function save(next) {
    atomic(index, JSON.stringify(next));
    data = next;
  }
  return {
    snapshot() {
      return {
        active: data.active,
        bubbles: data.bubbles,
        size: data.size,
        pets: [builtin, ...data.pets].map(({ id, name, revision, description, source }) => ({
          id,
          name,
          revision,
          description,
          source,
        })),
      };
    },
    choose(id) {
      if (id !== builtin.id && !data.pets.some((p) => p.id === id))
        throw Error("Unknown pet");
      save({ ...data, active: id, manualSelection: true });
    },
    needsDefault() {
      return data.active === builtin.id && !data.manualSelection;
    },
    selectCachedDefault(pet) {
      if (!this.needsDefault()) return false;
      const id = digest(pet.id);
      if (!data.pets.some((p) => p.id === id)) return false;
      save({
        ...data,
        active: id,
        pets: data.pets.map((p) =>
          p.id === id
            ? {
                ...p,
                name: pet.name,
                source: pet.source === undefined ? p.source : petSource(pet.source, p.source),
                description: pet.description === undefined ? p.description : petDescription(pet.description),
              }
            : p,
        ),
      });
      return true;
    },
    identifyCachedDefault(pet) {
      const id = digest(pet.id);
      const cached = data.pets.find((p) => p.id === id);
      if (!cached) return false;
      const source = pet.source === undefined ? cached.source : petSource(pet.source, cached.source);
      const description = pet.description === undefined ? cached.description : petDescription(pet.description);
      if (cached.source === source && cached.description === description) return false;
      save({
        ...data,
        pets: data.pets.map((p) => (p.id === id ? { ...p, source, description } : p)),
      });
      return true;
    },
    bubbles(value) {
      if (typeof value !== "boolean") throw Error("Expected boolean");
      save({ ...data, bubbles: value });
    },
    size(percent) {
      if (!Number.isInteger(percent) || percent < SIZE_MIN || percent > SIZE_MAX)
        throw Error(`Size must be an integer between ${SIZE_MIN} and ${SIZE_MAX}`);
      save({ ...data, size: percent });
      return true;
    },
    put(pack, { activate = true } = {}) {
      if (
        !pack ||
        typeof pack.id !== "string" ||
        !pack.id ||
        typeof pack.name !== "string" ||
        !pack.name ||
        !mimeTypes.has(pack.mime) ||
        !Buffer.isBuffer(pack.bytes) ||
        !pack.bytes.length ||
        pack.bytes.length > 8 * 1024 * 1024
      )
        throw Error("Invalid pet pack");
      const source = pack.source === undefined ? "unknown" : petSource(pack.source, null);
      if (source === null) throw Error("Invalid pet source");
      if (pack.description !== undefined && pack.description !== null && typeof pack.description !== "string")
        throw Error("Invalid pet description");
      const description = petDescription(pack.description);
      const id = digest(pack.id),
        revision = digest(pack.bytes);
      if (!data.pets.some((p) => p.id === id) && data.pets.length >= 128)
        throw Error("Library limit: 128 pets");
      const pet = {
        id,
        name: pack.name.slice(0, 96),
        mime: pack.mime,
        revision,
        description,
        source,
      };
      const previous = data.pets.find((p) => p.id === id);
      const file = path.join(dir, revision);
      if (!fs.existsSync(file)) atomic(file, pack.bytes);
      save({
        ...data,
        ...(activate ? { active: id, manualSelection: true } : {}),
        pets: [...data.pets.filter((p) => p.id !== id), pet],
      });
      if (
        previous &&
        !data.pets.some((p) => p.revision === previous.revision)
      ) {
        try {
          fs.unlinkSync(path.join(dir, previous.revision));
        } catch {
          /* orphan does not affect reads */
        }
      }
      return id;
    },
    // Deleting the last pet that points at an image removes that file once, so an image another pet
    // still reads survives. Removing the active pet hands the desk back to Moss and marks the choice
    // as manual, so the default-pet seed can never silently download it again.
    remove(id) {
      if (id === builtin.id) throw Error("Built-in pet cannot be removed");
      const pet = data.pets.find((p) => p.id === id);
      if (!pet) throw Error("Unknown pet");
      const pets = data.pets.filter((p) => p.id !== id);
      const active = data.active === id ? builtin.id : data.active;
      save({
        ...data,
        pets,
        active,
        manualSelection: data.active === id ? true : data.manualSelection,
      });
      if (!pets.some((p) => p.revision === pet.revision)) {
        try {
          fs.unlinkSync(path.join(dir, pet.revision));
        } catch {
          /* orphan does not affect reads */
        }
      }
      return active;
    },
    image(id) {
      const p = data.pets.find((p) => p.id === id);
      if (!p) throw Error("Unknown pet");
      return `data:${p.mime};base64,${fs.readFileSync(path.join(dir, p.revision)).toString("base64")}`;
    },
  };
}
module.exports = { openLibrary, petLibraryId: digest };
