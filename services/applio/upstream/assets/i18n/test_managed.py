import inspect
import types
import unittest
from unittest import mock

import gradio as gr
from gradio.context import LocalContext
from assets.i18n import managed


class ManagedLocaleTests(unittest.TestCase):
    def setUp(self):
        managed._SESSIONS.clear()
        self.token = LocalContext.request.set(gr.Request(headers={"x-open-service-locale": "en"}, session_hash="one"))
        self.addCleanup(LocalContext.request.reset, self.token)

    def test_pinned_assets_and_complete_language_catalog(self):
        managed.validate_assets()
        self.assertEqual(set(managed._CATALOG["en"]) - set(managed._CATALOG["zh-CN"]), set())

    def test_framework_patch_roundtrips_and_rejects_unknown_assets(self):
        from pathlib import Path
        from assets.i18n.patch_gradio import PATCHES, verified_source
        assets = Path(gr.__file__).resolve().parent / "templates/frontend/assets"
        for name in PATCHES:
            data = (assets / name).read_bytes()
            patched, _ = verified_source(data, name)
            self.assertTrue(verified_source(patched.encode(), name)[1])
            with self.assertRaises(RuntimeError):
                verified_source(data + b"unknown modification", name)

    def test_sessions_do_not_share_their_language(self):
        first = managed._session(managed._request(), create=True)
        first["locale"] = "zh-CN"
        self.assertEqual(str(managed.message("Separate")), "开始分离")
        second = gr.Request(headers={"x-open-service-locale": "en"}, session_hash="two")
        self.assertEqual(managed.request_locale(second), "en")
        self.assertEqual(managed.request_locale(gr.Request(headers={"x-open-service-locale": "invalid"})), "zh-CN")

    def test_formatted_backend_messages_are_plain_strings_and_refreshable(self):
        value = managed.message("Separating {completed}/{total}").format(completed=2, total=8)
        self.assertIsInstance(value, str)
        self.assertEqual(value, "Separating 2/8")
        self.assertEqual(value.translated("zh-CN"), "正在分离 2/8")
        self.assertEqual(managed.message("{} saved in {}").format("a.wav", "audios").translated("en"), "a.wav saved in audios")

    def test_no_outputs_and_plain_callback_results_are_unchanged(self):
        self.assertIsNone(managed._capture_outputs(None, []))
        marker = object()
        self.assertIs(managed._capture_outputs(marker, [gr.Textbox()]), marker)
        self.assertEqual(managed._capture_outputs("Separate", [gr.Textbox(interactive=True)]), "Separate")

    def test_button_value_replacement_clears_its_cached_message(self):
        button = gr.Button()
        managed._capture_outputs(managed.message("Cancelled"), [button])
        managed._capture_outputs(gr.Button(variant="primary"), [button])
        self.assertIn(button._id, managed._session(managed._request())["messages"])
        managed._capture_outputs(gr.Button(value="Record Screen"), [button])
        self.assertNotIn(button._id, managed._session(managed._request())["messages"])

    def test_dynamic_model_choices_are_never_replaced_by_language_refresh(self):
        with gr.Blocks() as app:
            model = gr.Dropdown(label="Voice Model", choices=[("Auto", "old-model")], value="old-model")
        report = managed.localize_blocks(app)
        self.assertEqual(report["choices"], 0)
        update = gr.update(choices=[("new", "new-model")], value="new-model")
        self.assertIs(managed._capture_outputs(update, [model]), update)
        refresh = next(function for function in app.fns.values() if function.api_name == "open_service_locale")
        self.assertNotIn("old-model", str(refresh.fn("en", managed._request())))

    def test_latest_static_choices_and_locale_revision_win(self):
        with gr.Blocks() as app:
            profile = gr.Radio(label="Mode", choices=[("Quality", "quality")], value="quality")
        managed.localize_blocks(app)
        managed._capture_outputs(gr.update(choices=[("Low memory", "low_memory")]), [profile])
        refresh = next(function for function in app.fns.values() if function.api_name == "open_service_locale")
        updates = refresh.fn('{"locale":"en","revision":2}', managed._request())
        self.assertEqual(updates[0]["choices"], [("Low memory", "low_memory")])
        stale = refresh.fn('{"locale":"zh-CN","revision":1}', managed._request())
        self.assertEqual(managed.request_locale(), "en")
        self.assertTrue(all(item == gr.skip() for item in stale))

    def test_real_updates_clear_stale_messages_but_skip_keeps_them(self):
        output = gr.Markdown()
        first = managed.message("Cancelled")
        self.assertEqual(managed._capture_outputs(first, [output]), "Cancelled")
        entry = managed._session(managed._request())
        managed._capture_outputs(gr.skip(), [output])
        self.assertIn(output._id, entry["messages"])
        managed._capture_outputs(gr.update(visible=True), [output])
        self.assertIn(output._id, entry["messages"])
        managed._capture_outputs("new user result", [output])
        self.assertNotIn(output._id, entry["messages"])
        managed._capture_outputs(first, [output])
        managed._capture_outputs(None, [output])
        self.assertNotIn(output._id, entry["messages"])
        managed._capture_outputs(first, [output])
        managed._capture_outputs(gr.update(value=None), [output])
        self.assertNotIn(output._id, entry["messages"])

    def test_input_values_and_enum_values_are_never_translated(self):
        with gr.Blocks() as app:
            source = gr.Textbox(value="Separate", label="Voice")
            profile = gr.Radio(choices=[("Quality", "quality"), ("Low memory", "low_memory")], value="low_memory")
        managed.localize_blocks(app)
        self.assertEqual(source.value, "Separate")
        self.assertEqual(profile.value, "low_memory")
        self.assertEqual(profile.choices[0][1], "quality")
        self.assertTrue(source.label.startswith("__i18n__"))

    def test_generator_wrapper_preserves_signature_and_values(self):
        output = gr.Markdown()
        def run(value, request: gr.Request):
            yield managed.message("Cancelled"), value
        function = types.SimpleNamespace(fn=run, outputs=[output, gr.JSON()])
        signature = inspect.signature(run)
        managed._capture_callback(function)
        self.assertTrue(inspect.isgeneratorfunction(function.fn))
        self.assertEqual(inspect.signature(function.fn), signature)
        self.assertEqual(next(function.fn({"unchanged": True}, managed._request())), ("Cancelled", {"unchanged": True}))

    def test_generator_close_releases_the_original_callback(self):
        stopped = []
        def run():
            try:
                yield managed.message("Cancelled")
            finally:
                stopped.append(True)
        function = types.SimpleNamespace(fn=run, outputs=[gr.Markdown()])
        managed._capture_callback(function)
        iterator = function.fn()
        next(iterator)
        iterator.close()
        self.assertEqual(stopped, [True])

    def test_uvr_progress_cancel_and_error_use_the_current_session_locale(self):
        from tabs.plugins.installed.UVR import plugin, runtime
        entry = managed._session(managed._request(), create=True)
        events = iter([{"type": "progress", "completed": 1, "total": 3},
                       {"type": "complete", "report": {"peak_allocated_bytes": 1024**3, "duration_seconds": 2}, "vocals": "vocals.wav", "instrumental": "instrumental.wav"}])
        with mock.patch.object(runtime, "separate", return_value=events):
            stream = plugin.separate_audio(None, None, "quality", managed._request(), progress=mock.Mock())
            self.assertEqual(next(stream)[2], "Separating 1/3")
            entry["locale"] = "zh-CN"
            self.assertIn("已完成", next(stream)[2])
        with mock.patch.object(runtime, "request_cancel", return_value=True):
            self.assertEqual(plugin.cancel_audio(managed._request()), "正在取消")
        with mock.patch.object(runtime, "separate", side_effect=runtime.UvrError("choose_audio")):
            stream = plugin.separate_audio(None, None, "quality", managed._request(), progress=mock.Mock())
            self.assertEqual(next(stream)[2], "请上传或选择一份音频")
            with self.assertRaises(gr.Error):
                next(stream)


class ManagedAsyncLocaleTests(unittest.IsolatedAsyncioTestCase):
    async def test_async_generator_close_releases_the_original_callback(self):
        stopped = []
        async def run(value, request: gr.Request):
            try:
                yield value
            finally:
                stopped.append(True)
        function = types.SimpleNamespace(fn=run, outputs=[gr.JSON()])
        managed._capture_callback(function)
        self.assertEqual(inspect.signature(function.fn), inspect.signature(run))
        self.assertTrue(inspect.isasyncgenfunction(function.fn))
        iterator = function.fn({"data": "Separate"}, gr.Request(session_hash="async"))
        self.assertEqual(await anext(iterator), {"data": "Separate"})
        await iterator.aclose()
        self.assertEqual(stopped, [True])


if __name__ == "__main__":
    unittest.main()
