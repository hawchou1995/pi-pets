"use strict";
const { createHash } = require("node:crypto");
const { validateSprite } = require("./atlas.cjs");

const DEFAULT_PET = { id: "petdex:deepseek", name: "大肥鱼", mime: "image/webp", source: "petdex" };
const SPRITE = "https://assets.petdex.dev/pets/deepseek-c3fa684cfe03/sprite.webp";
const SHA256 = "e4f757ad42f1d1a6a7af44a9b7d2fe053aac960751e34db6efcecf88901340b2";

async function fetchDefaultPet(transport) {
  const bytes = await transport(SPRITE, 4 * 1024 * 1024);
  if (createHash("sha256").update(bytes).digest("hex") !== SHA256) {
    throw Error("The default Petdex artwork does not match the verified version");
  }
  validateSprite(bytes, "sprite.webp");
  return { ...DEFAULT_PET, bytes };
}

module.exports = { DEFAULT_PET, fetchDefaultPet };
