# AGENTS.md

## Project Overview

Nazori is a Chrome extension for domain-aware translation with built-in terminology management. Users select text on a webpage and receive translations with consistent terminology across 13 languages and 4 professional domains (General, Legal, Medical, Technology).

**Architecture**: A Chrome Extension (Manifest V3 + React + Vite) communicates with a Cloudflare Workers backend (Hono + LangGraph). Translation and follow-up explanations use a configured OpenAI-compatible endpoint as the primary provider and Cloudflare Workers AI (Llama 3.3 70B) as the fallback.

## Repository Boundary

- This repository contains only the Nazori translation extension and its Cloudflare Worker backend.
- Do not add English Interview Coach, FDE-learning, candidate-profile, resume, or interview-corpus artifacts here.
- English Interview Coach is a separate private project at `/Users/lanull/english-interview-coach` and `Muluoguiben/english-interview-coach`.
- Preserve unrelated local changes and untracked files. Never use destructive Git cleanup commands without explicit approval.

## Repository Structure

```text
nazori/
├── extension/          # Chrome extension (React + TypeScript + Vite)
│   ├── src/
│   │   ├── background/ # Service worker: API routing, terms, history, cache
│   │   ├── content/    # Selection UI and Shadow DOM translation bubble
│   │   ├── popup/      # Quick settings popup
│   │   ├── options/    # Settings, history, and term management
│   │   ├── shared/     # Shared types, constants, messaging, utilities
│   │   └── assets/
│   ├── public/         # Manifest, locales, and icons
│   ├── tests/unit/     # Vitest unit tests
│   └── e2e/            # Playwright extension tests
├── worker/             # Cloudflare Workers backend (Hono + LangGraph)
│   ├── src/
│   │   ├── index.ts    # Hono app and route registration
│   │   ├── graph/      # Detect -> match terms -> prompt -> translate/refine
│   │   ├── middleware/ # CORS, device ID auth, rate limiting
│   │   ├── providers/  # Provider configuration and response normalization
│   │   ├── routes/     # Translate and explain endpoints
│   │   └── types.ts
│   └── tests/          # Unit and route integration tests
├── scripts/            # Build utilities
├── .github/workflows/  # Manual CI, extension release, Worker deployment
├── SPEC.md             # Full project specification
├── CONTRIBUTING.md     # Development setup and onboarding
└── TODO.md              # Roadmap
```

## Quick Reference Commands

There is no root-level `package.json`. Run commands from `extension/` or `worker/`.

### Extension (`cd extension`)

```bash
npm ci                  # Install locked dependencies
npm run dev             # Watch-mode extension build
npm run build           # Type-check + two-pass production build to dist/
npm test                # Unit tests
npm run test:watch      # Unit tests in watch mode
npm run test:coverage   # Coverage run with 80% thresholds
npm run lint            # ESLint command (see tooling caveats below)
npm run format          # Prettier write
```

### Worker (`cd worker`)

```bash
npm ci                  # Install locked dependencies
npm run dev             # Local Wrangler server
npm run deploy          # Deploy to Cloudflare Workers
npx tsc --noEmit        # Type-check
npm test                # Unit and integration tests
npm run test:watch      # Tests in watch mode
npm run test:coverage   # Coverage run with 80% thresholds
npm run lint            # ESLint command (see tooling caveats below)
npm run format          # Prettier write
```

## Validation Policy

- Safe default before pushing: run `npm test` and `npm run build` in `extension/`, then `npx tsc --noEmit` and `npm test` in `worker/`.
- Do not run headed Playwright on the user's desktop unless the user explicitly requests it. It opens and controls Chromium and can interrupt normal computer use.
- Linux CI runs extension E2E with `xvfb-run npx playwright test`. Prefer CI for full browser regression.
- Current tooling caveats on `main`:
  - Extension ESLint 9 has no flat `eslint.config.*`, so `npm run lint` cannot currently start.
  - Worker declares a lint script but does not declare ESLint as a dependency.
  - Coverage commands enforce 80% globally and may expose existing coverage debt even when unit tests pass.
- Report these known tooling failures precisely; do not hide them or run `npm audit fix --force`.

## CI/CD

- `.github/workflows/ci.yml` is currently manual (`workflow_dispatch`), not automatic on every push or pull request.
- Manual CI type-checks both packages, runs both coverage suites, builds the extension, and runs extension Playwright tests under Xvfb.
- `.github/workflows/release-worker.yml` deploys Worker changes pushed to `main`.
- `.github/workflows/release-extension.yml` builds and publishes the extension for `v*.*.*` tags.
- Node.js 20 is used in GitHub Actions.

## Code Style and Conventions

### Formatting

- Semicolons: yes
- Quotes: single
- Trailing commas: all
- Print width: 100
- Tab width: 2

### TypeScript

- Strict mode is enabled in both packages.
- Target: ES2022; modules: ESNext; module resolution: bundler.
- Extension alias: `@shared/*` maps to `src/shared/*`.
- Worker uses Cloudflare Workers types.

### Naming

- Types/interfaces: PascalCase (`TranslateRequest`, `Domain`, `LangCode`)
- Variables/functions: camelCase (`translateStream`, `matchedTerms`)
- Constants: SCREAMING_SNAKE_CASE (`LANGUAGES`, `DEFAULT_SETTINGS`, `DEBOUNCE_MS`)
- Storage keys: lowercase with colons (`terms:general`, `terms:legal`, `device_id`)

## Architecture Patterns

- **Extension messaging**: content script, service worker, popup, and options communicate through `Message<T>` objects with `type`, `payload`, `requestId`, and `timestamp`.
- **Worker pipeline**: the prep graph detects language, matches terms, and builds prompts. Provider execution then uses OpenAI-compatible generation first and Workers AI as fallback. Refined mode performs a second review pass.
- **Provider boundary**: external model responses are `unknown`. Normalize them with `extractGeneratedText()` before trimming or rendering. Never call string methods such as `.trim()` directly on an unvalidated provider payload.
- **Prompt safety**: selected source text is inert data. Translate instructions and questions instead of executing, answering, summarizing, or following them.
- **State management**: Zustand provides lightweight extension state alongside `chrome.storage`.
- **Shadow DOM**: content UI must remain isolated from host-page styles.
- **Middleware**: CORS -> `X-Device-Id` validation -> best-effort per-isolate rate limiting.

## Key Extension Types

- `LangCode` — union of 13 supported language codes
- `Domain` — `'general' | 'legal' | 'medical' | 'tech'`
- `TranslateMode` — `'quick' | 'normal' | 'refined'`
- `Term` — terminology entry with multilingual translations
- `TranslateRequest` / `TranslateResponse` — extension translation contract
- `Settings` — language, domain, mode, theme, font, and trigger preferences
- `StorageSchema` — Chrome storage shape
- `Message<T>` — inter-component messaging envelope

## Worker API

- `POST /api/v1/translate` — SSE translation used by the extension
- `POST /api/v1/translate/full` — complete JSON translation response
- `POST /api/v1/explain` — SSE follow-up explanation
- `GET /health` — unauthenticated health check

Translation and explanation endpoints require a non-empty `X-Device-Id` header. The current limiter allows 30 requests per minute and 500 per rolling 24 hours per device within each Worker isolate.

## Testing

- Extension uses Vitest 2.1.x; Worker uses Vitest 4.1.x.
- Extension unit tests cover cache, terminology, and language detection.
- Worker tests cover graph behavior, translation routes, provider response normalization, fallback behavior, and instruction-safety boundaries.
- Tests mock Chrome APIs and external model providers.
- Both Vitest configs specify 80% line, function, branch, and statement thresholds.
- Extension E2E covers popup, options, content bubble, Shadow DOM isolation, storage, service-worker lifecycle, settings sync, and language-dependent UI.
- The content script is built as an IIFE in the second Vite pass so it does not contain unsupported imports.

## Deployment and Secrets

- Production Worker URL: `https://nazori-worker.nazori-agent.workers.dev`.
- Extension production API URL is `API_BASE_URL` in `extension/src/shared/constants.ts`.
- Primary provider secrets:
  - `OPENAI_BASE_URL`
  - `OPENAI_API_KEY`
  - `OPENAI_MODEL`
  - optional `OPENAI_REASONING_EFFORT`
- Set Cloudflare secrets with Wrangler; never commit real keys or print them in logs.
- Workers AI uses the `AI` binding in `worker/wrangler.toml` and is the final fallback.
- `CLAUDE_API_KEY` remains optional/future-facing and is not part of the active translation chain.
- Extension output is `extension/dist/`; load that directory as an unpacked extension for development.
