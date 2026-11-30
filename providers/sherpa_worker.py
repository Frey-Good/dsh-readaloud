"""Persistent sherpa-onnx Kokoro worker: line-JSON on stdin, one WAV per request.

Loading a 300 MB ONNX model costs a couple of seconds, so the model is loaded
once and reused for every sentence. Self-contained: the Host passes the model
directory in SHERPA_MODEL_DIR.
"""

import array
import json
import os
import sys
import time
import wave


def build_config(model_dir):
    import sherpa_onnx

    def p(name):
        return os.path.join(model_dir, name)

    rule_fsts = [p(name) for name in ("date-zh.fst", "number-zh.fst", "phone-zh.fst")]
    lexicons = [p(name) for name in ("lexicon-zh.txt", "lexicon-us-en.txt")]
    return sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=p("model.onnx"),
                voices=p("voices.bin"),
                tokens=p("tokens.txt"),
                data_dir=p("espeak-ng-data"),
                dict_dir=p("dict"),
                lexicon=",".join(name for name in lexicons if os.path.exists(name)),
            ),
            num_threads=max(1, min(4, (os.cpu_count() or 2) - 1)),
            provider="cpu",
            debug=False,
        ),
        rule_fsts=",".join(name for name in rule_fsts if os.path.exists(name)),
        max_num_sentences=1,
    )


def write_wav(path, samples, sample_rate):
    part = path + ".part"
    pcm = array.array("h")
    for sample in samples:
        value = int(sample * 32767)
        if value > 32767:
            value = 32767
        elif value < -32768:
            value = -32768
        pcm.append(value)
    with wave.open(part, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(sample_rate)
        handle.writeframes(pcm.tobytes())
    os.replace(part, path)


def main():
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    model_dir = os.environ.get("SHERPA_MODEL_DIR", "")
    if not model_dir or not os.path.isdir(model_dir):
        print(json.dumps({"error": "SHERPA_MODEL_DIR 不是一个目录"}), flush=True)
        return 1
    try:
        import sherpa_onnx  # noqa: F401
    except Exception as error:  # pragma: no cover - environment problem
        print(json.dumps({"error": f"python 里没有 sherpa_onnx：{error}"}), flush=True)
        return 1
    started = time.time()
    try:
        tts = sherpa_onnx.OfflineTts(build_config(model_dir))
    except Exception as error:
        print(json.dumps({"error": f"模型加载失败：{error}"}), flush=True)
        return 1
    print(
        json.dumps(
            {
                "ready": True,
                "sample_rate": tts.sample_rate,
                "num_speakers": tts.num_speakers,
                "load_ms": int((time.time() - started) * 1000),
            }
        ),
        flush=True,
    )
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except Exception:
            continue
        if request.get("op") == "ping":
            print(json.dumps({"id": request.get("id"), "ok": True, "pong": True}), flush=True)
            continue
        begin = time.time()
        try:
            text = (request.get("text") or "").strip()
            if not text:
                raise ValueError("空文本")
            sid = int(request.get("sid") or 0)
            audio = tts.generate(text, sid=sid, speed=1.0)
            if not audio.samples:
                raise ValueError("没有生成音频")
            write_wav(request["out"], audio.samples, audio.sample_rate)
            print(
                json.dumps(
                    {
                        "id": request.get("id"),
                        "ok": True,
                        "ms": int((time.time() - begin) * 1000),
                        "samples": len(audio.samples),
                    }
                ),
                flush=True,
            )
        except Exception as error:
            print(
                json.dumps({"id": request.get("id"), "ok": False, "error": f"{type(error).__name__}: {error}"}),
                flush=True,
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())