import hashlib
import hmac
import os
import re
import time
from contextlib import asynccontextmanager
from urllib.parse import quote

import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, StreamingResponse
from telethon import TelegramClient
from telethon.sessions import MemorySession


def _clean_secret(val: str) -> str:
    s = (val or "").strip().strip('"').strip("'").strip()
    if "=" in s and s.split("=", 1)[0].strip().isupper():
        s = s.split("=", 1)[1].strip().strip('"').strip("'").strip()
    return s


API_ID = int(_clean_secret(os.environ.get("TELEGRAM_API_ID") or os.environ.get("API_ID") or "0") or "0")
API_HASH = _clean_secret(os.environ.get("TELEGRAM_API_HASH") or os.environ.get("API_HASH") or "")
BOT_TOKEN = _clean_secret(os.environ.get("TELEGRAM_BOT_TOKEN") or os.environ.get("BOT_TOKEN") or "")
WORKER_SECRET = _clean_secret(os.environ.get("WORKER_SHARED_SECRET") or "") or (
    hmac.new(BOT_TOKEN.encode("utf-8"), b"linkwala-worker-resolve", hashlib.sha256).hexdigest()
    if BOT_TOKEN
    else ""
)

CHUNK_SIZE = 512 * 1024  # 512 KB MTProto chunk
MESSAGE_CACHE_TTL = 600
_message_cache = {}
tg_client: TelegramClient | None = None
_startup_error: str | None = None


def parse_range_header(range_header: str | None, total_size: int):
    if not range_header:
        return None
    m = re.match(r"bytes=(\d*)-(\d*)", range_header.strip())
    if not m:
        raise HTTPException(status_code=416, detail="Invalid Range header")
    start_str, end_str = m.groups()
    if start_str == "" and end_str == "":
        raise HTTPException(status_code=416, detail="Invalid Range header")
    if start_str == "":
        suffix_len = int(end_str)
        start = max(0, total_size - suffix_len)
        end = total_size - 1
    else:
        start = int(start_str)
        end = int(end_str) if end_str != "" else total_size - 1
    if start >= total_size or start < 0 or end < start:
        raise HTTPException(status_code=416, detail="Requested range not satisfiable")
    end = min(end, total_size - 1)
    return start, end


async def get_media_message(channel_id: str, message_id: int):
    if tg_client is None:
        raise HTTPException(status_code=503, detail="Telegram client not initialized")

    cache_key = f"{channel_id}:{message_id}"
    cached = _message_cache.get(cache_key)
    if cached and (time.time() - cached["ts"] < MESSAGE_CACHE_TTL):
        return cached["msg"]

    peer: int | str = int(channel_id) if re.match(r"^-?\d+$", str(channel_id)) else channel_id
    msg = await tg_client.get_messages(peer, ids=message_id)
    if not msg or not msg.media:
        raise HTTPException(status_code=404, detail="Media message not found in storage channel")

    if len(_message_cache) > 200:
        _message_cache.clear()
    _message_cache[cache_key] = {"msg": msg, "ts": time.time()}
    return msg


async def iter_telegram_range(msg, start: int, end: int):
    aligned_offset = (start // 4096) * 4096
    skip_head = start - aligned_offset
    remaining = end - start + 1

    async for chunk in tg_client.iter_download(
        msg.media,
        offset=aligned_offset,
        request_size=CHUNK_SIZE,
    ):
        if skip_head > 0:
            if len(chunk) <= skip_head:
                skip_head -= len(chunk)
                continue
            chunk = chunk[skip_head:]
            skip_head = 0

        if len(chunk) > remaining:
            yield chunk[:remaining]
            break

        yield chunk
        remaining -= len(chunk)
        if remaining <= 0:
            break


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global tg_client, _startup_error
    _startup_error = None
    bot_prefix = BOT_TOKEN.split(":", 1)[0] if ":" in BOT_TOKEN else "NO_COLON"
    print(f"🔍 Config diag: api_id={API_ID}, api_hash_len={len(API_HASH)}, bot_prefix={bot_prefix}, bot_len={len(BOT_TOKEN)}")
    if not (API_ID and API_HASH and BOT_TOKEN):
        _startup_error = "Missing TELEGRAM_API_ID, TELEGRAM_API_HASH, or TELEGRAM_BOT_TOKEN"
        print(f"⚠️ {_startup_error}")
    else:
        try:
            tg_client = TelegramClient(MemorySession(), API_ID, API_HASH)
            await tg_client.start(bot_token=BOT_TOKEN)
            print("✅ Telethon MTProto client connected.")
        except Exception as exc:
            _startup_error = f"{type(exc).__name__}: {exc}"
            tg_client = None
            print(f"❌ Telethon startup failed: {_startup_error}")
    try:
        yield
    finally:
        if tg_client is not None:
            await tg_client.disconnect()


app = FastAPI(lifespan=lifespan)


@app.get("/", response_class=HTMLResponse)
async def root():
    return "<h2>LinkWala MTProto Stream Engine Online</h2>"


@app.get("/health")
async def health():
    return {
        "ok": bool(tg_client and tg_client.is_connected()),
        "configured": bool(API_ID and API_HASH and BOT_TOKEN and WORKER_SECRET),
        "tokenFormatOk": bool(re.match(r"^\d+:[A-Za-z0-9_-]{20,}$", BOT_TOKEN)),
        "startupError": _startup_error,
    }


@app.api_route("/stream", methods=["GET", "HEAD"])
async def stream_media(
    request: Request,
    channelId: str,
    messageId: int,
    fileName: str = "file.bin",
    mimeType: str = "application/octet-stream",
    mode: str = "watch",
):
    if not WORKER_SECRET:
        raise HTTPException(status_code=500, detail="WORKER_SHARED_SECRET is not configured")
    req_secret = request.headers.get("x-worker-secret", "")
    if not hmac.compare_digest(req_secret, WORKER_SECRET):
        raise HTTPException(status_code=401, detail="Unauthorized")

    msg = await get_media_message(channelId, messageId)
    total_size = msg.file.size if msg.file else 0
    if not total_size:
        raise HTTPException(status_code=404, detail="Unable to read file size")

    range_parsed = parse_range_header(request.headers.get("range"), total_size)
    if range_parsed:
        start, end = range_parsed
        status_code = 206
    else:
        start, end = 0, total_size - 1
        status_code = 200

    content_length = end - start + 1
    safe_name = re.sub(r'["\r\n]', "", fileName or "file.bin")
    disposition = (
        f'attachment; filename="{safe_name}"; filename*=UTF-8\'\'{quote(safe_name)}'
        if mode == "download"
        else f'inline; filename="{safe_name}"'
    )

    headers = {
        "Content-Type": mimeType or "application/octet-stream",
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
        "Content-Disposition": disposition,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Disposition",
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{total_size}"

    if request.method == "HEAD":
        return Response(status_code=status_code, headers=headers)

    return StreamingResponse(
        iter_telegram_range(msg, start, end),
        status_code=status_code,
        headers=headers,
        media_type=mimeType or "application/octet-stream",
    )


if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "7860")))
