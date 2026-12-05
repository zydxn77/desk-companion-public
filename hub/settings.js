// 中枢的运行开关（不是配置，是能在菜单里拨的状态）——落 data/settings.json
//
// 为什么单开一份而不用 config/hub.json：config 是「装的时候定的」，settings 是
// 「用的时候拨的」；改 config 要重启，改 settings 立刻生效、也不会被配置模板覆盖。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { settingsDefaults } from './feature-manifest.js';

// 2026-11-24：默认值从 featureManifest 派生 —— 开关的「默认该是什么」只在清单里写一份。
// 注释留档：qqGroupChat 2026-11-13 起默认关（群里回错代价比私聊大）；
// brainPreset 空串 = 用配置 activePreset；qqRoute 空串 = 以 NapCat 配置为准。
const DEFAULTS = settingsDefaults();

export class Settings {
  #file;
  #data;

  constructor(file, data) {
    this.#file = file;
    this.#data = { ...DEFAULTS, ...(data ?? {}) };
  }

  get(key) { return this.#data[key]; }
  all() { return { ...this.#data }; }

  async set(key, value) {
    if (!(key in DEFAULTS)) throw new Error(`没有这个开关：${key}`);
    this.#data[key] = value;
    await this.save();
    return value;
  }

  async toggle(key) {
    if (!(key in DEFAULTS)) throw new Error(`没有这个开关：${key}`);
    return await this.set(key, !this.#data[key]);
  }

  async save() {
    try {
      await mkdir(path.dirname(this.#file), { recursive: true });
      await writeFile(this.#file, JSON.stringify(this.all(), null, 2), 'utf8');
    } catch { /* 存不下也不影响本次运行 */ }
  }
}

export async function loadSettings(file) {
  let raw = null;
  try { raw = JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, '')); } catch { /* 没存过 */ }
  return new Settings(file, raw);
}

export { DEFAULTS as SETTINGS_DEFAULTS };
