import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scenesOf, toAac, wordPoints, type KokoroScene, type KokoroWord } from './kokoro.ts'
import {
  VoiceError,
  alignmentOf,
  failureOf,
  isMissing,
  readCached,
  type Alignment,
  type CuePoint,
  type Narration,
  type SceneText,
  type Voice,
  type VoiceEntry,
  type VoiceProblem,
} from './narration.ts'

// Narration in the user's own voice (FLOW-497). Qwen3-TTS clones the voice in the recording
// WALKTHROUGH_CLONE_VOICE names, and clone-helper.py voices the scenes with it and times their
// words by transcribing them with Whisper. uv runs the helper in an environment it caches: MLX on
// Apple Silicon, PyTorch everywhere else. The models download from Hugging Face on first use;
// none ships with the plugin.

export type CloneRuntime = 'mlx' | 'torch'

export interface CloneOptions {
  clip: string
  model: string
  runtime: CloneRuntime
  cacheDir: string
}

interface CacheEntry {
  key: string
  text: string
  audioFile: string
  entryFile: string
  cached: Alignment | undefined
}

// What the scenes are voiced from, beyond their text.
interface CloneIdentity {
  clipHash: string
  refText: string | undefined
}

export const DEFAULT_MODELS: Record<CloneRuntime, string> = {
  mlx: 'mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16',
  torch: 'Qwen/Qwen3-TTS-12Hz-1.7B-Base',
}
export const MIN_CLIP_SECONDS = 10
export const MAX_CLIP_SECONDS = 40
const AUDIO_EXTENSION = '.m4a'
const MISSING_TOOL_EXIT = 2
// The helper's exit code when a model is neither cached nor downloadable.
const UNFETCHED_MODEL_EXIT = 4
// The helper's progress and warnings go to our stderr; its stdout carries only its reply.
const STDERR = 2
// The reply carries every word of every scene the helper voiced.
const HELPER_REPLY_LIMIT = 64 * 1024 * 1024
const HELPER = fileURLToPath(new URL('./clone-helper.py', import.meta.url))
const UV_RUN_ARGS: Record<CloneRuntime, string[]> = {
  mlx: [
    '--no-project',
    '--python',
    '3.12',
    '--with',
    'mlx-audio==0.6.4',
    '--with',
    'mlx-whisper==0.4.3',
    '--with',
    'soundfile',
  ],
  torch: ['--no-project', '--python', '3.12', '--with', 'qwen-tts==0.1.1', '--with', 'soundfile'],
}
// Only a Base model clones a voice; CustomVoice and VoiceDesign models speak preset or described
// voices.
const BASE_MODEL = /-Base(-|$)/

// The cloned voice, turned on by WALKTHROUGH_CLONE_VOICE, which names the recording to clone.
export const cloneVoiceEntry: VoiceEntry = {
  name: 'clone',
  label: 'a cloned voice',
  variable: 'WALKTHROUGH_CLONE_VOICE',
  tool: 'clone-voice',
  use: 'Your own voice, cloned locally from a recording, narrating walkthrough videos',
  onFailure:
    'STOP and tell the user a cloned voice is configured but the walkthrough narration cannot be voiced with it. Do NOT fall back.',
  fromEnv: ({ env }) => {
    const clip = env.WALKTHROUGH_CLONE_VOICE || undefined

    if (clip === undefined) {
      return undefined
    }

    const runtime = runtimeOf()

    return cloneVoice({
      clip,
      runtime,
      model: env.WALKTHROUGH_CLONE_MODEL || DEFAULT_MODELS[runtime],
    })
  },
}

// MLX runs only on Apple Silicon; PyTorch runs everywhere else.
export const runtimeOf = (
  platform: string = process.platform,
  arch: string = process.arch
): CloneRuntime => (platform === 'darwin' && arch === 'arm64' ? 'mlx' : 'torch')

// Why the recording or model cannot be used, or undefined when they can. Whether the model can be
// downloaded is only known once the helper loads it, which is the helper's exit 4.
export const cloneProblem = (clip: string, model: string): VoiceProblem | undefined => {
  const uv = spawnSync('uv', ['--version'], { stdio: 'ignore' })

  if (isMissing(uv)) {
    return {
      message:
        'walkthrough: WALKTHROUGH_CLONE_VOICE is set, but uv is not on PATH; install it ' +
        '(brew install uv, or https://docs.astral.sh/uv/).',
      exitCode: MISSING_TOOL_EXIT,
    }
  }

  const uvFailure = failureOf('uv --version', uv)

  if (uvFailure !== undefined) {
    return { message: `walkthrough: ${uvFailure}`, exitCode: MISSING_TOOL_EXIT }
  }

  if (!BASE_MODEL.test(model)) {
    return {
      message:
        `walkthrough: WALKTHROUGH_CLONE_MODEL names "${model}", which is not a Qwen3-TTS Base ` +
        'model; only a Base model clones a voice.',
      exitCode: 1,
    }
  }

  if (extname(clip).toLowerCase() !== '.wav') {
    return {
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE names "${clip}", which is not a WAV file.`,
      exitCode: 1,
    }
  }

  if (!existsSync(clip)) {
    return {
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE names "${clip}", which does not exist.`,
      exitCode: 1,
    }
  }

  return transcriptProblem(clip) ?? clipLengthProblem(clip)
}

// Voices each scene, or reuses the cached audio for the same recording, transcript, model, runtime
// and text. Every scene the cache misses goes to one helper run, since loading the model takes far
// longer than voicing a scene.
export const narrateWithClone = (scenes: SceneText[], options: CloneOptions): Narration[] => {
  const identity = identityOf(options.clip)
  const entries = scenes.map(({ narration }) => cacheEntryOf(narration, identity, options))
  const misses = uniqueByKey(entries.filter(({ cached }) => cached === undefined))
  const voiced = misses.length === 0 ? [] : voiceScenes(misses, identity, options)

  return entries.map((entry) =>
    entry.cached !== undefined
      ? { audioFile: entry.audioFile, alignment: entry.cached, cached: true }
      : {
          audioFile: entry.audioFile,
          alignment: voiced[misses.findIndex(({ key }) => key === entry.key)],
          cached: false,
        }
  )
}

// Whisper's words matched to the narration regardless of case. Each letter is case-folded only
// when its lower case is one code point, so the indexes stay in the narration's own coordinates.
export const clonePoints = (text: string, words: KokoroWord[]): CuePoint[] =>
  wordPoints(
    foldCase(text),
    words.map((word) => ({ ...word, text: foldCase(word.text) }))
  )

// The recording's transcript, from the .txt file beside it; undefined lets the helper transcribe it.
export const transcriptOf = (clip: string): string | undefined => {
  const file = transcriptFileOf(clip)

  return existsSync(file) ? readFileSync(file, 'utf-8').trim() : undefined
}

const transcriptFileOf = (clip: string): string =>
  join(dirname(clip), `${basename(clip, extname(clip))}.txt`)

const foldCase = (text: string): string =>
  Array.from(text, (char) => {
    const lower = char.toLowerCase()

    return Array.from(lower).length === 1 ? lower : char
  }).join('')

const uniqueByKey = (entries: CacheEntry[]): CacheEntry[] =>
  entries.filter((entry, i) => entries.findIndex(({ key }) => key === entry.key) === i)

const transcriptProblem = (clip: string): VoiceProblem | undefined => {
  try {
    transcriptOf(clip)

    return undefined
  } catch {
    return {
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE's transcript "${transcriptFileOf(clip)}" cannot be read.`,
      exitCode: 1,
    }
  }
}

const cloneVoice = (options: Omit<CloneOptions, 'cacheDir'>): Voice => ({
  name: 'clone',
  billsPerCharacter: false,
  audioExtension: AUDIO_EXTENSION,
  problem: () => cloneProblem(options.clip, options.model),
  isCached: ({ narration }, cacheDir) =>
    cacheEntryOf(narration, identityOf(options.clip), { ...options, cacheDir }).cached !==
    undefined,
  narrate: async (scenes, cacheDir) => narrateWithClone(scenes, { ...options, cacheDir }),
})

const clipLengthProblem = (clip: string): VoiceProblem | undefined => {
  const version = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' })

  if (isMissing(version)) {
    return {
      message: 'walkthrough: ffprobe cannot be run; it comes with ffmpeg (brew install ffmpeg).',
      exitCode: MISSING_TOOL_EXIT,
    }
  }

  const versionFailure = failureOf('ffprobe -version', version)

  if (versionFailure !== undefined) {
    return { message: `walkthrough: ${versionFailure}`, exitCode: MISSING_TOOL_EXIT }
  }

  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', clip],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  )

  const seconds =
    failureOf('ffprobe', probe) === undefined ? Number.parseFloat(probe.stdout.trim()) : Number.NaN

  if (!Number.isFinite(seconds)) {
    return {
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE names "${clip}", which ffprobe cannot read as audio.`,
      exitCode: 1,
    }
  }

  if (seconds < MIN_CLIP_SECONDS || seconds > MAX_CLIP_SECONDS) {
    return {
      message:
        `walkthrough: WALKTHROUGH_CLONE_VOICE names a ${seconds.toFixed(1)} s recording; use one ` +
        `of ${MIN_CLIP_SECONDS} to ${MAX_CLIP_SECONDS} s, ideally 15 to 30 s of clear speech.`,
      exitCode: 1,
    }
  }

  return undefined
}

const identityOf = (clip: string): CloneIdentity => ({
  clipHash: createHash('sha256').update(readFileSync(clip)).digest('hex'),
  refText: transcriptOf(clip),
})

const cacheEntryOf = (text: string, identity: CloneIdentity, options: CloneOptions): CacheEntry => {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        'clone',
        identity.clipHash,
        identity.refText ?? null,
        options.model,
        options.runtime,
        text,
      ])
    )
    .digest('hex')
  const audioFile = join(options.cacheDir, `${key}${AUDIO_EXTENSION}`)
  const entryFile = join(options.cacheDir, `${key}.json`)

  return { key, text, audioFile, entryFile, cached: readCached(entryFile, audioFile) }
}

// Voices the scenes in one helper run, converts each to AAC and caches it with its alignment.
const voiceScenes = (
  misses: CacheEntry[],
  identity: CloneIdentity,
  options: CloneOptions
): Alignment[] => {
  const workDir = mkdtempSync(join(tmpdir(), 'clone-voice-'))

  try {
    const wavs = misses.map((_, i) => join(workDir, `scene-${i}.wav`))
    const replies = runHelper(
      {
        runtime: options.runtime,
        model: options.model,
        refAudio: options.clip,
        refText: identity.refText ?? null,
        scenes: misses.map(({ text }, i) => ({ text, wav: wavs[i] })),
      },
      misses.length
    )
    mkdirSync(options.cacheDir, { recursive: true })

    return misses.map(({ key, text, audioFile, entryFile }, i) => {
      const { duration, words } = replies[i]
      toAac(wavs[i], audioFile, 'the cloned voice')
      const alignment = alignmentOf(text, clonePoints(text, words), duration)
      writeFileSync(entryFile, JSON.stringify({ audioFile: `${key}${AUDIO_EXTENSION}`, alignment }))

      return alignment
    })
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

// Runs uv with --offline once it has cached the helper's environment, which is every run after the
// first.
const runHelper = (
  request: {
    runtime: CloneRuntime
    model: string
    refAudio: string
    refText: string | null
    scenes: { text: string; wav: string }[]
  },
  count: number
): KokoroScene[] => {
  const uvArgs = UV_RUN_ARGS[request.runtime]
  const ready =
    spawnSync('uv', ['run', '--offline', ...uvArgs, 'python', '-I', '-c', ''], {
      stdio: 'ignore',
    }).status === 0

  if (!ready) {
    console.error(
      'walkthrough: the cloned voice is not set up yet, so this first run downloads Qwen3-TTS, ' +
        'Whisper and their Python packages, several GB; later runs reuse them.'
    )
  }

  const result = spawnSync(
    'uv',
    ['run', ...(ready ? ['--offline'] : []), ...uvArgs, 'python', '-I', HELPER],
    {
      input: JSON.stringify(request),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', STDERR],
      maxBuffer: HELPER_REPLY_LIMIT,
    }
  )

  if (result.error !== undefined) {
    throw new VoiceError(`uv could not run the cloned-voice helper: ${result.error.message}`)
  }

  if (result.status === UNFETCHED_MODEL_EXIT) {
    throw new VoiceError(
      `the cloned voice could not download its models (${request.model} and Whisper); ` +
        'the first run needs the network, and the model must exist on Hugging Face'
    )
  }

  if (result.signal !== null) {
    throw new VoiceError(`the cloned-voice helper was killed by ${result.signal}`)
  }

  if (result.status !== 0) {
    throw new VoiceError(`the cloned-voice helper exited with status ${result.status}`)
  }

  const scenes = scenesOf(result.stdout)

  if (scenes === undefined || scenes.length !== count) {
    throw new VoiceError(
      'the cloned-voice helper did not reply with a duration and word timings for every scene'
    )
  }

  return scenes
}
