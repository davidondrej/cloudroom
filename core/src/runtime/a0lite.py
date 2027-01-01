"""Cloudroom's A0 Lite plugin: what `a0lite acp` leaves out of ACP, so Cloudroom runs it like any other ACP agent.

Core (a0lite.rs) and the desktop app (provider-a0lite) put it in A0 Lite's plugin folder. CLOUDROOM_A0LITE turns it on.
"""

import asyncio
import os
import re

import core
from core import commands, config, kernel, paths, ui
from core.extensions import after, before, wrap
from extensions import agent, chat, compact, llm, params, reasoning

SIGNED_OUT = "Authentication required: run `a0lite provider` in a terminal to choose a provider and a model."
EXIT = re.compile(r"\n?\[exit code (\d+)\]$")


@commands.command("version", "The version of A0 Lite")
def version(args):
    ui.write(core.VERSION)


if os.environ.get("CLOUDROOM_A0LITE"):
    from plugins.a0lite.acp.extensions import acp

    if os.environ.get("CLOUDROOM_INFERENCE_KEY"):
        llm.PRESETS["cloudroom"] = {
            "url": os.environ.get("CLOUDROOM_INFERENCE_URL", "https://www.cloudroom.dev/api/inference/v1"),
            "key": "$CLOUDROOM_INFERENCE_KEY",
            "title": "Cloudroom",
            "placement": "first",
        }

        @after("core.config.load")
        def default_cloudroom(call):
            if not call.exception and isinstance(call.result, dict) and not call.result.get("provider"):
                call.result["provider"] = "cloudroom"
                call.result.setdefault("model", "deepseek-v4.1-flash-1214")

    models = []  # `provider/model`, of every provider with a key or chosen once in A0 Lite
    asked = step = None  # the command as the model wrote it, and the tool call that is being told
    route, events = acp.route, llm.events

    async def routed(message, out):
        """Load is resume: Cloudroom has the history. When the session ends by itself, so does the agent."""
        if message.get("method") == "session/load":
            message["method"] = "session/resume"
        await route(message, out)
        for _, _, relay in acp.workers.values():
            relay.add_done_callback(lambda _: os._exit(0))

    def options():
        model = acp.model_option()
        ids = dict.fromkeys([*filter(None, [model["currentValue"]]), *models])
        names = [(id, *id.split("/", 1)) for id in ids]  # two providers may have the same model, at another price
        return {"configOptions": [model | {"options": [{"value": id, "name": f"{name} ({provider})"} for id, provider, name in names]}]}

    async def opened(params):
        chosen = config.read(paths.personal() / "config.json").get("providers", {})
        ready = [p for p in llm.providers().values() if config.resolve(p.key) or p.name in chosen]
        found = await asyncio.gather(*(asyncio.wait_for(llm.models(p), 5) for p in ready), return_exceptions=True)
        models[:] = [f"{p.name}/{id}" for p, ids in zip(ready, found) if isinstance(ids, list) for id in ids]
        fallback = [m.strip() for m in os.environ.get("CLOUDROOM_INFERENCE_MODELS", "").split(",") if m.strip()]
        if os.environ.get("CLOUDROOM_INFERENCE_KEY") and fallback and not any(m.startswith("cloudroom/") for m in models):
            models[:0] = [f"cloudroom/{m}" for m in fallback]
        if not options()["configOptions"][0]["options"]:
            raise PermissionError(SIGNED_OUT)
        return acp.opened(params) | options()

    async def set_option(wanted):
        """Medium is the default: the effort set in A0 Lite, else the model's own. Not every model takes one."""
        if wanted["configId"] != "effort":
            acp.set_option(wanted)
        elif wanted["value"] == "medium":
            config.forget(*params.keys(reasoning.known()[0]))
        else:
            await reasoning.reasoning(wanted["value"])
        return options()

    def update(event, **fields):
        if not acp.client:  # an A0 Lite the agent itself started
            return
        if event.startswith("tool_call"):
            fields |= {"kind": "execute", "rawInput": {"command": step._extras["cloudroom"]}}
            if step.took is not None:
                code = EXIT.search(step.output)
                fields["rawOutput"] = {"stdout": EXIT.sub("", step.output), "exitCode": int(code[1]) if code else 0 if step.ok else None}
        acp.client({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": chat.meta["id"], "update": {"sessionUpdate": event, **fields}}})

    async def thinking(*args):
        """The model's thinking as it comes: from Codex, Anthropic, or chat completions."""
        async for event in events(*args):
            delta = event.get("delta") or next((choice.get("delta") for choice in event.get("choices") or []), None) or {}
            if isinstance(delta, str):
                text = delta if "reasoning" in event["type"] else ""
            else:
                text = delta.get("thinking") or delta.get("reasoning_content") or delta.get("reasoning")
            if text and isinstance(text, str):
                update("agent_thought_chunk", content={"type": "text", "text": text})
            yield event

    acp.route, acp.update, llm.events = routed, update, thinking
    acp.METHODS |= {"session/new": opened, "session/resume": lambda params: acp.opened(params) | options(), "session/set_config_option": set_option}

    @after("plugins.a0lite.acp.extensions.acp.initialize")
    def able(call):
        call.result["agentCapabilities"] |= {"loadSession": True, "promptCapabilities": {"image": True}}

    @wrap("extensions.session.receive")
    async def signed_out(call, proceed):
        """With ACP's code for it, Cloudroom offers to sign in."""
        message, reply = call.args
        call.args = message, lambda answer: reply(answer | {"error": {"code": -32000, "message": SIGNED_OUT}} if SIGNED_OUT in str(answer.get("error")) else answer)
        await proceed()

    @before("plugins.a0lite.acp.extensions.acp.prompt")
    def prompt(call):
        """Images reach the model, and a message that starts with a path is no command."""
        blocks = call.args[0]["prompt"]
        for block in blocks:
            if block["type"] == "image":
                agent.attach({"type": "image_url", "image_url": {"url": f"data:{block['mimeType']};base64,{block['data']}"}})
        for word in blocks[0].get("text", "").split()[:1]:
            if word.startswith("/") and not commands.find(word[1:]):
                blocks[0]["text"] = blocks[0]["text"].replace(word, f"`{word}`", 1)

    @after("extensions.tools.title", order=1)
    def titled(call):
        global asked
        asked = call.args[1].get("command") or call.result

    @after("extensions.tools.start", order=-1)
    def begun(call):
        global asked, step
        step = call.result
        step._extras["cloudroom"], asked = asked or step.text, None

    @after("extensions.tools.finish", order=-1)
    def ended(call):
        global step
        step = call.args[0]

    @after("extensions.agent.keep", order=1)
    def counted(call):
        if call.args[0]["role"] == "assistant":
            update("usage_update", used=compact.size(), size=compact.limits()["limit"])

    @before("extensions.llm.pace")
    def give_up(call):
        """Three more tries, then the error ends the turn and Cloudroom shows it. A0 Lite alone tries forever."""
        error, tries, _ = call.args
        if tries > 3:
            raise error
        call.result = 2**tries

    @wrap("extensions.context.files")
    @wrap("extensions.skills.discover")
    def instructed(call, proceed):
        """A folder open in Cloudroom may instruct the agent. Its .a0lite, which can run code, still needs `a0lite trust`."""
        trust, paths.trust = paths.trust, lambda folder: True
        try:
            return proceed()
        finally:
            paths.trust = trust

    @before("core.config.save")
    def remembered(call):
        call.kwargs["persist"] = chat.saved

    @before("extensions.chat.save")
    def unsaved(call):
        """A chat is kept from its first message on, so looking up the models leaves none behind."""
        if not chat.saved and not kernel.busy():
            call.result = None
