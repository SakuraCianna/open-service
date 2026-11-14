"""Repair Gradio 6.20 locale dependencies while preserving mounted inputs."""
import hashlib
import importlib.metadata
from pathlib import Path

PATCHES = {
    "i18n-DhLovEFo.js": (
        "643e2db13a8b028508278d214314b5e68d417d57535c6b552d73b3b9157f8fd8",
        [("get i18n(){return L(this.#e)}", "get i18n(){return this._i18n_from_store?.current,L(this.#e)}", 1)],
    ),
    "index-BlQXYsaG.js": (
        "88d86caf589c46d2feea7432d2f8db0b2f1428d21973aa197281ac40e24119fd",
        [("label:r?r(n):n", "label:n", 1), ("label:o?o(p):p", "label:p", 1)],
    ),
    "Walkthrough-DHpk9slc.js": (
        "27f825b4f531f693a51009d950e5104bd92ed78323ef82bb7e34f696067091c9",
        [
            ('import{p as $', 'import{Y as osLocaleFormatter,p as $', 1),
            ('[be,Ie]=Ae();', '[be,Ie]=Ae();const osLocaleLabel=t=>Ce(osLocaleFormatter,"$osLocaleLabels",be)(t);', 2),
            ('ue(v,e(n)?.label)', 'ue(v,osLocaleLabel(e(n)?.label))', 1),
            ('ue(ne,e(n)?.label!==void 0?e(n)?.label:"Tab "+(T+1))', 'ue(ne,osLocaleLabel(e(n)?.label!==void 0?e(n)?.label:"Tab "+(T+1)))', 1),
            ('ue(ne,e(n)?.label)', 'ue(ne,osLocaleLabel(e(n)?.label))', 1),
            ('ue(Xe,e(i)?.label!==void 0?e(i)?.label:"Step "+(_+1))', 'ue(Xe,osLocaleLabel(e(i)?.label!==void 0?e(i)?.label:"Step "+(_+1)))', 1),
            ('ue(W,` ${(s[m()]?.label||"Walkthrough")??""}`)', 'ue(W,` ${osLocaleLabel(s[m()]?.label||"Walkthrough")??""}`)', 1),
            ('value:e(n).label', 'value:osLocaleLabel(e(n).label)', 2),
            ('value:e(i).label', 'value:osLocaleLabel(e(i).label)', 1),
        ],
    ),
}


def verified_source(data, name="i18n-DhLovEFo.js"):
    checksum, replacements = PATCHES[name]
    source = data.decode("utf-8")
    original = source
    for before, after, _ in reversed(replacements):
        original = original.replace(after, before)
    if hashlib.sha256(original.encode("utf-8")).hexdigest() != checksum:
        raise RuntimeError(f"Unknown Gradio locale asset {name}; verify its source before adapting it")
    patched = original
    for before, after, count in replacements:
        if patched.count(before) != count:
            raise RuntimeError(f"Ambiguous Gradio locale repair in {name}")
        patched = patched.replace(before, after)
    return patched, source == patched


def patch():
    import gradio
    if importlib.metadata.version("gradio") != "6.20.0":
        raise RuntimeError("This locale dependency repair is only verified for Gradio 6.20.0")
    assets = Path(gradio.__file__).resolve().parent / "templates/frontend/assets"
    for name in PATCHES:
        path = assets / name
        source, patched = verified_source(path.read_bytes(), name)
        if not patched:
            path.write_text(source, encoding="utf-8")
        print(f"Gradio locale dependency verified: {name} " + hashlib.sha256(path.read_bytes()).hexdigest())


if __name__ == "__main__":
    patch()
