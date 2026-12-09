# Voices walkthrough scenes in a cloned voice with Qwen3-TTS (FLOW-497); run by clone-voice.ts
# through `uv run`.
#
# stdin:  {"runtime": "mlx", "model": "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-bf16",
#          "refAudio": "/abs/ref.wav", "refText": "..." or null,
#          "scenes": [{"text": "...", "wav": "/abs/x.wav"}]}
# stdout: {"scenes": [{"duration": 12.48, "words": [{"text": "Qwen", "start": 0.375, "end": 0.81}]}]}
#
# runtime "mlx" uses mlx-audio and mlx-whisper (Apple Silicon); "torch" uses qwen-tts and the
# transformers Whisper pipeline, on CUDA when there is a GPU and the CPU otherwise. Each scene's
# audio goes to its wav file. Its word times come from Whisper transcribing that audio, in seconds
# from the start of the scene, each word stripped of the punctuation around it. A null refText is
# filled in by Whisper transcribing the reference recording. A model that is neither cached nor
# downloadable exits 4.

import json
import string
import sys

import numpy
import soundfile
from huggingface_hub.errors import LocalEntryNotFoundError, RepositoryNotFoundError

UNFETCHED_MODEL_EXIT = 4
MLX_WHISPER = "mlx-community/whisper-large-v3-turbo"
TORCH_WHISPER = "openai/whisper-large-v3-turbo"
PUNCTUATION = string.punctuation + "“”‘’…—–"


def main():
    request = json.load(sys.stdin)
    reply = sys.stdout
    # mlx-audio prints its loading progress to stdout; the reply must be the only thing there.
    sys.stdout = sys.stderr
    try:
        engine = MlxEngine(request["model"]) if request["runtime"] == "mlx" else TorchEngine(request["model"])
        ref_text = request["refText"] or engine.transcribe(request["refAudio"])
        scenes = [narrate(engine, request["refAudio"], ref_text, scene) for scene in request["scenes"]]
    except OSError as err:
        if not is_unfetched(err):
            raise
        print(f"could not download a model: {err}", file=sys.stderr)
        sys.exit(UNFETCHED_MODEL_EXIT)
    json.dump({"scenes": scenes}, reply)


# transformers re-raises the hub's errors as an OSError that names them as its __cause__.
def is_unfetched(err):
    while err is not None:
        if isinstance(err, (LocalEntryNotFoundError, RepositoryNotFoundError)):
            return True
        err = err.__cause__
    return False


def narrate(engine, ref_audio, ref_text, scene):
    audio, sample_rate = engine.speak(scene["text"], ref_audio, ref_text)
    soundfile.write(scene["wav"], audio, sample_rate)
    return {"duration": len(audio) / sample_rate, "words": engine.words(scene["wav"], audio, sample_rate)}


class MlxEngine:
    def __init__(self, model):
        from mlx_audio.tts.utils import load_model

        self.model = load_model(model_path=model)
        self.ref = None

    def speak(self, text, ref_audio, ref_text):
        from mlx_audio.utils import load_audio

        if self.ref is None:
            self.ref = load_audio(ref_audio, sample_rate=self.model.sample_rate)
        results = self.model.generate(text=text, ref_audio=self.ref, ref_text=ref_text)
        return numpy.concatenate([numpy.array(result.audio) for result in results]), self.model.sample_rate

    def transcribe(self, wav):
        import mlx_whisper

        return mlx_whisper.transcribe(wav, path_or_hf_repo=MLX_WHISPER)["text"].strip()

    def words(self, wav, audio, sample_rate):
        import mlx_whisper

        result = mlx_whisper.transcribe(wav, path_or_hf_repo=MLX_WHISPER, word_timestamps=True)
        return [
            timed(word["word"], word["start"], word["end"])
            for segment in result["segments"]
            for word in segment.get("words", [])
        ]


class TorchEngine:
    def __init__(self, model):
        import torch
        from qwen_tts import Qwen3TTSModel

        self.device = "cuda:0" if torch.cuda.is_available() else "cpu"
        print(f"Qwen3-TTS runs on {self.device}", file=sys.stderr)
        dtype = torch.float32 if self.device == "cpu" else torch.bfloat16
        self.model = Qwen3TTSModel.from_pretrained(model, device_map=self.device, dtype=dtype)
        self.asr = None

    def speak(self, text, ref_audio, ref_text):
        wavs, sample_rate = self.model.generate_voice_clone(
            text=text, language="English", ref_audio=ref_audio, ref_text=ref_text
        )
        return wavs[0], sample_rate

    def transcribe(self, wav):
        audio, sample_rate = soundfile.read(wav, dtype="float32")
        return self.recognizer()(mono(audio, sample_rate))["text"].strip()

    def words(self, wav, audio, sample_rate):
        result = self.recognizer()(mono(audio, sample_rate), return_timestamps="word", chunk_length_s=30)
        duration = len(audio) / sample_rate
        return [
            timed(chunk["text"], chunk["timestamp"][0], duration if chunk["timestamp"][1] is None else chunk["timestamp"][1])
            for chunk in result["chunks"]
        ]

    def recognizer(self):
        if self.asr is None:
            from transformers import pipeline

            self.asr = pipeline("automatic-speech-recognition", model=TORCH_WHISPER, device=self.device)
        return self.asr


def mono(audio, sample_rate):
    samples = numpy.asarray(audio, dtype=numpy.float32)
    return {"raw": samples.mean(axis=1) if samples.ndim > 1 else samples, "sampling_rate": sample_rate}


def timed(text, start, end):
    return {"text": text.strip().strip(PUNCTUATION), "start": start, "end": end}


main()
