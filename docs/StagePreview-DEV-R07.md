# StagePreview dev verification · 2026-12-29

Edge confirmed stage-preview.felic.studio on claude-3dweb-testing, branch stage-preview-dev, private stage-assets-dev, no scheduled cleanup. R06 e590ab9d served the Multi-MapLED dialog. R05 bc778a56 passed a read-only R2 health probe and audio UI checks. For rollback use the isolated R05 build on the testing Worker only. Earlier versions shared storage. The previous DNS-only CNAME targeted khoa1111.github.io.

Production stagepreview.felic.studio remained on web-3d-stage-automation, main 9ef3f506, version 54fe971c, stage-assets. No production records or content were migrated.

## Evidence

- 67 local checks passed through R06, including synthetic project persistence and mocked batch decoding. Edge retained volume on mute, restore and 2D switch.
- Sample SketchUp header 22.0.316. PDF-compatible map has 15 named regions and 1,435 distinct filled grid positions at 128 px. Some regions have cutouts. Rectangular crops alone cannot determine panel membership.
- Source 13568 × 2560, preview 2048 × 386. H.264 6784 × 1280, 25 fps, 2258 frames, stereo AAC, both streams 90.32 s. Full offline FFmpeg decode passed with -xerror. No media included here.
- R07 tests cover shared crop edges. The helper is standalone pending renderer integration.

## P0 still open

Verify a backed-up customer .fsp and SketchUp geometry in the editor. Compare cold open, transfer, frame drops, seek, live byte ranges and audio sync against the original build with matching screenshots. Repeat on iOS Safari and Android. No real customer project or physical mobile device was available for those checks.
