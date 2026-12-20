"""Local-only CLASP Link transport. No management commands or runtime key cross this pipe.

Single paired client, one length-prefixed UTF-8 request and a stream of frames per
connection. The Windows companion owns TLS, opt-in and phone session expiry.
"""
import asyncio
import base64
import contextlib
import hashlib
import io
import json
import struct
import time

MAX_REQUEST = 16 * 1024 * 1024


class LinkError(Exception):
    pass


def profile(rt):
    if not rt.alive or not rt.current or not rt.link_instance:
        raise LinkError("No model loaded. Load one in Clasped on the PC.")
    if rt.shared and rt.selection != rt.current:
        raise LinkError("The PC is changing models. Try again.")
    physical = rt.catalog[rt.current]
    active = rt.shared or physical
    identity = [rt.link_instance, rt.current, active["id"], active["context"], active["vision"]]
    return dict(model=rt.current, contextTokens=active["context"], vision=active["vision"],
                # Link 1.1 rejects larger values here. Newer clients account for the
                # prompt and images within the model's actual window on every turn.
                maxOutputTokens=min(32768, active["context"] // 2),
                extendedOutputTokens=active["context"] - 1,
                generation=hashlib.sha256(json.dumps(identity).encode()).hexdigest(),
                busy=rt.desktop_pending > 0 or rt.lock.locked() or rt.phase != "Ready")


def image(data):
    from PIL import Image
    if not isinstance(data, str) or len(data) > 12_000_000:
        raise LinkError("Choose a smaller image.")
    kind, _, payload = data.partition(",")
    formats = {"data:image/jpeg;base64": "JPEG", "data:image/png;base64": "PNG",
               "data:image/webp;base64": "WEBP"}
    if kind not in formats:
        raise LinkError("Use inline JPEG, PNG or WebP images.")
    with Image.open(io.BytesIO(base64.b64decode(payload, validate=True)), formats=[formats[kind]]) as img:
        if max(img.size) > 4096 or img.width * img.height > 1_000_000 or getattr(img, "is_animated", False):
            raise LinkError("Use a still image up to one megapixel.")
        img.verify()


def validate(request, current):
    # Rebuild the worker request. Never accept device-selected model paths,
    # worker options, raw templates, URLs, external tools or custom headers.
    if set(request) != {"op", "generation", "model", "messages", "max_tokens", "stream"}:
        raise LinkError("Unexpected inference parameters.")
    if request["generation"] != current["generation"] or request["model"] != current["model"]:
        raise LinkError("The loaded model changed. Review the next task to confirm the new model.")
    tokens = request["max_tokens"]
    if request["stream"] is not True or type(tokens) is not int or not 1 <= tokens <= current.get("extendedOutputTokens", current["maxOutputTokens"]):
        raise LinkError("Invalid output budget.")
    messages = request["messages"]
    if not isinstance(messages, list) or not messages:
        raise LinkError("Check conversation length.")
    count = 0
    for i, msg in enumerate(messages):
        if not isinstance(msg, dict) or set(msg) != {"role", "content"}:
            raise LinkError("Unsupported message.")
        role = msg["role"]
        if role not in ("user", "assistant") and not (i == 0 and role == "system"):
            raise LinkError("Invalid message role.")
        content = msg["content"]
        if isinstance(content, str):
            continue
        elif isinstance(content, list) and role == "user" and 1 <= len(content) <= 17:
            for part in content:
                if set(part) == {"type", "text"} and part["type"] == "text" and isinstance(part["text"], str):
                    continue
                elif (set(part) == {"type", "image_url"} and part["type"] == "image_url"
                      and set(part["image_url"]) == {"url"} and current["vision"]):
                    count += 1
                    if count > 16:
                        raise LinkError("Send fewer images.")
                    image(part["image_url"]["url"])
                else:
                    raise LinkError("This model or message does not accept that image.")
        else:
            raise LinkError("Unsupported message content.")
    return dict(messages=messages, max_tokens=tokens, stream=True,
                reasoning_effort="off" if tokens < 4096 else "high")


async def send(writer, value):
    data = json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode()
    if len(data) > 2_000_000:
        raise LinkError("The PC returned an oversized event.")
    writer.write(struct.pack("<I", len(data)) + data)
    await writer.drain()


async def stream_events(response, writer):
    # Only public output and a completion marker may reach the phone. Never
    # relay native error bodies, private reasoning or backend diagnostics.
    if response.status != 200:
        raise LinkError("The PC model declined this input. Check images and context size.")
    await send(writer, {"ok": True})
    async for line in response.content:
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            break
        item = json.loads(data)
        if "error" in item:
            break
        choices = item.get("choices")
        if not choices:
            continue
        choice = choices[0]
        delta = choice.get("delta") or {}
        text = delta.get("content") or ""
        end = choice.get("finish_reason")
        if not isinstance(text, str) or end not in (None, "stop", "length") or delta.get("tool_calls"):
            raise LinkError("Unsupported model response. No action was run.")
        if text or end:
            await send(writer, {"choices": [{"delta": {"content": text}, "finish_reason": end}]})
        if end:
            return
    raise LinkError("The model stopped before confirming completion.")


async def serve(rt, req, writer):
    current = profile(rt)
    if req == {"op": "status"}:
        # A paired Link periodically checks the current model over this
        # same-user pipe. It cannot load a worker or change the selection.
        rt.last = time.monotonic()
        await send(writer, {"ok": True, **current})
        return
    if req.get("op") != "infer":
        raise LinkError("Unknown request.")
    if current["busy"]:
        raise LinkError("The PC model is busy. Wait until it is idle.")
    body = await asyncio.to_thread(validate, req, current)
    # No wait queue and no implicit load. Detect a switch, a restart of the
    # same profile, a new effective vision mode or an idle unload mid-request.
    if rt.desktop_pending or rt.lock.locked() or rt.phase != "Ready":
        raise LinkError("The PC model is busy. Wait until it is idle.")
    async with rt.lock:
        if current["generation"] != profile(rt)["generation"]:
            raise LinkError("The loaded model changed. Review the next task before continuing.")
        from routing import normalize
        from registry import supported
        active = {**rt.catalog[rt.current], "vision": current["vision"], "context": current["contextTokens"]}
        body = normalize(body, active, supported(active))
        try:
            if rt.images:
                rt.phase = "Encoding images"
                await rt.images.prepare(active, body)
            rt.phase = "Generating"
            async with rt.client.post(rt.base + "/v1/chat/completions", json=body,
                                      headers=rt.headers, allow_redirects=False) as response:
                await stream_events(response, writer)
        finally:
            rt.last = time.monotonic()
            rt.phase = "Ready" if rt.alive else "Stopped"
            if rt.images:
                rt.images.clear()


async def connection(rt, reader, writer):
    work = gone = None
    try:
        try:
            async with asyncio.timeout(15):
                size, = struct.unpack("<I", await reader.readexactly(4))
                if not 0 < size <= MAX_REQUEST:
                    raise LinkError("The phone request is too large.")
                req = json.loads(await reader.readexactly(size))
            if not isinstance(req, dict):
                raise LinkError("Invalid request.")
            work = asyncio.create_task(serve(rt, req, writer))
            gone = asyncio.create_task(reader.read(1))
            # A long response can continue until completion or disconnect.
            await asyncio.wait((work, gone), return_when=asyncio.FIRST_COMPLETED)
            if gone.done():
                return
            await work
        except Exception as exc:
            error = str(exc) if isinstance(exc, LinkError) else "PC inference stopped. Check the loaded model."
            await send(writer, {"ok": False, "error": error})
        # The pipe has no half-close. Let the client consume the last frame
        # and close first so no buffered terminal record is lost.
        if gone:
            await asyncio.wait_for(gone, 4)
    except (OSError, EOFError, asyncio.TimeoutError):
        pass
    finally:
        tasks = [task for task in (work, gone) if task]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        writer.close()


def local_pipe(suffix):
    import win32api, win32con, win32pipe, win32security, pywintypes
    from asyncio.windows_utils import PipeHandle
    token = win32security.OpenProcessToken(win32api.GetCurrentProcess(), win32con.TOKEN_QUERY)
    sid = win32security.GetTokenInformation(token, win32security.TokenUser)[0]
    user = win32security.ConvertSidToStringSid(sid)
    security = pywintypes.SECURITY_ATTRIBUTES()
    security.SECURITY_DESCRIPTOR = win32security.ConvertStringSecurityDescriptorToSecurityDescriptor(
        f"O:{user}D:P(A;;GA;;;{user})", 1)
    # First instance, overlapped I/O, byte stream, reject remote clients.
    handle = win32pipe.CreateNamedPipe(r"\\.\pipe\CLASP.Inference." + user + suffix,
        win32pipe.PIPE_ACCESS_DUPLEX | win32con.FILE_FLAG_OVERLAPPED | 0x80000,
        0x08, 1, 65536, 65536, 0, security)
    return PipeHandle(handle.Detach())


class MobileLink:
    def __init__(self, runtime, suffix=""):
        self.runtime, self.suffix = runtime, suffix

    def start(self):
        self.task = asyncio.create_task(self.listen())

    async def close(self):
        self.task.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await self.task

    async def listen(self):
        # CPython 3.12's public start_serving_pipe cannot set the owner ACL
        # or reject network clients. Use its proactor on our secured handle.
        loop = asyncio.get_running_loop()
        while True:
            pipe = None
            try:
                pipe = local_pipe(self.suffix)
                await loop._proactor.accept_pipe(pipe)
                reader = asyncio.StreamReader()
                protocol = asyncio.StreamReaderProtocol(reader)
                transport = loop._make_duplex_pipe_transport(pipe, protocol)
                pipe = None
                writer = asyncio.StreamWriter(transport, protocol, reader, loop)
                await connection(self.runtime, reader, writer)
            except Exception:
                # The desktop must stay usable if Link is unavailable.
                await asyncio.sleep(.2)
            finally:
                if pipe is not None:
                    pipe.close()
