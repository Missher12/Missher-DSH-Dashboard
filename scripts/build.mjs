import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'

await mkdir('lib', { recursive: true })
execFileSync('rustc', ['--edition=2024', '--crate-type=cdylib', '--target=wasm32-unknown-unknown',
  '-C', 'opt-level=3', '-C', 'lto=fat', '-C', 'panic=abort', '-C', 'strip=symbols',
  '-o', 'lib/session-usage.wasm', 'rust/session-usage.rs'], { stdio: 'inherit' })

await build({ entryPoints: ['src/index.ts'], outdir: 'lib', platform: 'node', format: 'esm', bundle: true, packages: 'external', target: 'es2022' })
await build({ entryPoints: ['src/client/index.tsx'], outfile: 'lib/client.js', platform: 'browser', format: 'cjs', bundle: true,
  external: ['react', 'react/*'], jsx: 'automatic', target: 'es2022', loader: { '.css': 'text' },
  banner: { js: 'window.__ModuleLoader__.load({id:"@missher/dsh-dashboard",factory:(require)=>{var module={exports:{}};var exports=module.exports;' },
  footer: { js: 'return module.exports;}});' } })
