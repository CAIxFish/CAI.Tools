# dsh-pet upstream attribution and asset terms

Source: https://github.com/PC2005-cloud/dsh-pet

Pinned revision: `86d9a9341c874c8155e7b90687374783fb37f910` (package version 0.4.0).

Code is Copyright (c) 2026 PC2005-cloud and distributed under the MIT license in LICENSE.

The upstream README at this revision separately states that animation assets,
prompts and source video permit open-source use and prohibit commercial use.
The character is a community derivative of DeepSeek's "大肥鱼" rather than an
official DeepSeek character. The original "溟月" is credited to Bilibili
@上善无形 and the DeepSeek maid-whale design to @ZipZipPipe. Upstream identifies
the character's license as CC BY-NC-SA 4.0 (attribution, non-commercial,
share-alike). Retain attribution to the upstream repository in public derivative
distribution. The original upstream statements and source links are preserved
in UPSTREAM_README.md; the repository's MIT code license does not replace these
separate asset and character terms.

This copy preserves the original animation files, desktop renderer and shared
logic. CAI builds only the independent module graph, without the DSH client
loader or DSH services. CAI-specific patches are recorded in PATCHES.md.

CAI desktop pet uses text for chat and reminders. The speech implementation
and the upstream `@andresaya/edge-tts` dependency are excluded from the CAI build.
