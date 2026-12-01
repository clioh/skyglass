/**
 * Comment-preserving edits of config/config.yaml for the phone app's
 * settings screens (voice:, spotify:). Only the given keys change; every
 * other key, comment and blank line stays as it was. The file is replaced
 * atomically, then configEvents 'changed' fires so long-lived services
 * (voice listener, Spotify) react without a restart.
 *
 * config.yaml is written by the setup flow; before it exists the mirror is
 * not set up and these edits are refused (ConfigNotFoundError).
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import yaml from 'yaml';
import { notifyConfigChanged } from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const USER_CONFIG_FILE = path.resolve(__dirname, '../../../../config/config.yaml');

export class ConfigNotFoundError extends Error {
  constructor() {
    super('config.yaml does not exist yet');
    this.name = 'ConfigNotFoundError';
  }
}

export interface ConfigBlockWriter {
  /** The block as config.yaml has it now ({} when absent). Throws ConfigNotFoundError. */
  read(block: string): Record<string, unknown>;
  /** Set `values` (YAML keys) under `block`, creating it if missing. Throws ConfigNotFoundError. */
  update(block: string, values: Record<string, unknown>): void;
}

export function createConfigBlockWriter(
  file: string = USER_CONFIG_FILE,
  notify: () => void = notifyConfigChanged
): ConfigBlockWriter {
  const load = (): yaml.Document => {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ConfigNotFoundError();
      throw error;
    }
    const doc = yaml.parseDocument(text);
    if (doc.errors.length > 0)
      throw new Error(`config.yaml does not parse: ${doc.errors[0].message}`);
    return doc;
  };
  return {
    read(block) {
      const value = load().toJS()?.[block];
      return value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : {};
    },
    update(block, values) {
      const doc = load();
      if (doc.contents === null || !yaml.isMap(doc.contents)) {
        doc.contents = doc.createNode({}) as typeof doc.contents;
      }
      if (!yaml.isMap(doc.get(block))) doc.set(block, doc.createNode({}));
      for (const [key, value] of Object.entries(values)) doc.setIn([block, key], value);
      const tmp = `${file}.${process.pid}.tmp`;
      let mode = 0o644;
      try {
        mode = fs.statSync(file).mode & 0o777;
      } catch {
        // keep the default
      }
      fs.writeFileSync(tmp, doc.toString(), { encoding: 'utf-8', mode });
      fs.renameSync(tmp, file);
      notify();
    },
  };
}
