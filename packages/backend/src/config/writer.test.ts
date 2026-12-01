import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ConfigNotFoundError, createConfigBlockWriter } from './writer.js';

const YAML = `# SkyGlass config
airport: KSNA # home field

# Spotify speaker
spotify:
  enabled: false # off for now
  device_name: Hangar
`;

describe('createConfigBlockWriter', () => {
  const dirs: string[] = [];
  const tmpFile = (text: string | null) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skyglass-writer-'));
    dirs.push(dir);
    const file = path.join(dir, 'config.yaml');
    if (text !== null) fs.writeFileSync(file, text);
    return file;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('changes only the given keys and keeps every comment', () => {
    const file = tmpFile(YAML);
    const notify = vi.fn();
    const w = createConfigBlockWriter(file, notify);
    w.update('spotify', { enabled: true, initial_volume: 40 });
    const out = fs.readFileSync(file, 'utf8');
    expect(out).toContain('# SkyGlass config');
    expect(out).toContain('airport: KSNA # home field');
    expect(out).toContain('# Spotify speaker');
    expect(out).toContain('enabled: true # off for now');
    expect(out).toContain('device_name: Hangar');
    expect(out).toContain('initial_volume: 40');
    expect(notify).toHaveBeenCalledTimes(1);
    expect(w.read('spotify')).toEqual({ enabled: true, device_name: 'Hangar', initial_volume: 40 });
  });

  it('creates a missing block', () => {
    const file = tmpFile(YAML);
    const w = createConfigBlockWriter(file, () => undefined);
    expect(w.read('voice')).toEqual({});
    w.update('voice', { enabled: true, wake_word: 'ok glass' });
    expect(w.read('voice')).toEqual({ enabled: true, wake_word: 'ok glass' });
    expect(fs.readFileSync(file, 'utf8')).toContain('airport: KSNA # home field');
  });

  it('refuses when config.yaml does not exist, and writes nothing', () => {
    const file = tmpFile(null);
    const notify = vi.fn();
    const w = createConfigBlockWriter(file, notify);
    expect(() => w.read('voice')).toThrow(ConfigNotFoundError);
    expect(() => w.update('voice', { enabled: true })).toThrow(ConfigNotFoundError);
    expect(fs.existsSync(file)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });
});
