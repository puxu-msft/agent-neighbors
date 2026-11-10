"""假 Anthropic Messages 后端，给 e2e.sh 用：带标记的请求前 FAIL_TIMES 次回注入的错误，之后正常回 SSE。Linux、macOS、Windows 通用，Python 3.9+，只用标准库。

用法：python -I -X utf8 fake-backend.py [端口，默认 18422] [日志文件，默认 <系统临时目录>/retry-failed-request-e2e/server.log] [失败次数，默认 1] [422|ptl|401|529，默认 422]
开始监听后往 stdout 打一行 ready；端口被占用时报错并以 1 退出（Windows 上也不会和占着端口的进程共用它）。日志文件每次启动时清空。
注入：启动参数，或运行中 POST /reset?fail=N&kind=422|ptl|401|529（422 内容安全拒绝、400 prompt too long、401、529 overloaded；后两种引擎会自己退避重试）。
标记：请求里含 PROBE-422 的才注入错误；含 PROBE-SUB / PROBE-WF 的主循环请求先让模型调 Agent / Workflow 工具（其 prompt 带 PROBE-422），再答 DONE。
"""
import functools
import json
import os
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 18422
LOG = sys.argv[2] if len(sys.argv) > 2 else os.path.join(tempfile.gettempdir(), "retry-failed-request-e2e", "server.log")
FAIL_TIMES = int(sys.argv[3]) if len(sys.argv) > 3 else 1
KIND = sys.argv[4] if len(sys.argv) > 4 else "422"
# 标记在原始字节上找：请求体动辄上百 KB，不为找一个 ASCII 标记把它整份解码一遍。
MARKER = b"PROBE-422"
ERRORS = {
    "422": (422, {"message": "The request was blocked by the content safety policy."}),
    "ptl": (400, {"type": "error", "error": {"type": "invalid_request_error", "message": "prompt is too long: 250000 tokens > 200000 maximum"}}),
    "401": (401, {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}),
    "529": (529, {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}),
}
# 流式错误：HTTP 200 打开流，流里来一个 error 事件。cut 之前什么也没有（loki-ghcp-proxy 在上游断流、还没转发任何内容时就是这样）；cut-partial 先吐一段文本再报错。
STREAM_CUT = {"type": "error", "error": {"type": "api_error", "message": "Upstream stream ended before message_stop; partial output may have been produced."}}
STREAM_ERRORS = {"cut": False, "cut-partial": True}

if KIND not in ERRORS and KIND not in STREAM_ERRORS:
    sys.exit(f"不认识的错误类型 {KIND!r}，应为 {'|'.join([*ERRORS, *STREAM_ERRORS])}")

lock = threading.Lock()
failed = 0

log_file = sys.stderr  # 占到端口后换成 LOG：整个进程只开一次，按行刷新，e2e.sh 汇总时后端可能还活着，读到的必须是完整的行。


def log(line: str) -> None:
    with lock:
        log_file.write(line + "\n")


# 应答体只有寥寥几种，各自只拼一次。
@functools.cache
def sse(text: str) -> bytes:
    events = [
        ("message_start", {"type": "message_start", "message": {"id": "msg_poc", "type": "message", "role": "assistant", "model": "claude-poc", "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 2}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return b"".join(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode() for name, data in events)


@functools.cache
def sse_cut(partial: bool) -> bytes:
    events = [
        ("message_start", {"type": "message_start", "message": {"id": "msg_poc_cut", "type": "message", "role": "assistant", "model": "claude-poc", "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "PARTIAL "}}),
    ] if partial else []
    events.append(("error", STREAM_CUT))
    return b"".join(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode() for name, data in events)


PONG_JSON = json.dumps({"id": "msg_poc", "type": "message", "role": "assistant", "model": "claude-poc", "content": [{"type": "text", "text": "PONG"}], "stop_reason": "end_turn", "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 2}}).encode()

WF_SCRIPT = "export const meta = { name: 'probe-wf', description: 'probe workflow' }\nconst r = await agent('say PROBE-422', { label: 'probe' })\nreturn { r }\n"


@functools.cache
def sse_tool_use(name: str = "Agent") -> bytes:
    if name == "Workflow":
        args = json.dumps({"script": WF_SCRIPT})
    else:
        args = json.dumps({"description": "probe subagent", "prompt": "say PROBE-422", "subagent_type": "general-purpose"})
    events = [
        ("message_start", {"type": "message_start", "message": {"id": "msg_poc_tu", "type": "message", "role": "assistant", "model": "claude-poc", "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}}),
        ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": "toolu_poc_1", "name": name, "input": {}}}),
        ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": args}}),
        ("content_block_stop", {"type": "content_block_stop", "index": 0}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": None}, "usage": {"output_tokens": 20}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    return b"".join(f"event: {name}\ndata: {json.dumps(data)}\n\n".encode() for name, data in events)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # 静音默认访问日志
        pass

    def send(self, status: int, body: bytes, ctype: str) -> None:
        self.send_response(status)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        global failed, FAIL_TIMES, KIND
        raw = self.rfile.read(int(self.headers.get("content-length", "0")))
        if self.path.startswith("/reset"):
            q = parse_qs(urlparse(self.path).query)
            with lock:
                FAIL_TIMES = int(q.get("fail", ["0"])[0])
                KIND = q.get("kind", ["422"])[0]
                failed = 0
            log(f"--- reset, FAIL_TIMES={FAIL_TIMES} KIND={KIND}")
            return self.send(200, b"{}", "application/json")
        if "count_tokens" in self.path:
            log(f"POST {self.path} -> count_tokens")
            return self.send(200, b'{"input_tokens": 10}', "application/json")
        body = json.loads(raw or b"{}")
        if b"PROBE-WF" in raw and body.get("stream"):
            # 主循环：第一次让模型调用 Workflow 工具（脚本里的 agent 带 422 标记），之后都答 DONE。
            first = len(body.get("messages", [])) == 1
            tools = [t.get("name") for t in body.get("tools", [])]
            log(f"POST {self.path} main msgs={len(body.get('messages', []))} has_Workflow={'Workflow' in tools} -> {'tool_use Workflow' if first else 'DONE'}")
            if not first:
                last = body["messages"][-1]
                log(f"    last message: {json.dumps(last, ensure_ascii=False)[:400]}")
            return self.send(200, sse_tool_use("Workflow") if first else sse("DONE"), "text/event-stream")
        if b"PROBE-SUB" in raw and body.get("stream"):
            # 主循环：第一次让模型调用 Agent 工具（subagent 的 prompt 带 422 标记），拿到工具结果后答 DONE。
            first = len(body.get("messages", [])) == 1
            log(f"POST {self.path} main msgs={len(body.get('messages', []))} -> {'tool_use Agent' if first else 'DONE'}")
            return self.send(200, sse_tool_use() if first else sse("DONE"), "text/event-stream")
        marked = MARKER in raw
        # 断流只发生在流式请求上：Claude Code 允许时会退回非流式重发一次，那一次照常应答。
        cuttable = KIND not in STREAM_ERRORS or bool(body.get("stream"))
        with lock:
            fail = marked and cuttable and failed < FAIL_TIMES
            if fail:
                failed += 1
        if fail and KIND in STREAM_ERRORS:
            log(f"POST {self.path} model={body.get('model')} msgs={len(body.get('messages', []))} stream={body.get('stream')} marked={marked} -> {KIND}")
            return self.send(200, sse_cut(STREAM_ERRORS[KIND]), "text/event-stream")
        status, err = ERRORS[KIND] if fail else (200, None)
        log(f"POST {self.path} model={body.get('model')} msgs={len(body.get('messages', []))} stream={body.get('stream')} marked={marked} -> {status}")
        if fail:
            return self.send(status, json.dumps(err).encode(), "application/json")
        if body.get("stream"):
            return self.send(200, sse("PONG"), "text/event-stream")
        return self.send(200, PONG_JSON, "application/json")

    def do_GET(self):
        log(f"GET {self.path}")
        self.send(404, b'{"message":"not found"}', "application/json")

    do_HEAD = do_GET


class Server(ThreadingHTTPServer):
    # Windows 的 SO_REUSEADDR 允许和正在监听的进程共用端口，那样请求会落到别人的后端上；只在 POSIX 上开（那里它只放过 TIME_WAIT）。
    allow_reuse_address = os.name != "nt"

    def handle_error(self, request, client_address):
        # claude 退出时直接断开长连接，这不是后端的错；其余异常照常打到 stderr。
        if not isinstance(sys.exc_info()[1], ConnectionResetError):
            super().handle_error(request, client_address)


if __name__ == "__main__":
    try:
        server = Server(("127.0.0.1", PORT), Handler)
    except OSError as err:
        sys.exit(f"端口 {PORT} 用不了（{err.strerror}），多半已有一个后端在跑，先停掉它。")
    # 占到端口之后才清空日志：占不到时，日志多半属于正在跑的那个后端。
    os.makedirs(os.path.dirname(os.path.abspath(LOG)), exist_ok=True)
    log_file = open(LOG, "w", encoding="utf-8", buffering=1)
    log(f"--- listening on {PORT}, FAIL_TIMES={FAIL_TIMES} KIND={KIND}")
    print("ready", flush=True)
    server.serve_forever()
