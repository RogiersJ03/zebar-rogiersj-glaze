// Builds the helper for this system and puts it in `bin`. The bar opens without it, but
// can do much less, so a missing Rust doesn't fail the build.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const helper = import.meta.dirname;
const bin = join(helper, '..', 'bin');
const name = process.platform === 'win32' ? 'bar-helper.exe' : 'bar-helper';

// Rust puts the paths of source files in the program, and those can have the name of the
// user in them. If more than one folder matches, Rust uses the last one.
function getRustFlags() {
  const { CARGO_ENCODED_RUSTFLAGS, CARGO_HOME, RUSTFLAGS } = process.env;
  const flags = CARGO_ENCODED_RUSTFLAGS?.split('\x1f') ?? RUSTFLAGS?.split(/\s+/) ?? [];
  const folders = [
    [homedir(), '~'],
    [CARGO_HOME || join(homedir(), '.cargo'), 'cargo'],
    [helper, 'helper'],
  ];
  return [
    ...flags.filter(Boolean),
    ...folders.map(([folder, replacement]) => `--remap-path-prefix=${folder}=${replacement}`),
  ].join('\x1f');
}

function build() {
  if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
    console.warn('\nSkipped the helper: it does not support this system.');
    return;
  }

  const target = join(helper, 'target');
  const { error, status } = spawnSync(
    'cargo',
    ['build', '--release', '--locked', '--manifest-path', join(helper, 'Cargo.toml'), '--target-dir', target],
    { stdio: 'inherit', env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: getRustFlags() } },
  );
  if (error?.code === 'ENOENT') {
    console.warn('\nSkipped the helper: install Rust from https://rustup.rs to build it.');
    return;
  }
  if (error) throw error;
  if (status !== 0) {
    process.exitCode = status ?? 1;
    return;
  }

  mkdirSync(bin, { recursive: true });
  for (const file of readdirSync(bin)) {
    if (!file.endsWith('.old')) continue;
    try {
      rmSync(join(bin, file));
    } catch {
      // It is still running.
    }
  }
  // Windows can't replace a program that is running, but it can rename it.
  try {
    renameSync(join(bin, name), join(bin, `${name}.${Date.now()}.old`));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  copyFileSync(join(target, 'release', name), join(bin, name));
  console.log(`\nBuilt bin/${name}. Reopen the bar in Zebar to use it.`);
}

build();
