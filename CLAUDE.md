# CLAUDE.md — Satoyama Field Notebook v0.1.1

> **Phase 0 planning document.** This describes the original project plan
> and remains binding project intent, but implementation has since
> progressed through Phase 3.6. For the current implemented state and how
> to read this document alongside the migrations/code, start at
> `docs/CURRENT_STATE.md`.

## Mission
Build a production-quality, mobile-first PWA for biodiversity field observation and long-term satoyama monitoring.

The product has two connected workflows:

1. **Field capture**
   Observe → capture photos/video/GPS → enter minimal data → save safely to Field Queue → sync → AI-assisted analysis → human confirmation → preserve provenance/history.

2. **Monitoring archive**
   Register source document/data → extract/import into staging → human review → approve → store structured monitoring records with source provenance.

The application must remain useful when AI is unavailable.

## Delivery target
Deliver a field-testable v0.1.1 by **2026-09-16**.

Optimize for a reliable, maintainable field system, not maximum feature count.

## Product principles
1. Mobile-first; optimize for Android outdoors.
2. Fast field entry; optional metadata must not block saving.
3. AI assists; it never silently establishes biological truth.
4. Preserve provenance for observer, expert, AI, source document, and imported data.
5. Preserve original photos, videos, and source documents.
6. Sensitive-species locations must never become public accidentally.
7. Tolerate temporary connectivity loss with a durable Field Queue.
8. Long-term monitoring must distinguish biological change from methodological change.
9. Prefer simple, maintainable solutions.
10. Design for future NPO multi-user use without implementing unnecessary collaboration now.
11. Do not expand scope without explicit approval.

## Required stack
- Next.js + TypeScript
- Tailwind CSS
- Supabase PostgreSQL/Auth/Storage
- PWA
- IndexedDB Field Queue
- Leaflet + OpenStreetMap-compatible tiles
- Server-side AI provider calls only

Do not introduce a separate microservice unless a concrete requirement demands it.

## Core domain concepts
- Site
- Location / Sub-area / Station
- Survey
- Observation
- MediaAsset (photo/video)
- IdentificationEvent
- MonitoringProtocol + ProtocolVersion
- MonitoringRecord / Measurement
- SourceDocument
- ImportBatch + ImportStagingRecord
- CameraDevice + CameraEvent + Detection
- ManagementActivity
- AIAnalysisRun + AIProviderResult

Do not force all monitoring data into Observation. A standardized monitoring measurement and an opportunistic organism observation are related but distinct concepts.

## AI architecture rules
Use a provider abstraction. Initial providers:
- Anthropic / Claude
- OpenAI
- Google Gemini
- Moonshot

Support:
- one Primary AI;
- on-demand Compare;
- multiple selected providers in one Compare;
- independent partial failure;
- providers/models that can be enabled, disabled, added, or replaced;
- capability metadata for image/video/text;
- server-side secret resolution;
- connection testing.

Do not couple domain objects to provider SDK types.
Do not interpret model-reported confidence as calibrated probability.
Do not store chain-of-thought.

### Video
Providers differ in video capability. The application layer supplies a normalized media-analysis input. An adapter may:
- send supported video directly; or
- use selected representative frames/derivatives.

Preserve the original video regardless.

## Security invariants
- Never expose API keys to browser JavaScript.
- Never commit secrets.
- Never log full secrets.
- Provider metadata may be client-readable only when safe; raw keys may not be.
- Apply Supabase RLS from the beginning.
- Treat exact biodiversity coordinates and private media as sensitive.
- Validate file type, size, ownership, and server inputs.
- Schema-validate AI output.
- Sanitize provider errors.
- Historical source documents may contain sensitive-species information; private by default.

## Field Queue rules
v0.1.1 is not a general two-way offline collaboration engine.

It must persist draft surveys/observations/media references, use client-generated idempotency identifiers, expose pending/syncing/failed/synced states, retry safely, and avoid duplicates. AI analysis may wait for connectivity.

Camera-event bulk import and historical document import do not need full offline operation in v0.1.1.

## Identification rules
Current identification is convenient state; `IdentificationEvent` is append-oriented history.
Statuses: unidentified / provisional / confirmed.
Sources: observer / expert / AI / imported / other.
AI never auto-confirms.

## Monitoring rules
A MonitoringProtocol defines what is measured; ProtocolVersion records method changes.
Monitoring records must be able to represent:
- presence/absence;
- counts;
- abundance/frequency;
- egg-mass counts;
- nest counts;
- species richness;
- environmental measurements;
- camera detections/recording frequency;
- arbitrary numeric/text measurements with units.

Do not infer ecological causation from correlation. Preserve methodological events such as observer, route, station, equipment, or protocol changes.

## Camera rules
A `CameraEvent` represents one trigger/capture event and may own multiple photos and videos.
Do not equate:
- media file count,
- trigger count,
- detection count,
- maximum simultaneous individuals,
- estimated independent occurrence.

Allow future `EventCluster` logic without requiring it in v0.1.1.

## Historical import rules
Historical data import is human-in-the-loop:
SourceDocument → extraction → staging → review/edit → approve → canonical records.

Never write AI/OCR-extracted values directly into canonical monitoring records without review.
Retain source page/reference, extraction method, confidence/flags where useful, reviewer, and approval time.
Later primary/raw data may supersede or validate summarized-report data without deleting provenance.

## Scope control
### v0.1.1 IN
- authenticated personal/admin use
- Site/location hierarchy
- Survey + Observation CRUD
- photos + basic video attachment
- GPS + optional measurements
- Field Queue
- identification history
- Primary AI + multi-provider Compare
- provider configuration/status and safe secret workflow
- basic monitoring protocol/version model
- structured monitoring records
- source document registration
- minimal historical import staging/review/approval path
- CameraDevice/CameraEvent with photo/video and human-reviewed detections
- ManagementActivity recording
- map/search/basic dashboard/CSV export
- PWA installability
- tests/security/docs

### v0.1.1 LIMITED
- historical report extraction: prove the workflow on representative pages; do not promise perfect extraction of every dense table
- video analysis: store/play video and support adapter-based analysis; advanced behavior recognition is not required
- ecological analytics: truthful descriptive trends only

### OUT
- NPO invitation/member-management workflows
- full collaborative offline-first sync
- per-user BYOK storage/UI
- public biodiversity portal
- ecotour visitor UI
- direct GBIF/iNaturalist publishing
- advanced biodiversity indices/statistical causal inference
- automated expert verification
- individual-animal re-identification
- automatic cross-event deduplication as biological truth
- native Android/iOS binaries

## Working method
Before coding:
1. Read CLAUDE.md
2. Read REQUIREMENTS.md
3. Read ARCHITECTURE.md
4. Read DATA_MODEL.md
5. Read README.md
6. Inspect repository
7. Run Phase 0 review using PHASE0_PROMPT.md
8. Wait for approval before implementation

During implementation:
- small reviewable increments;
- migrations version-controlled;
- lint/typecheck/tests after meaningful changes;
- update docs when decisions change;
- do not silently substitute requirements.

## Definition of done
A real Android phone can complete the core field workflow including temporary offline capture and later duplicate-safe synchronization; the system can retain photo/video camera-event media, preserve identification provenance, run Primary/Compare AI, and demonstrate a reviewed historical-import path from source document to canonical monitoring record. Build/typecheck/lint/tests and documented setup/recovery must pass.
