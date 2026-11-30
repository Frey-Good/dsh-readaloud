"""Warm Text-to-Speech worker for the dsh-readaloud plugin.

One JSON request per line on stdin, one JSON answer per line on stdout:

    {"id": "1", "text": "要念的话", "voice": "zh-CN-XiaoxiaoNeural",
     "rate": "+0%", "pitch": "+0Hz", "out": "C:\\...\\clip.mp3"}
    -> {"id": "1", "ok": true, "ms": 1310}
    -> {"id": "1", "ok": false, "error": "..."}

Staying alive is the point: `python -m edge_tts` costs ~0.9 s of interpreter
startup and a fresh TLS handshake per sentence, while a warm worker answers the
next sentence in roughly a third of that, so a long reply keeps reading with no
pause between paragraphs.
"""

import asyncio
import json
import os
import sys
import time

import edge_tts

# The Host speaks UTF-8 on this pipe; without this the locale codec on Windows
# decodes Chinese bytes into surrogates and every request fails.
sys.stdin.reconfigure(encoding="utf-8", errors="strict")
sys.stdout.reconfigure(encoding="utf-8", errors="strict")

VOICE_FALLBACK = "zh-CN-XiaoxiaoNeural"


async def synthesize(request: dict) -> None:
    voice = str(request.get("voice") or VOICE_FALLBACK)
    text = str(request.get("text") or "")
    rate = str(request.get("rate") or "+0%")
    pitch = str(request.get("pitch") or "+0Hz")
    out = str(request["out"])
    communicator = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
    # Write beside the final name and rename, so an interrupted run can never leave
    # a truncated file at the cache path: a half-written mp3 would otherwise be
    # served as a cache hit forever, and the browser would silently fail to play it.
    partial = f"{out}.part"
    try:
        await communicator.save(partial)
        os.replace(partial, out)
    finally:
        if os.path.exists(partial):
            try:
                os.remove(partial)
            except OSError:
                pass


async def answer(request: dict) -> dict:
    started = time.time()
    last_error: Exception | None = None
    # A 403 means the service rotated its signed clock token; a fresh connection a
    # moment later usually succeeds, so retry once before reporting failure.
    for attempt in range(2):
        try:
            await synthesize(request)
            return {"id": request.get("id"), "ok": True, "ms": int((time.time() - started) * 1000)}
        except Exception as error:  # noqa: BLE001 - the line protocol carries the message
            last_error = error
            text = f"{type(error).__name__}: {error}"
            if attempt == 0 and ("403" in text or "Forbidden" in text):
                await asyncio.sleep(1.0)
                continue
            break
    message = f"{type(last_error).__name__}: {last_error}" if last_error else "语音合成失败"
    return {"id": request.get("id"), "ok": False, "error": message}


async def main() -> None:
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError as error:
            print(json.dumps({"id": None, "ok": False, "error": f"请求格式错误: {error}"}), flush=True)
            continue
        result = await answer(request)
        print(json.dumps(result, ensure_ascii=True), flush=True)


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass