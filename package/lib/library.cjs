"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const builtin = { id: "sprout", name: "Moss", revision: "builtin" };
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
function openLibrary(root) {
  const dir = path.join(root, "library-v1");
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, "pets.json");
  let data = { active: builtin.id, bubbles: true, pets: [] };
  if (fs.existsSync(index)) {
    const loaded = JSON.parse(fs.readFileSync(index, "utf8"));
    if (!Array.isArray(loaded.pets)) throw Error("Invalid pet library");
    const pets = loaded.pets.filter(
      (p) =>
        p &&
        hex.test(p.id) &&
        hex.test(p.revision) &&
        mimeTypes.has(p.mime) &&
        typeof p.name === "string" &&
        fs.existsSync(path.join(dir, p.revision)),
    );
    data = {
      pets,
      active: pets.some((p) => p.id === loaded.active)
        ? loaded.active
        : builtin.id,
      bubbles: loaded.bubbles !== false,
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
        pets: [builtin, ...data.pets].map(({ id, name, revision }) => ({
          id,
          name,
          revision,
        })),
      };
    },
    choose(id) {
      if (id !== builtin.id && !data.pets.some((p) => p.id === id))
        throw Error("Unknown pet");
      save({ ...data, active: id });
    },
    bubbles(value) {
      if (typeof value !== "boolean") throw Error("Expected boolean");
      save({ ...data, bubbles: value });
    },
    put(pack) {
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
      const id = digest(pack.id),
        revision = digest(pack.bytes);
      if (!data.pets.some((p) => p.id === id) && data.pets.length >= 128)
        throw Error("Library limit: 128 pets");
      const pet = {
        id,
        name: pack.name.slice(0, 96),
        mime: pack.mime,
        revision,
      };
      const previous = data.pets.find((p) => p.id === id);
      const file = path.join(dir, revision);
      if (!fs.existsSync(file)) atomic(file, pack.bytes);
      save({
        ...data,
        active: id,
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
    image(id) {
      const p = data.pets.find((p) => p.id === id);
      if (!p) throw Error("Unknown pet");
      return `data:${p.mime};base64,${fs.readFileSync(path.join(dir, p.revision)).toString("base64")}`;
    },
  };
}
module.exports = { openLibrary };
