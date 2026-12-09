import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { stderrBeyondNodeWarnings } from '../testing/subprocess-stderr.ts'

const mainTsPath = fileURLToPath(new URL('../main.ts', import.meta.url))

const use = 'ElevenLabs narration for walkthrough videos'
const onFailure =
  'STOP and tell the user ElevenLabs is configured but the walkthrough narration cannot be voiced. Do NOT fall back.'

const checkElevenlabs = (key: string) =>
  spawnSync(
    process.execPath,
    ['--experimental-transform-types', mainTsPath, 'check-tools', '--require', 'elevenlabs'],
    { encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH, ELEVEN_LABS_API_KEY: key } }
  )

test('CLI: check-tools reports elevenlabs configured when ELEVEN_LABS_API_KEY is set', () => {
  const result = checkElevenlabs('k')
  assert.equal(result.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(result.stderr),
    '✓ elevenlabs: configured — ElevenLabs narration for walkthrough videos'
  )
  assert.equal(
    result.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'elevenlabs',
          state: 'configured',
          use,
          onFailure,
          env: { present: ['ELEVEN_LABS_API_KEY'], missing: [], accepted: ['ELEVEN_LABS_API_KEY'] },
        },
      ],
      anyFailed: false,
    }) + '\n'
  )
})

test('CLI: check-tools reports elevenlabs unconfigured when ELEVEN_LABS_API_KEY is empty', () => {
  const result = checkElevenlabs('')
  assert.equal(result.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(result.stderr),
    '· elevenlabs: unconfigured — env vars not set: ELEVEN_LABS_API_KEY'
  )
  assert.equal(
    result.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'elevenlabs',
          state: 'unconfigured',
          use,
          onFailure,
          env: { present: [], missing: ['ELEVEN_LABS_API_KEY'], accepted: ['ELEVEN_LABS_API_KEY'] },
          reason: 'env vars not set: ELEVEN_LABS_API_KEY',
        },
      ],
      anyFailed: false,
    }) + '\n'
  )
})

test('CLI: check-tools reports mac-voice configured when WALKTHROUGH_MAC_VOICE is set, and unconfigured when empty', () => {
  const checkMacVoice = (voice: string) =>
    spawnSync(
      process.execPath,
      ['--experimental-transform-types', mainTsPath, 'check-tools', '--require', 'mac-voice'],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: { PATH: process.env.PATH, WALKTHROUGH_MAC_VOICE: voice },
      }
    )
  const macUse = 'A macOS voice narrating walkthrough videos'
  const macOnFailure =
    'STOP and tell the user a macOS voice is configured but the walkthrough narration cannot be voiced with it. Do NOT fall back.'

  const configured = checkMacVoice('Samantha')
  assert.equal(configured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(configured.stderr),
    '✓ mac-voice: configured — A macOS voice narrating walkthrough videos'
  )
  assert.equal(
    configured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'mac-voice',
          state: 'configured',
          use: macUse,
          onFailure: macOnFailure,
          env: {
            present: ['WALKTHROUGH_MAC_VOICE'],
            missing: [],
            accepted: ['WALKTHROUGH_MAC_VOICE'],
          },
        },
      ],
      anyFailed: false,
    }) + '\n'
  )

  const unconfigured = checkMacVoice('')
  assert.equal(unconfigured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(unconfigured.stderr),
    '· mac-voice: unconfigured — env vars not set: WALKTHROUGH_MAC_VOICE'
  )
  assert.equal(
    unconfigured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'mac-voice',
          state: 'unconfigured',
          use: macUse,
          onFailure: macOnFailure,
          env: {
            present: [],
            missing: ['WALKTHROUGH_MAC_VOICE'],
            accepted: ['WALKTHROUGH_MAC_VOICE'],
          },
          reason: 'env vars not set: WALKTHROUGH_MAC_VOICE',
        },
      ],
      anyFailed: false,
    }) + '\n'
  )
})

test('CLI: check-tools reports kokoro-voice configured when WALKTHROUGH_KOKORO_VOICE is set, and unconfigured when empty', () => {
  const checkKokoro = (voice: string) =>
    spawnSync(
      process.execPath,
      ['--experimental-transform-types', mainTsPath, 'check-tools', '--require', 'kokoro-voice'],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: { PATH: process.env.PATH, WALKTHROUGH_KOKORO_VOICE: voice },
      }
    )
  const kokoroUse = 'A local Kokoro voice narrating walkthrough videos'
  const kokoroOnFailure =
    'STOP and tell the user a Kokoro voice is configured but the walkthrough narration cannot be voiced with it. Do NOT fall back.'

  const configured = checkKokoro('af_heart')
  assert.equal(configured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(configured.stderr),
    '✓ kokoro-voice: configured — A local Kokoro voice narrating walkthrough videos'
  )
  assert.equal(
    configured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'kokoro-voice',
          state: 'configured',
          use: kokoroUse,
          onFailure: kokoroOnFailure,
          env: {
            present: ['WALKTHROUGH_KOKORO_VOICE'],
            missing: [],
            accepted: ['WALKTHROUGH_KOKORO_VOICE'],
          },
        },
      ],
      anyFailed: false,
    }) + '\n'
  )

  const unconfigured = checkKokoro('')
  assert.equal(unconfigured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(unconfigured.stderr),
    '· kokoro-voice: unconfigured — env vars not set: WALKTHROUGH_KOKORO_VOICE'
  )
  assert.equal(
    unconfigured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'kokoro-voice',
          state: 'unconfigured',
          use: kokoroUse,
          onFailure: kokoroOnFailure,
          env: {
            present: [],
            missing: ['WALKTHROUGH_KOKORO_VOICE'],
            accepted: ['WALKTHROUGH_KOKORO_VOICE'],
          },
          reason: 'env vars not set: WALKTHROUGH_KOKORO_VOICE',
        },
      ],
      anyFailed: false,
    }) + '\n'
  )
})

test('CLI: check-tools reports clone-voice configured when WALKTHROUGH_CLONE_VOICE is set, and unconfigured when empty', () => {
  const checkClone = (voice: string) =>
    spawnSync(
      process.execPath,
      ['--experimental-transform-types', mainTsPath, 'check-tools', '--require', 'clone-voice'],
      {
        encoding: 'utf8',
        timeout: 60_000,
        env: { PATH: process.env.PATH, WALKTHROUGH_CLONE_VOICE: voice },
      }
    )
  const cloneUse = 'Your own voice, cloned locally from a recording, narrating walkthrough videos'
  const cloneOnFailure =
    'STOP and tell the user a cloned voice is configured but the walkthrough narration cannot be voiced with it. Do NOT fall back.'

  const configured = checkClone('/x/ref.wav')
  assert.equal(configured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(configured.stderr),
    '✓ clone-voice: configured — Your own voice, cloned locally from a recording, narrating walkthrough videos'
  )
  assert.equal(
    configured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'clone-voice',
          state: 'configured',
          use: cloneUse,
          onFailure: cloneOnFailure,
          env: {
            present: ['WALKTHROUGH_CLONE_VOICE'],
            missing: [],
            accepted: ['WALKTHROUGH_CLONE_VOICE'],
          },
        },
      ],
      anyFailed: false,
    }) + '\n'
  )

  const unconfigured = checkClone('')
  assert.equal(unconfigured.status, 0)
  assert.equal(
    stderrBeyondNodeWarnings(unconfigured.stderr),
    '· clone-voice: unconfigured — env vars not set: WALKTHROUGH_CLONE_VOICE'
  )
  assert.equal(
    unconfigured.stdout,
    JSON.stringify({
      results: [
        {
          tool: 'clone-voice',
          state: 'unconfigured',
          use: cloneUse,
          onFailure: cloneOnFailure,
          env: {
            present: [],
            missing: ['WALKTHROUGH_CLONE_VOICE'],
            accepted: ['WALKTHROUGH_CLONE_VOICE'],
          },
          reason: 'env vars not set: WALKTHROUGH_CLONE_VOICE',
        },
      ],
      anyFailed: false,
    }) + '\n'
  )
})
