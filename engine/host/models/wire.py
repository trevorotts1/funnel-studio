"""The two model wire formats and one turn's transport for F99.

`complete_turn` sends one turn to one connection, in the wire format of its kind:
9router_style speaks chat completions; provider_style speaks messages.  The key
value is read from the caller's key reader at request time and never stored or
returned.  A rate limit or a cut-off answer is retried MAX_ATTEMPTS times in all.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from .records import (
    MAX_ATTEMPTS,
    WIRE_FORMAT_BY_KIND,
    InvalidInput,
    ModelRequestError,
    check_connection,
    check_line,
)

DEFAULT_INPUT_SCHEMA = {"type": "object", "properties": {}}
LEAST_ROOM = 4096  # every model in use allows an answer this long

# The names providers of the chat format give a model's thinking. An answer that asked for a tool goes back with it,
# or the provider may refuse the next request of that turn.
THINKING_FIELDS = ("reasoning_content", "reasoning", "reasoning_details")


class _RateLimited(Exception):
    pass


class _CutOff(Exception):
    pass


class _BadRequest(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """One request goes to the chosen address only; a redirect is reported, never followed."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _check_text(content: Any, field: str) -> str:
    if not isinstance(content, str):
        raise InvalidInput(f"{field} must be words")
    return content


def _check_user_content(content: Any) -> Any:
    if isinstance(content, str):
        return content
    if not isinstance(content, list) or not content:
        raise InvalidInput("a user message is words or a non-empty list of text and image parts")
    parts: List[Dict[str, Any]] = []
    for part in content:
        if not isinstance(part, dict) or part.get("type") not in ("text", "image"):
            raise InvalidInput("a user message part is text or an image")
        if part["type"] == "text":
            parts.append({"type": "text", "text": _check_text(part.get("text"), "a text part")})
        else:
            media = part.get("media_type")
            data = part.get("data")
            if not isinstance(media, str) or not media.startswith("image/"):
                raise InvalidInput("an image part needs a picture media type")
            if not isinstance(data, str) or not data:
                raise InvalidInput("an image part needs base64 picture data")
            parts.append({"type": "image", "media_type": media, "data": data})
    return parts


def _json_text(value: Any, field: str) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, sort_keys=True, separators=(",", ":"))
    except (TypeError, ValueError):
        raise InvalidInput(f"{field} must be words or plain JSON") from None


def _check_messages(messages: Any) -> List[Dict[str, Any]]:
    if not isinstance(messages, (list, tuple)) or not messages:
        raise InvalidInput("a turn needs at least one message")
    out: List[Dict[str, Any]] = []
    for message in messages:
        if not isinstance(message, dict):
            raise InvalidInput("a message is an object")
        role = message.get("role")
        if role not in ("system", "user", "assistant", "tool"):
            raise InvalidInput("a message role is system, user, assistant or tool")
        item: Dict[str, Any] = {"role": role}
        if role == "system":
            item["content"] = _check_text(message.get("content", ""), "a system message")
        elif role == "user":
            item["content"] = _check_user_content(message.get("content", ""))
        elif role == "assistant":
            item["content"] = _check_text(message.get("content", ""), "an assistant message")
            calls: List[Dict[str, Any]] = []
            raw_calls = message.get("tool_calls") or []
            if not isinstance(raw_calls, (list, tuple)):
                raise InvalidInput("assistant tool_calls is a list")
            for raw in raw_calls:
                if not isinstance(raw, dict):
                    raise InvalidInput("a tool call is an object")
                call_id = raw.get("id")
                name = raw.get("name")
                arguments = raw.get("arguments", {})
                if not isinstance(call_id, str) or not isinstance(name, str) or not name.strip():
                    raise InvalidInput("a tool call needs an id and a name")
                if not isinstance(arguments, dict):
                    raise InvalidInput("a tool call's arguments are an object")
                calls.append({"id": call_id, "name": name, "arguments": arguments})
            if calls:
                item["tool_calls"] = calls
            if isinstance(message.get("thinking"), dict):
                item["thinking"] = message["thinking"]
        else:
            call_id = message.get("tool_call_id")
            if not isinstance(call_id, str) or not call_id:
                raise InvalidInput("a tool result needs tool_call_id")
            item["tool_call_id"] = call_id
            item["content"] = _json_text(message.get("content", ""), "a tool result")
        out.append(item)
    return out


def _check_tools(tools: Any) -> List[Dict[str, Any]]:
    if not isinstance(tools, (list, tuple)):
        raise InvalidInput("tools is a list")
    out: List[Dict[str, Any]] = []
    for tool in tools:
        if not isinstance(tool, dict):
            raise InvalidInput("a tool is an object")
        name = tool.get("name")
        if not isinstance(name, str) or not name.strip() or len(name) > 128:
            raise InvalidInput("a tool needs a name")
        description = tool.get("description", "")
        if not isinstance(description, str):
            raise InvalidInput("a tool description is words")
        schema = tool.get("input_schema", DEFAULT_INPUT_SCHEMA)
        if not isinstance(schema, dict):
            raise InvalidInput("a tool input_schema is an object")
        out.append({"name": name, "description": description, "input_schema": schema})
    return out


def check_turn_input(messages: Any, tools: Any = ()) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Validate one turn's messages and tools without sending anything."""
    return _check_messages(messages), _check_tools(tools or ())


def _endpoint(address: str, suffix: str) -> str:
    base = address.rstrip("/")
    return base if base.endswith(suffix) else base + suffix


def _text_of(content: Any) -> str:
    if isinstance(content, str):
        return content
    return "\n".join(part["text"] for part in content if part["type"] == "text")


# ---- chat completions (9router_style) -------------------------------------------------------------
def _openai_chat_user_content(content: Any) -> Any:
    if isinstance(content, str):
        return content
    if all(part["type"] == "text" for part in content):
        return "\n".join(part["text"] for part in content)
    blocks: List[Dict[str, Any]] = []
    for part in content:
        if part["type"] == "text":
            blocks.append({"type": "text", "text": part["text"]})
        else:
            blocks.append({
                "type": "image_url",
                "image_url": {"url": f"data:{part['media_type']};base64,{part['data']}"},
            })
    return blocks


def _build_openai_chat(
    model: str, messages: Sequence[Mapping[str, Any]], tools: Sequence[Mapping[str, Any]], max_tokens: int
) -> Dict[str, Any]:
    out_messages: List[Dict[str, Any]] = []
    for message in messages:
        role = message["role"]
        if role == "system":
            out_messages.append({"role": "system", "content": _text_of(message["content"])})
        elif role == "user":
            out_messages.append({"role": "user", "content": _openai_chat_user_content(message["content"])})
        elif role == "assistant":
            item: Dict[str, Any] = {"role": "assistant", "content": message["content"]}
            calls = message.get("tool_calls") or []
            if calls:
                if item["content"] == "":
                    item["content"] = None
                item["tool_calls"] = [
                    {
                        "id": call["id"],
                        "type": "function",
                        "function": {
                            "name": call["name"],
                            "arguments": json.dumps(call["arguments"], sort_keys=True, separators=(",", ":")),
                        },
                    }
                    for call in calls
                ]
            item.update((message.get("thinking") or {}).get("said", {}))
            out_messages.append(item)
        else:
            out_messages.append({
                "role": "tool",
                "tool_call_id": message["tool_call_id"],
                "content": _text_of(message["content"]),
            })
    body: Dict[str, Any] = {"model": model, "messages": out_messages, "max_tokens": max_tokens}
    if tools:
        body["tools"] = [
            {
                "type": "function",
                "function": {
                    "name": tool["name"],
                    "description": tool["description"],
                    "parameters": tool["input_schema"],
                },
            }
            for tool in tools
        ]
    return body


def _parse_openai_chat(payload: Any) -> Dict[str, Any]:
    if not isinstance(payload, dict) or not isinstance(payload.get("choices"), list) or not payload["choices"]:
        raise ModelRequestError("bad_response", "The connection answered without a choice.")
    choice = payload["choices"][0]
    if not isinstance(choice, dict):
        raise ModelRequestError("bad_response", "The connection answered without a choice.")
    if choice.get("finish_reason") == "length":
        raise _CutOff()
    message = choice.get("message")
    if not isinstance(message, dict):
        raise ModelRequestError("bad_response", "The connection answered without a message.")
    text = message.get("content")
    if text is None:
        text = ""
    if not isinstance(text, str):
        raise ModelRequestError("bad_response", "The connection answered with words this reader does not know.")
    calls: List[Dict[str, Any]] = []
    for raw in message.get("tool_calls") or []:
        if not isinstance(raw, dict):
            raise ModelRequestError("bad_response", "The connection sent a tool call this reader does not know.")
        function = raw.get("function")
        if not isinstance(function, dict) or not isinstance(function.get("name"), str) or not function["name"]:
            raise ModelRequestError("bad_response", "The connection sent a tool call with no name.")
        arguments = function.get("arguments", "{}")
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments) if arguments.strip() else {}
            except json.JSONDecodeError:
                raise ModelRequestError("bad_response", "The connection sent tool arguments that were not JSON.") from None
        if not isinstance(arguments, dict):
            raise ModelRequestError("bad_response", "The connection sent tool arguments that were not an object.")
        calls.append({
            "id": raw.get("id") if isinstance(raw.get("id"), str) else "",
            "name": function["name"],
            "arguments": arguments,
        })
    turn = {
        "text": text,
        "tool_calls": calls,
        "stop_reason": "tool_use" if (calls or choice.get("finish_reason") == "tool_calls") else "end_turn",
    }
    said = {field: message[field] for field in THINKING_FIELDS if message.get(field) is not None}
    if calls and said:
        turn["thinking"] = {"said": said}
    return turn


# ---- messages (provider_style) --------------------------------------------------------------------
def _anthropic_user_content(content: Any) -> Any:
    if isinstance(content, str):
        return content
    blocks: List[Dict[str, Any]] = []
    for part in content:
        if part["type"] == "text":
            blocks.append({"type": "text", "text": part["text"]})
        else:
            blocks.append({
                "type": "image",
                "source": {"type": "base64", "media_type": part["media_type"], "data": part["data"]},
            })
    return blocks


def _build_anthropic_messages(
    model: str, messages: Sequence[Mapping[str, Any]], tools: Sequence[Mapping[str, Any]], max_tokens: int
) -> Dict[str, Any]:
    systems: List[str] = []
    out_messages: List[Dict[str, Any]] = []
    for message in messages:
        role = message["role"]
        if role == "system":
            systems.append(_text_of(message["content"]))
        elif role == "user":
            out_messages.append({"role": "user", "content": _anthropic_user_content(message["content"])})
        elif role == "assistant" and message.get("thinking"):
            out_messages.append({"role": "assistant", "content": message["thinking"]["said"]})
        elif role == "assistant":
            blocks: List[Dict[str, Any]] = []
            if message["content"]:
                blocks.append({"type": "text", "text": message["content"]})
            for call in message.get("tool_calls") or []:
                blocks.append({"type": "tool_use", "id": call["id"], "name": call["name"], "input": call["arguments"]})
            if not blocks:
                blocks.append({"type": "text", "text": ""})
            out_messages.append({"role": "assistant", "content": blocks})
        else:
            result_block = {"type": "tool_result", "tool_use_id": message["tool_call_id"], "content": _text_of(message["content"])}
            if out_messages and out_messages[-1]["role"] == "user":
                previous = out_messages[-1]
                if isinstance(previous["content"], str):
                    previous["content"] = [{"type": "text", "text": previous["content"]}, result_block]
                else:
                    previous["content"].append(result_block)
            else:
                out_messages.append({"role": "user", "content": [result_block]})
    body: Dict[str, Any] = {"model": model, "max_tokens": max_tokens, "messages": out_messages}
    if systems:
        body["system"] = "\n\n".join(systems)
    if tools:
        body["tools"] = [
            {"name": tool["name"], "description": tool["description"], "input_schema": tool["input_schema"]}
            for tool in tools
        ]
    return body


def _parse_anthropic_messages(payload: Any) -> Dict[str, Any]:
    if not isinstance(payload, dict):
        raise ModelRequestError("bad_response", "The connection answered with something this reader does not know.")
    if payload.get("stop_reason") == "max_tokens":
        raise _CutOff()
    content = payload.get("content")
    if not isinstance(content, list):
        raise ModelRequestError("bad_response", "The connection answered without content.")
    texts: List[str] = []
    calls: List[Dict[str, Any]] = []
    for block in content:
        if not isinstance(block, dict):
            raise ModelRequestError("bad_response", "The connection sent a content part this reader does not know.")
        kind = block.get("type")
        if kind == "text" and isinstance(block.get("text"), str):
            texts.append(block["text"])
        elif kind == "tool_use":
            name = block.get("name")
            inputs = block.get("input", {})
            if not isinstance(name, str) or not name or not isinstance(inputs, dict):
                raise ModelRequestError("bad_response", "The connection sent a tool call this reader does not know.")
            calls.append({
                "id": block.get("id") if isinstance(block.get("id"), str) else "",
                "name": name,
                "arguments": inputs,
            })
    turn = {
        "text": "".join(texts),
        "tool_calls": calls,
        "stop_reason": "tool_use" if (calls or payload.get("stop_reason") == "tool_use") else "end_turn",
    }
    if calls and all(call["id"] for call in calls) and any(block.get("type") not in ("text", "tool_use") for block in content):
        turn["thinking"] = {"said": content}  # the provider wants its whole answer back, each part unchanged and in its place
    return turn


# ---- transport ------------------------------------------------------------------------------------
def _headers_for(wire_format: str, connection: Mapping[str, Any], secret_reader: Optional[Callable[[str], Any]]) -> Dict[str, str]:
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    if wire_format == "anthropic_messages":
        headers["anthropic-version"] = "2023-06-01"
    key_name = connection["key_name"]
    if key_name is None:
        return headers
    if secret_reader is None:
        raise ModelRequestError("no_key", f"No key reader is set for the key {key_name}.")
    try:
        value = secret_reader(key_name)
    except Exception:
        raise ModelRequestError("no_key", f"The key named {key_name} could not be read.") from None
    if not isinstance(value, str) or not value:
        raise ModelRequestError("no_key", f"No key is stored under {key_name}.")
    if wire_format == "openai_chat":
        headers["Authorization"] = f"Bearer {value}"
    else:
        headers["x-api-key"] = value
    return headers


def _post_json(url: str, headers: Mapping[str, str], body: Mapping[str, Any], timeout: float) -> Any:
    try:
        data = json.dumps(body).encode("utf-8")
    except (TypeError, ValueError):
        raise InvalidInput("the turn could not be written as JSON") from None
    request = urllib.request.Request(url, data=data, headers=dict(headers), method="POST")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(request, timeout=timeout) as response:
            raw = response.read()
    except urllib.error.HTTPError as exc:
        exc.close()
        if exc.code == 429:
            raise _RateLimited() from None
        if exc.code == 400:
            raise _BadRequest() from None
        raise ModelRequestError("http_error", f"The connection answered with HTTP {exc.code}.") from None
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        raise ModelRequestError("unreachable", "The connection could not be reached.") from None
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ModelRequestError("bad_response", "The connection answered with something that was not JSON.") from None


def complete_turn(
    connection: Mapping[str, Any],
    model: str,
    messages: Any,
    tools: Any = (),
    *,
    secret_reader: Optional[Callable[[str], Any]] = None,
    sleep: Optional[Callable[[float], Any]] = None,
    timeout: float = 30,
    max_tokens: int = 1024,
) -> Dict[str, Any]:
    """Send one turn to one connection and return its words and tool calls.

    The caller supplies the connection record and the model name chosen for the
    role.  A rate limit or a cut-off answer is retried until MAX_ATTEMPTS attempts
    in all have been made; then ModelRequestError says why in plain words.
    A model that allows a shorter answer than `max_tokens` refuses the request with
    HTTP 400, so that request is sent again with half the room, down to LEAST_ROOM.
    An answer with tool calls may carry `thinking`: give it back unchanged on that
    assistant message; it is never shown and never logged.
    """
    conn = check_connection(dict(connection))
    model = check_line(model, "model")
    checked_messages, checked_tools = check_turn_input(messages, tools)
    if not isinstance(max_tokens, int) or isinstance(max_tokens, bool) or max_tokens < 1:
        raise InvalidInput("max_tokens is a positive whole number")
    wire_format = WIRE_FORMAT_BY_KIND[conn["kind"]]
    if wire_format == "openai_chat":
        url = _endpoint(conn["address"], "/chat/completions")
    else:
        url = _endpoint(conn["address"], "/messages")
    pause = sleep if sleep is not None else time.sleep
    route = [conn["connection_id"], wire_format]
    for message in checked_messages:  # thinking goes back only to the connection that gave it
        if message.get("thinking") and message["thinking"].get("route") != route:
            del message["thinking"]

    for attempt in range(1, MAX_ATTEMPTS + 1):
        try:
            headers = _headers_for(wire_format, conn, secret_reader)
            build = _build_openai_chat if wire_format == "openai_chat" else _build_anthropic_messages
            while True:
                try:
                    payload = _post_json(url, headers, build(model, checked_messages, checked_tools, max_tokens), timeout)
                    break
                except _BadRequest:
                    if max_tokens <= LEAST_ROOM:
                        raise ModelRequestError("http_error", "The connection answered with HTTP 400.") from None
                    max_tokens = max(LEAST_ROOM, max_tokens // 2)
            turn = _parse_openai_chat(payload) if wire_format == "openai_chat" else _parse_anthropic_messages(payload)
            turn.update(
                connection_id=conn["connection_id"],
                model=model,
                wire_format=wire_format,
                attempts=attempt,
            )
            if "thinking" in turn:
                turn["thinking"]["route"] = route
            return turn
        except ModelRequestError as exc:
            exc.attempts = attempt
            raise
        except _RateLimited:
            if attempt == MAX_ATTEMPTS:
                raise ModelRequestError(
                    "rate_limited",
                    f"The connection is rate limited after {MAX_ATTEMPTS} tries.",
                    attempts=attempt,
                ) from None
            pause(1)
        except _CutOff:
            if attempt == MAX_ATTEMPTS:
                raise ModelRequestError(
                    "cut_off",
                    f"The model answer was cut off after {MAX_ATTEMPTS} tries.",
                    attempts=attempt,
                ) from None
            pause(1)
    raise ModelRequestError("unreachable", "The connection gave no answer.")
