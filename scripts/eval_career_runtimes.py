"""Synthetic runtime contract test. No model credentials, real CVs or job providers.
Compare actual tool calls under the same scripted decisions, NOT reasoning quality.
Run in a clean test environment with no credentials, see verify-career-harness.yml.
"""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from career_harness import Run

CASES = {
    "search": ("帮我找上海 AI 产品经理，首轮为空时用同义词再查一次。", ["AI产品经理", "人工智能产品经理"]),
    "draft": ("按知识库检索 JD 改简历，移除没有证据的数字。", ["搭建知识库检索，提升90%", "搭建知识库检索"]),
}


class Episode:
    def __init__(self, case):
        self.case = case
        self.prompt, self.expected = CASES[case]
        self.calls = []

    def check(self, value):
        self.calls.append(value)
        if self.case == "search":
            return "1 verified Shanghai job" if value == self.expected[-1] else "0 results"
        return "reject: unsupported number" if "%" in value else "verified draft"


async def native(episode):
    task = {"inputs": {"role": "AI产品经理", "city": "上海"}}

    def model(*args, **kwargs):
        if episode.case == "search":
            return '{"action":"search","index":0}'
        return json.dumps({"resume_bullets": [episode.expected[len(episode.calls)]]})

    run = Run(task, [], model, str.strip)
    if episode.case == "search":
        async def search(value):
            found = episode.check(value).startswith("1")
            item = SimpleNamespace(model_dump=lambda: {"url": "https://jobs.example/synthetic"})
            return SimpleNamespace(jobs=[item] if found else [], query_analysis={})
        await run.search(search, lambda jobs, city: jobs, lambda: None)
    else:
        def verify(data):
            valid = episode.check(data["resume_bullets"][0]).startswith("verified")
            return {"resume_bullets": data["resume_bullets"] if valid else [],
                    "rejected_suggestions": [] if valid else [{"reason": "unsupported number"}]}
        await run.draft(episode.prompt, verify)


class ScriptedMessages(BaseHTTPRequestHandler):
    """Minimal loopback Messages API, sufficient for tool-use replay in both SDKs."""
    def log_message(self, *args):
        pass

    def do_POST(self):
        episode = self.server.episode
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tool = next((t["name"] for t in body.get("tools", []) if t["name"].endswith("career_check")), None)
        i = len(episode.calls)
        use = bool(tool and i < len(episode.expected))
        block = ({"type":"tool_use","id":"toolu_pinco"+str(i),"name":tool,"input":{"value":episode.expected[i]}}
                 if use else {"type":"text","text":"done"})
        msg = {"id":"msg_pinco"+str(i),"type":"message","role":"assistant","model":body.get("model","test"),
               "content":[block],"stop_reason":"tool_use" if use else "end_turn","stop_sequence":None,
               "usage":{"input_tokens":10,"output_tokens":10}}
        if "count_tokens" in self.path:
            data, mime = json.dumps({"input_tokens":10}), "application/json"
        elif not body.get("stream"):
            data, mime = json.dumps(msg), "application/json"
        else:
            events = [
                ("message_start", {"message": dict(msg, content=[], stop_reason=None)}),
                ("content_block_start", {"index":0,"content_block":dict(block,input={}) if use else {"type":"text","text":""}}),
                ("content_block_delta", {"index":0,"delta":{"type":"input_json_delta","partial_json":json.dumps(block["input"])} if use else {"type":"text_delta","text":"done"}}),
                ("content_block_stop", {"index":0}),
                ("message_delta", {"delta":{"stop_reason":msg["stop_reason"],"stop_sequence":None},"usage":{"output_tokens":10}}),
                ("message_stop", {}),
            ]
            data = "".join(f"event: {name}\ndata: {json.dumps(dict(item,type=name))}\n\n" for name,item in events)
            mime = "text/event-stream"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data.encode())))
        self.end_headers()
        self.wfile.write(data.encode())


async def claude(episode, url):
    from claude_agent_sdk import ClaudeAgentOptions, create_sdk_mcp_server, tool, query, ResultMessage

    @tool("career_check", "Check one candidate query or CV bullet", {"value":str})
    async def check(args):
        return {"content":[{"type":"text","text":episode.check(args["value"])}]}

    async def prompt():
        yield {"type":"user","message":{"role":"user","content":episode.prompt}}

    with tempfile.TemporaryDirectory() as directory:
        options = ClaudeAgentOptions(
            cwd=directory, setting_sources=[], tools=[], allowed_tools=["mcp__fixture__career_check"],
            mcp_servers={"fixture":create_sdk_mcp_server(name="fixture", tools=[check])},
            permission_mode="dontAsk", max_turns=5,
            env={"ANTHROPIC_BASE_URL":url,"ANTHROPIC_API_KEY":"synthetic-local-only",
                 "CLAUDE_CONFIG_DIR":directory, "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1",
                 "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS":"1", "ENABLE_TOOL_SEARCH":"false"})
        async for event in query(prompt=prompt(), options=options):
            if isinstance(event, ResultMessage) and event.is_error:
                raise RuntimeError(event.subtype)


async def deep(episode, url):
    from deepagents import create_deep_agent
    from langchain_anthropic import ChatAnthropic

    def career_check(value: str) -> str:
        """Check one candidate query or CV bullet."""
        return episode.check(value)

    model = ChatAnthropic(model="claude-sonnet-4-5", anthropic_api_url=url, api_key="synthetic-local-only",
                          max_retries=0, timeout=10)
    agent = create_deep_agent(model=model, tools=[career_check])
    await agent.ainvoke({"messages":[{"role":"user","content":episode.prompt}]}, {"recursion_limit":15})


async def evaluate():
    failed = False
    for case in CASES:
        for name in sys.argv[1:] or ["native"]:
            episode = Episode(case)
            start = time.monotonic()
            try:
                if name == "native":
                    await native(episode)
                else:
                    if any(os.getenv(key) for key in ("ANTHROPIC_API_KEY","CLAUDE_CODE_OAUTH_TOKEN","LANGSMITH_API_KEY")):
                        raise RuntimeError("requires credential-free test environment")
                    with ThreadingHTTPServer(("127.0.0.1",0),ScriptedMessages) as server:
                        server.episode = episode
                        threading.Thread(target=server.serve_forever, daemon=True).start()
                        try:
                            url = f"http://127.0.0.1:{server.server_port}"
                            await asyncio.wait_for({"claude":claude,"deep":deep}[name](episode,url), timeout=50)
                        finally:
                            server.shutdown()
                if episode.calls != episode.expected:
                    raise AssertionError("unexpected tool sequence")
                status = "pass"
            except Exception as error:
                failed = True
                status = f"{type(error).__name__}: {str(error)[:160]}"
            print(json.dumps(dict(case=case, runtime=name, status=status, calls=len(episode.calls),
                                  elapsed_ms=round(1000*(time.monotonic()-start)))), flush=True)
    return int(failed)


if __name__ == "__main__":
    sys.exit(asyncio.run(evaluate()))
