import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createZstdDecompress } from 'node:zlib'

// Pin both official asset digests together with the protocol we tested.
const release = {
  version: '0.179.0',
  archive: '6a8fa15040cb4c8c1b407fcd8661608f59e89f43254057dfe38579155b476958',
  executable: '99dda69333934211bbe36af14bd281dfd9627f82926bb383dd48d40758217cfa',
}

async function verified(path, expected) {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex') === expected
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

export function codeModeCache(root, pin = release, download = fetch) {
  const dir = join(root, 'dsh-codex-subscription', 'code-mode', pin.version)
  const binary = join(dir, 'codex-code-mode-host.exe')
  const url = `https://github.com/openai/codex/releases/download/rust-v${pin.version}/codex-code-mode-host-x86_64-pc-windows-msvc.exe.zst`
  let pending

  async function resolve() {
    if (await verified(binary, pin.executable)) return binary
    await mkdir(dir, { recursive: true })
    const temporary = binary + '.' + randomUUID() + '.tmp'
    try {
      const response = await download(url, { signal: AbortSignal.timeout(75000), credentials: 'omit' })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw Error('GitHub HTTP ' + response.status)
      }
      // Authenticate the compressed bytes before passing them to the native decoder.
      const hash = createHash('sha256')
      const chunks = []
      let bytes = 0
      for await (const chunk of response.body) {
        bytes += chunk.byteLength
        if (bytes > 32 * 1024 * 1024) throw Error('Code Mode archive exceeds 32 MiB')
        hash.update(chunk)
        chunks.push(chunk)
      }
      if (hash.digest('hex') !== pin.archive) throw Error('Code Mode archive SHA-256 mismatch')
      await pipeline(chunks, createZstdDecompress(), createWriteStream(temporary, { flags: 'wx', mode: 0o700 }))
      if (!await verified(temporary, pin.executable)) throw Error('Code Mode host SHA-256 mismatch')
      // A different DSH process may already be running the same verified binary.
      try { await rename(temporary, binary) }
      catch (error) { if (!await verified(binary, pin.executable)) throw error }
      return binary
    } catch (error) {
      throw Error(`Cannot install Code Mode v${pin.version}: ${error.message}. Retry or place the official executable at ${binary}`, { cause: error })
    } finally {
      await rm(temporary, { force: true })
    }
  }

  return {
    binary,
    // Share concurrent installs only. Recheck the on-disk hash on later launches.
    ensure: () => pending ??= resolve().finally(() => { pending = undefined }),
  }
}

export const codeModeHost = codeModeCache(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
