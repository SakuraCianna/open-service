# Font sources

- Google Sans: official Google Fonts WOFF2 subsets, SIL Open Font License 1.1. License: `google-sans/OFL.txt`; upstream: https://github.com/google/fonts/tree/main/ofl/googlesans.
- Noto Sans SC: official Google Fonts WOFF2 subsets, SIL Open Font License 1.1. License: `noto-sans-sc/OFL.txt`; upstream: https://github.com/google/fonts/tree/main/ofl/notosanssc.
- Google Sans Code: official Google Fonts WOFF2 subsets, SIL Open Font License 1.1. License: `google-sans-code/OFL.txt`; upstream: https://github.com/google/fonts/tree/main/ofl/googlesanscode.

`tools/fetch-fonts.ps1` refreshes the self-hosted subsets and `gateway/web/src/fonts.css` from the official Google Fonts CSS endpoint; use `-Only google-sans-code` to refresh one family. All three families load locally at runtime. The script does not install system fonts. Google Sans Mono is a different family and is not renamed or redistributed here.
