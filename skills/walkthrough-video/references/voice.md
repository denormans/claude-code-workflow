# Choosing the voice

Run `check-tools --require elevenlabs,clone-voice,mac-voice,kokoro-voice` first. A `failed` result
for any of them: stop and print the reason. Otherwise the first configured voice narrates the video:
- `elevenlabs` configured: ElevenLabs narrates it. `ELEVEN_LABS_VOICE_ID` overrides the voice the
  CLI pins, per project.
- else `clone-voice` configured: the user's own voice narrates it, cloned locally by Qwen3-TTS
  from the recording `WALKTHROUGH_CLONE_VOICE` names. It needs uv and ffmpeg. On Apple Silicon it
  runs on MLX; elsewhere on PyTorch, on CUDA when there is a GPU and on the CPU
  otherwise. `WALKTHROUGH_CLONE_MODEL` overrides the Hugging Face model, which must be a Qwen3-TTS
  Base model. On Apple Silicon the default is
  [1.7B bf16](https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16), a 4.5 GB
  download; [1.7B 8-bit](https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit),
  3.1 GB, sounded alike to bf16 in one side-by-side listen, though other voices may differ; set it
  on a machine short of disk. Elsewhere the
  default is [Qwen/Qwen3-TTS-12Hz-1.7B-Base](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base).
  The first `walkthrough render` or `walkthrough narrate` downloads the model, Whisper
  and their packages, several GB. Run that command in the background. When its stderr says the
  cloned voice is not set up yet, tell the user it is downloading the model and its packages,
  several GB, and will take several minutes.
- else `mac-voice` configured: the macOS voice `WALKTHROUGH_MAC_VOICE` names narrates it, free and
  local. The name is as `say -v '?'` lists it. Premium voices, downloaded under System Settings →
  Accessibility → Read & Speak → System voice → Manage Voices… (Spoken Content before macOS 26),
  sound far better than the built-in compact ones.
- else `kokoro-voice` configured: the Kokoro speaker `WALKTHROUGH_KOKORO_VOICE` names, such as
  `af_heart`, narrates it, free and local. Only American (`a…`) and British (`b…`) English
  speakers can be used. It needs uv. The first `walkthrough render` or `walkthrough narrate`
  downloads the model and its packages, about 2 GB and 6 minutes, measured on one cold run in
  October 2026. Run that command in the background. When its stderr says Kokoro is not set up
  yet, tell the user it is downloading the model and its packages, about 2 GB, and will take
  several minutes.
- none: `walkthrough render` makes the video without a voice: each scene lasts as long as
  reading its narration takes, and the narration shows as subtitles. `walkthrough narrate` voices
  nothing and reports each scene's reading time for you to draw the subtitles against. Tell the
  user in one line that the walkthrough is silent and subtitled because no voice is configured.

With more than one configured, the first in this order wins, and `walkthrough render` and
`walkthrough narrate` say on stderr which voices they ignored.

## Recording a voice to clone

Clone only a voice you have the speaker's consent to use. The recording is 10 to 40 s of one
person speaking clearly, ideally 15 to 30 s, with no music or other voices, as a WAV file. Its
delivery carries over: a steady, measured clip narrates steadily, a fast casual one fast. Cut a
clean stretch from a longer recording with:

    ffmpeg -ss 5 -t 20 -i "<source>.m4a" -ac 1 -ar 24000 -sample_fmt s16 "<name>.wav"

Put its exact transcript in `<name>.txt` beside it for the best match; without one, Whisper
transcribes the clip each time scenes are voiced. Changing the clip, its transcript or the model
re-voices every scene. English only.
