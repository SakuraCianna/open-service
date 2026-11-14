"""Managed Gradio translations without changing input values or callback IDs."""

from collections import OrderedDict
import hashlib
import importlib.metadata
from functools import wraps
import inspect
import json
from pathlib import Path
import sys
import threading


ROOT = Path(__file__).resolve().parent
LANGUAGE_NAMES = {"en": "en_US", "zh-CN": "zh_CN"}
ASSET = "i18n-DhLovEFo.js"
ASSET_HASH = "643e2db13a8b028508278d214314b5e68d417d57535c6b552d73b3b9157f8fd8"
SETTINGS_ASSET = "Settings-B_MwYVmo.js"
SETTINGS_HASH = "57a92c2852264afb8e50d00f249f50d547dd31c5cd5ebb959180ecec6115b405"
_LOCK = threading.RLock()
_SESSIONS = OrderedDict()
_RESOURCES = {"en": {}, "zh-CN": {}}
_CATALOG = {}
for _locale, _name in LANGUAGE_NAMES.items():
    _CATALOG[_locale] = json.loads((ROOT / "languages" / f"{_name}.json").read_text(encoding="utf-8"))
_EXTRA_PATH = ROOT / "managed.json"
if _EXTRA_PATH.is_file():
    _EXTRA = json.loads(_EXTRA_PATH.read_text(encoding="utf-8"))
    _CATALOG["en"].update({key: key for key in _EXTRA})
    _CATALOG["zh-CN"].update(_EXTRA)
_REVERSE = {value: key for locale in _CATALOG.values() for key, value in locale.items()}
_MISSING = set()
STATIC_CHOICE_LABELS = {"Audio cleanup", "Audio cutting", "Normalization mode", "Embedder Model", "Index Algorithm", "Mode", "Correction mode"}


def normalized_locale(value):
    return value if isinstance(value, str) and value in LANGUAGE_NAMES else None


def _request():
    context = sys.modules.get("gradio.context")
    if context is None:
        return None
    return context.LocalContext.request.get(None)


def _header_locale(request):
    if request is None:
        return "zh-CN"
    headers = getattr(request, "headers", {}) or {}
    return normalized_locale(headers.get("x-open-service-locale")) or "zh-CN"


def _session(request, create=False):
    key = getattr(request, "session_hash", None)
    if not key:
        return None
    with _LOCK:
        entry = _SESSIONS.get(key)
        if entry is None and create:
            entry = {"locale": _header_locale(request), "messages": {}, "choices": {}}
            _SESSIONS[key] = entry
        if entry is not None:
            _SESSIONS.move_to_end(key)
        while len(_SESSIONS) > 256:
            _SESSIONS.popitem(last=False)
        return entry


def request_locale(request=None):
    request = request or _request()
    session = _session(request)
    return session["locale"] if session is not None else _header_locale(request)


def has_request():
    return _request() is not None


def translate(key, locale):
    key = _REVERSE.get(key, key)
    if key not in _CATALOG["zh-CN"]:
        _MISSING.add(key)
    return _CATALOG[locale].get(key, _CATALOG["en"].get(key, key))


class Message(str):
    """A normal backend string retaining its translation arguments for refresh."""
    def __new__(cls, key, args=(), kwargs=None, locale=None):
        key = _REVERSE.get(key, key)
        kwargs = kwargs or {}
        value = translate(key, locale or request_locale())
        if args or kwargs:
            value = value.format(*args, **kwargs)
        result = super().__new__(cls, value)
        result.key = key
        result.args = args
        result.kwargs = kwargs
        return result

    def format(self, *args, **kwargs):
        return Message(self.key, args, kwargs)

    def translated(self, locale):
        return Message(self.key, self.args, self.kwargs, locale=locale)


def message(key, *args, **kwargs):
    return Message(key, args, kwargs)


def status_message(key, *, fallback=None, **params):
    if has_request():
        return message(key, **params)
    return (fallback or key).format(**params)


def _icu_literal(value):
    return value.replace("'", "''").replace("{", "'{'").replace("}", "'}'")


def _register(key, english, chinese):
    from gradio.i18n import I18nData
    identifier = "open_service_" + hashlib.sha256(key.encode("utf-8")).hexdigest()[:20]
    _RESOURCES["en"][identifier] = _icu_literal(english)
    _RESOURCES["zh-CN"][identifier] = _icu_literal(chinese)
    return str(I18nData(identifier))


def ui(value, *, required=True):
    if not isinstance(value, str) or not value or value.startswith("__i18n__"):
        return value
    key = _REVERSE.get(value, value)
    if not required and key not in _CATALOG["en"]:
        return value
    english = translate(key, "en")
    chinese = translate(key, "zh-CN")
    if required and key not in _CATALOG["zh-CN"]:
        _MISSING.add(key)
    return _register(key, english, chinese)


def html_value(builder):
    english = builder(lambda key: translate(key, "en"))
    chinese = builder(lambda key: translate(key, "zh-CN"))
    return _register("html:" + english, english, chinese)


def validate_assets():
    import gradio
    if importlib.metadata.version("gradio") != "6.20.0":
        raise RuntimeError("Managed language switching requires Gradio 6.20.0")
    assets = Path(gradio.__file__).resolve().parent / "templates/frontend/assets"
    from assets.i18n.patch_gradio import PATCHES, verified_source
    for name in PATCHES:
        verified_source((assets / name).read_bytes(), name)
    if hashlib.sha256((assets / SETTINGS_ASSET).read_bytes()).hexdigest() != SETTINGS_HASH:
        raise RuntimeError("Gradio language assets changed; verify the managed locale bridge before building")
    settings = (assets / SETTINGS_ASSET).read_text(encoding="utf-8")
    if ASSET not in settings or "Q as " not in settings:
        raise RuntimeError("Gradio's Settings no longer uses the verified locale function")


def translations():
    import gradio as gr
    return gr.I18n(**_RESOURCES)


def javascript():
    source = (ROOT / "managed.js").read_text(encoding="utf-8").replace("__CANONICAL_I18N_ASSET__", ASSET)
    return "(" + source + ")();"


def _capture_outputs(result, outputs):
    if not outputs:
        return result
    entry = _session(_request(), create=True)
    if entry is None:
        return result
    values = list(result) if len(outputs) != 1 and isinstance(result, (tuple, list)) else [result]
    changed = False
    for index, (block, value) in enumerate(zip(outputs, values)):
        if isinstance(value, gr_block_class()) and block.get_block_class() == "button":
            arguments = value.constructor_args
            if "value" not in arguments:
                continue
            if isinstance(arguments["value"], Message):
                value = {**arguments, "__type__": "update"}
            else:
                with _LOCK:
                    entry["messages"].pop(block._id, None)
                continue
        is_update = isinstance(value, dict) and value.get("__type__") == "update"
        if is_update and "choices" in value and getattr(block, "_open_service_static_choices", False):
            with _LOCK:
                entry["choices"][block._id] = [(item[0], item[1]) if isinstance(item, (tuple, list)) else (str(item), item) for item in value["choices"]]
        if is_update and "value" not in value:
            continue
        message_value = value.get("value") if is_update else value
        if isinstance(message_value, Message):
            with _LOCK:
                entry["messages"][block._id] = message_value
            translated = str(message_value.translated(entry["locale"]))
            values[index] = {**value, "value": translated} if is_update else translated
            changed = True
        else:
            with _LOCK:
                entry["messages"].pop(block._id, None)
    if not changed:
        return result
    if len(outputs) == 1:
        return values[0]
    return tuple(values) if isinstance(result, tuple) else values


def gr_block_class():
    from gradio.blocks import Block
    return Block


def _capture_callback(function):
    original = function.fn
    if original is None:
        return
    if inspect.isasyncgenfunction(original):
        @wraps(original)
        async def capture(*args, **kwargs):
            iterator = original(*args, **kwargs)
            try:
                async for result in iterator:
                    yield _capture_outputs(result, function.outputs)
            finally:
                await iterator.aclose()
    elif inspect.isgeneratorfunction(original):
        @wraps(original)
        def capture(*args, **kwargs):
            iterator = original(*args, **kwargs)
            try:
                for result in iterator:
                    yield _capture_outputs(result, function.outputs)
            finally:
                iterator.close()
    elif inspect.iscoroutinefunction(original):
        @wraps(original)
        async def capture(*args, **kwargs):
            return _capture_outputs(await original(*args, **kwargs), function.outputs)
    else:
        @wraps(original)
        def capture(*args, **kwargs):
            return _capture_outputs(original(*args, **kwargs), function.outputs)
    function.fn = capture


def localize_blocks(app):
    """Translate known component display properties; never translate input data."""
    import gradio as gr
    choices = []
    messages = []
    for component in list(app.blocks.values()):
        kind = component.get_block_class()
        original_label = getattr(component, "label", None)
        for name in ("label", "info", "placeholder", "description", "title"):
            if hasattr(component, name):
                value = getattr(component, name)
                if isinstance(value, str):
                    setattr(component, name, ui(value))
        if kind in ("button", "markdown", "html") and isinstance(getattr(component, "value", None), str):
            component.value = ui(component.value, required=kind != "html")
        component_choices = getattr(component, "choices", None)
        if kind in ("dropdown", "radio", "checkboxgroup") and component_choices and _REVERSE.get(original_label, original_label) in STATIC_CHOICE_LABELS:
            original = list(component_choices)
            if any(isinstance(label, str) and _REVERSE.get(label, label) in _CATALOG["en"] for label, _ in original):
                choices.append((component, original))
                component._open_service_static_choices = True
        if kind in ("textbox", "markdown", "button") and (
            kind != "textbox" or getattr(component, "interactive", None) is False
        ) and getattr(component, "elem_id", None) != "applio-terminal":
            messages.append(component)
    # Gradio resets LocalContext before postprocessing; capture in the callback
    # while its request and session are still available.
    for function in app.fns.values():
        _capture_callback(function)
    with app:
        language = gr.Textbox(value="", visible="hidden", elem_id="open-service-locale-input")
        refresh = gr.Button("", visible="hidden", elem_id="open-service-locale-refresh")
        ack = gr.Markdown(value="", visible="hidden", elem_id="open-service-locale-ack")
        def refresh_locale(selected, request: gr.Request):
            revision = None
            if isinstance(selected, str) and selected.startswith("{"):
                try:
                    selected_data = json.loads(selected)
                    selected = selected_data.get("locale")
                    revision = selected_data.get("revision")
                except (ValueError, AttributeError):
                    selected = None
            locale = normalized_locale(selected) or _header_locale(request)
            entry = _session(request, create=True)
            if entry is not None:
                with _LOCK:
                    if isinstance(revision, int) and revision < entry.get("revision", -1):
                        return [gr.skip() for _ in range(len(choices) + len(messages) + 1)]
                    if isinstance(revision, int):
                        entry["revision"] = revision
                    entry["locale"] = locale
                    saved = dict(entry["messages"])
                    current_choices = dict(entry["choices"])
            else:
                saved = {}
                current_choices = {}
            updates = [gr.update(choices=[(translate(label, locale) if _REVERSE.get(label, label) in _CATALOG["en"] else label, value) for label, value in current_choices.get(block._id, original)]) for block, original in choices]
            updates += [str(saved[block._id].translated(locale)) if block._id in saved else gr.skip() for block in messages]
            return [*updates, locale]
        refresh.click(refresh_locale, inputs=language,
                      outputs=[*[block for block, _ in choices], *messages, ack],
                      queue=False, trigger_mode="always_last", show_progress="hidden", api_name="open_service_locale")
    return {"missing": sorted(_MISSING), "choices": len(choices), "messages": len(messages)}
