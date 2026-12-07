import fs from "node:fs/promises";
import path from "node:path";

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function createCheckpointStore(filePath, fingerprint) {
  if (!filePath) {
    const steps = new Map();
    return {
      get: key => steps.get(key),
      save: async (key, value) => { steps.set(key, value); }
    };
  }

  const absolutePath = path.resolve(filePath);
  const existing = await readJson(absolutePath);
  const state = existing?.version === 1 && existing?.fingerprint === fingerprint
    ? existing
    : { version: 1, fingerprint, updatedAt: Date.now(), steps: {} };
  let writeQueue = Promise.resolve();

  async function writeState() {
    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    const temporaryPath = `${absolutePath}.${process.pid}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(state));
    await fs.rename(temporaryPath, absolutePath);
  }

  return {
    get(key) {
      return state.steps[key];
    },
    async save(key, value) {
      state.steps[key] = value;
      state.updatedAt = Date.now();
      writeQueue = writeQueue.then(writeState);
      await writeQueue;
    }
  };
}
