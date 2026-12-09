import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeUvStubs } from '../testing/uv-stubs.ts'
import {
  DEFAULT_MODELS,
  clonePoints,
  cloneProblem,
  narrateWithClone,
  runtimeOf,
  transcriptOf,
} from './clone-voice.ts'
import { VoiceError, alignmentOf } from './narration.ts'

const MODEL = DEFAULT_MODELS.mlx
const FFMPEG_STUB = '#!/bin/sh\nfor last; do :; done\n: > "$last"\n'
// One second per byte of the file it is given.
const FFPROBE_STUB =
  '#!/bin/sh\n[ "$1" = -version ] && exit 0\nfor last; do :; done\n/usr/bin/wc -c < "$last" | /usr/bin/tr -d \' \'\n'

interface Fixture {
  dir: string
  bin: string
  cacheDir: string
  clipOf: (name: string, bytes: number) => string
  calls: () => unknown[]
}

const withFixture = <T>(run: (fixture: Fixture) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), 'clone-test-'))
  const savedPath = process.env.PATH
  const stderr = mock.method(console, 'error', () => undefined)
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeUvStubs(bin)
    writeFileSync(join(bin, 'ffmpeg'), FFMPEG_STUB)
    writeFileSync(join(bin, 'ffprobe'), FFPROBE_STUB)
    chmodSync(join(bin, 'ffmpeg'), 0o755)
    chmodSync(join(bin, 'ffprobe'), 0o755)
    process.env.PATH = `${bin}:${savedPath}`

    return run({
      dir,
      bin,
      cacheDir: join(dir, 'cache'),
      clipOf: (name, bytes) => {
        const clip = join(dir, name)
        writeFileSync(clip, 'x'.repeat(bytes))

        return clip
      },
      calls: () =>
        readFileSync(join(bin, 'uv-calls'), 'utf-8')
          .trim()
          .split('\n')
          .map((line): unknown => JSON.parse(line)),
    })
  } finally {
    stderr.mock.restore()
    process.env.PATH = savedPath
    rmSync(dir, { recursive: true, force: true })
  }
}

test('runtimeOf picks MLX only on Apple Silicon', () => {
  assert.equal(runtimeOf('darwin', 'arm64'), 'mlx')
  assert.equal(runtimeOf('darwin', 'x64'), 'torch')
  assert.equal(runtimeOf('linux', 'arm64'), 'torch')
  assert.equal(runtimeOf('win32', 'x64'), 'torch')
})

test('cloneProblem names what is missing or unusable', () => {
  withFixture(({ dir, clipOf }) => {
    const good = clipOf('ref.wav', 20)
    assert.equal(cloneProblem(good, MODEL), undefined)
    assert.equal(cloneProblem(clipOf('LOUD.WAV', 20), MODEL), undefined)
    assert.equal(cloneProblem(clipOf('edge-low.wav', 10), MODEL), undefined)
    assert.equal(cloneProblem(clipOf('edge-high.wav', 40), MODEL), undefined)

    assert.deepEqual(cloneProblem(good, 'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice'), {
      exitCode: 1,
      message:
        'walkthrough: WALKTHROUGH_CLONE_MODEL names "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", which is not a Qwen3-TTS Base model; only a Base model clones a voice.',
    })

    const mp3 = clipOf('ref.mp3', 20)
    assert.deepEqual(cloneProblem(mp3, MODEL), {
      exitCode: 1,
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE names "${mp3}", which is not a WAV file.`,
    })

    const missing = join(dir, 'gone.wav')
    assert.deepEqual(cloneProblem(missing, MODEL), {
      exitCode: 1,
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE names "${missing}", which does not exist.`,
    })

    for (const [name, bytes] of [
      ['short.wav', 5],
      ['long.wav', 41],
    ] as const) {
      assert.deepEqual(cloneProblem(clipOf(name, bytes), MODEL), {
        exitCode: 1,
        message: `walkthrough: WALKTHROUGH_CLONE_VOICE names a ${bytes.toFixed(1)} s recording; use one of 10 to 40 s, ideally 15 to 30 s of clear speech.`,
      })
    }

    const empty = join(dir, 'empty')
    mkdirSync(empty)
    process.env.PATH = empty
    assert.deepEqual(cloneProblem(good, MODEL), {
      exitCode: 2,
      message:
        'walkthrough: WALKTHROUGH_CLONE_VOICE is set, but uv is not on PATH; install it (brew install uv, or https://docs.astral.sh/uv/).',
    })
  })
})

test('cloneProblem exits 2 naming ffprobe when it is found but broken', () => {
  withFixture(({ bin, clipOf }) => {
    const clip = clipOf('ref.wav', 20)
    writeFileSync(join(bin, 'ffprobe'), '#!/bin/sh\nexit 1\n')

    assert.deepEqual(cloneProblem(clip, MODEL), {
      exitCode: 2,
      message: 'walkthrough: ffprobe -version exited with status 1.',
    })
  })
})

test('narrateWithClone voices misses in one run and caches them', () => {
  withFixture(({ bin, cacheDir, clipOf, dir, calls }) => {
    const clip = clipOf('ref.wav', 20)
    writeFileSync(join(dir, 'ref.txt'), '  Hello me.  ')
    const options = { clip, model: MODEL, runtime: 'mlx' as const, cacheDir }
    const scenes = [
      { narration: 'Hello there', cues: [] },
      { narration: 'The client calls', cues: ['client'] },
    ]

    const first = narrateWithClone(scenes, options)
    assert.deepEqual(
      first.map(({ cached }) => cached),
      [false, false]
    )
    assert.deepEqual(calls(), [
      {
        offline: false,
        runtime: 'mlx',
        model: MODEL,
        refAudio: clip,
        refText: 'Hello me.',
        texts: ['Hello there', 'The client calls'],
      },
    ])
    for (const [i, { narration }] of scenes.entries()) {
      const words = narration.split(' ').map((text, n) => ({ text, start: n, end: n + 1 }))
      assert.deepEqual(
        first[i].alignment,
        alignmentOf(narration, clonePoints(narration, words), words.length)
      )
      assert.ok(existsSync(first[i].audioFile))
    }

    const second = narrateWithClone(scenes, options)
    assert.deepEqual(
      second.map(({ cached }) => cached),
      [true, true]
    )
    assert.equal(calls().length, 1)

    writeFileSync(join(bin, 'uv-cached'), '')
    narrateWithClone([...scenes, { narration: 'A third', cues: [] }], options)
    assert.equal(calls().length, 2)
    assert.deepEqual(calls()[1], {
      offline: true,
      runtime: 'mlx',
      model: MODEL,
      refAudio: clip,
      refText: 'Hello me.',
      texts: ['A third'],
    })
  })
})

test('narrateWithClone re-voices when the recording, transcript or model changes', () => {
  withFixture(({ cacheDir, clipOf, dir, calls }) => {
    const clip = clipOf('ref.wav', 20)
    writeFileSync(join(dir, 'ref.txt'), 'Hello me.')
    const options = { clip, model: MODEL, runtime: 'mlx' as const, cacheDir }
    const scenes = [{ narration: 'Hello there', cues: [] }]

    narrateWithClone(scenes, options)
    assert.equal(calls().length, 1)

    writeFileSync(clip, 'y'.repeat(20))
    narrateWithClone(scenes, options)
    assert.equal(calls().length, 2)

    rmSync(join(dir, 'ref.txt'))
    narrateWithClone(scenes, options)
    assert.equal(calls().length, 3)
    assert.equal((calls()[2] as { refText: unknown }).refText, null)

    narrateWithClone(scenes, { ...options, model: 'other-Base' })
    assert.equal(calls().length, 4)
  })
})

test('narrateWithClone reports helper failures as VoiceErrors and caches nothing', () => {
  withFixture(({ cacheDir, clipOf }) => {
    const clip = clipOf('ref.wav', 20)
    const scenes = [{ narration: 'Hello there', cues: [] }]
    const options = { clip, runtime: 'mlx' as const, cacheDir }

    for (const [model, message] of [
      ['nosuch-Base', 'could not download its models'],
      ['broken-Base', 'exited with status 1'],
    ] as const) {
      assert.throws(
        () => narrateWithClone(scenes, { ...options, model }),
        (error: unknown) => error instanceof VoiceError && error.message.includes(message)
      )
      assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [])
    }
  })
})

test('narrateWithClone names the cloned voice when ffmpeg cannot convert its audio, and caches nothing', () => {
  withFixture(({ bin, cacheDir, clipOf }) => {
    const clip = clipOf('ref.wav', 20)
    writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\nexit 1\n')

    assert.throws(
      () =>
        narrateWithClone([{ narration: 'Hello there', cues: [] }], {
          clip,
          model: MODEL,
          runtime: 'mlx',
          cacheDir,
        }),
      (error: unknown) =>
        error instanceof VoiceError &&
        error.message ===
          "the cloned voice's audio could not be converted to AAC: ffmpeg exited with status 1."
    )
    assert.deepEqual(existsSync(cacheDir) ? readdirSync(cacheDir) : [], [])
  })
})

test('narrateWithClone voices a repeated narration once and gives every scene its alignment', () => {
  withFixture(({ cacheDir, clipOf, calls }) => {
    const clip = clipOf('ref.wav', 20)
    const scenes = [
      { narration: 'Hello there', cues: [] },
      { narration: 'Hello there', cues: [] },
    ]

    const voiced = narrateWithClone(scenes, { clip, model: MODEL, runtime: 'mlx', cacheDir })

    assert.deepEqual((calls()[0] as { texts: string[] }).texts, ['Hello there'])
    assert.equal(calls().length, 1)
    assert.equal(voiced[0].audioFile, voiced[1].audioFile)
    assert.deepEqual(voiced[0].alignment, voiced[1].alignment)
    assert.deepEqual(
      voiced.map(({ cached }) => cached),
      [false, false]
    )
  })
})

test('clonePoints keeps the narration indexes when a capital lower-cases to two code points', () => {
  assert.deepEqual(clonePoints('İ go', [{ text: 'go', start: 1, end: 2 }]), [{ index: 2, at: 1 }])
})

test('cloneProblem exits 1 naming a transcript that exists but cannot be read', () => {
  withFixture(({ dir, clipOf }) => {
    const clip = clipOf('ref.wav', 20)
    mkdirSync(join(dir, 'ref.txt'))

    assert.deepEqual(cloneProblem(clip, MODEL), {
      exitCode: 1,
      message: `walkthrough: WALKTHROUGH_CLONE_VOICE's transcript "${join(dir, 'ref.txt')}" cannot be read.`,
    })
  })
})

test("clonePoints matches Whisper's words regardless of case", () => {
  assert.deepEqual(
    clonePoints('Hello World', [
      { text: 'hello', start: 0, end: 1 },
      { text: 'WORLD', start: 1, end: 2 },
    ]),
    [
      { index: 0, at: 0 },
      { index: 6, at: 1 },
    ]
  )
})

test('transcriptOf reads the .txt beside the recording', () => {
  withFixture(({ dir, clipOf }) => {
    const clip = clipOf('ref.wav', 20)
    assert.equal(transcriptOf(clip), undefined)

    writeFileSync(join(dir, 'ref.txt'), ' hi \n')
    assert.equal(transcriptOf(clip), 'hi')
  })
})
