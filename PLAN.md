# JEELab v2 — Master Implementation Plan (`PLAN.md`)

> **Execution Constraint:** Do not skip phases out of order. Every task below must pass its exact verification command before marking its checkbox `[x]` complete. All code must strictly comply with [AGENTS.md](AGENTS.md) Section 5 (*Architecture & Engineering Standards*) and route all LLM, VLM, Judge, and Embedding calls exclusively through `@google/genai` using a single `GEMINI_API_KEY`.

---

## 0. Architecture & Section 5 Guardrails Matrix

| Section 5 Rule | Enforcement Mechanism in Plan | Primary Phase(s) | Automated Verification |
| --- | --- | --- | --- |
| **1. No Raw PYQs in Generation Prompts** | `pyq_archive` stores no raw problem text for generation; `atomic-concept-sampler.ts` queries only `atomic_concepts` (`syllabus_year`-locked) + de-skinned `pyq_blueprints`; `similarity-gate.ts` blocks `cosine_similarity > 0.78`. | Phase 1, Phase 3 | `atomic-concept-sampler.prop.test.ts`, `structural-and-similarity-gates.test.ts` |
| **2. No Regex Math Parsing** | All math/chemistry verification executes inside SymPy/RDKit Python sandboxes; unparseable or failing scripts throw hard failures; `structural-validator.ts` uses stack/delimiter parsing for LaTeX balance only. | Phase 2, Phase 3 | `test_sympy_runner.py`, `sympy-rdkit-rag-workers.test.ts` |
| **3. Hardened Sandbox Execution Only** | `sympyWorker` and `rdkitWorker` run exclusively inside ephemeral non-root Docker containers (`--rm --network=none --memory=256m --cpus=0.5 --pids-limit=64 --read-only --cap-drop=ALL`), `10s` hard timeout + `docker kill`, capped `AssignCIPLabels(..., maxRecursiveIterations=100)`. | Phase 2 | `isolation-security.test.ts`, `test_cip_recursion_cap.py` |
| **4. Verify Distractors & Constants in Code** | `sandboxes/sympy/validators.py` asserts `simplify(option_i - correct_answer) != 0`, pairwise distractor distinctness, physical/math sanity checks, declared physical constants, and finite `[min, max]` `numerical_tolerance`. | Phase 2 | `test_distractor_equivalence.py`, `test_constant_and_tolerance_checks.py` |
| **5. Cost Caps & Batch Circuit Breakers** | `cost-tracker.ts` enforces per-question token/USD caps across max-3 repair loops; `batch-circuit-breaker.ts` halts `generation_batches` on spend or failure-rate breach (`> 50%`). | Phase 3 | `cost-tracker-and-providers.test.ts`, `repair-loop.test.ts`, `batch-circuit-breaker.test.ts` |
| **6. Async Queue-Driven Workers** | BullMQ + Redis separate worker queues (`ideation`, `generation`, `verification`, `diagram`, `validation`, `repair`, `publish`), exponential backoff, idempotent job IDs, zero synchronous `for` loops. | Phase 3 | `queues-and-idempotency.test.ts`, `pipeline-e2e.integration.test.ts` |
| **7. Strict BFF Boundary** | Postgres RLS denies `anon`/`authenticated` table access; Fastify BFF (`apps/api`) holds server-only DB credentials and HTTP-only session cookies; static test fails if `apps/web` imports `@supabase/supabase-js` DB clients or anon keys. | Phase 1, Phase 4, Phase 5 | `rls-isolation.test.ts`, `bff-boundary.test.ts`, `no-direct-db-boundary.test.ts` |
| **8. Enforced State Machine** | Postgres `BEFORE INSERT OR UPDATE` trigger enforces `draft → repairing → auto_validated → published ↔ quarantined → fixed / retired` and requires logged gate proofs before `auto_validated`/`published`; `question_flags` trigger auto-quarantines at threshold `2`. | Phase 1 | `state-machine.test.ts`, `auto-quarantine.test.ts` |
| **9. Frontend Data Fetching** | `apps/web` uses `@tanstack/react-query` exclusively for caching, deduplication, and optimistic UI updates; zero `useEffect` data-fetching chains or client-side stats aggregation. | Phase 5 | `react-query-hooks.test.tsx`, `no-direct-db-boundary.test.ts` |
| **10. Automated Testing Required** | Zero ad-hoc scripts in `src/tests/` (all tests reside in `<workspace>/tests/`); includes `fast-check` property-based tests for sampler and mocked integration suites for repair loop, circuit breaker, and dual-solver gates. | Phases 1–5 | `schemas.test.ts` (asserts no `src/tests/`), full Vitest + `pytest` suites |

---

## Target Monorepo Folder Structure

```text
JEELabv2/
├── AGENTS.md
├── PLAN.md
├── package.json                          # npm workspaces + root scripts
├── tsconfig.base.json                    # shared strict TypeScript compiler options
├── vitest.workspace.ts                   # Vitest multi-project workspace config
├── docker-compose.yml                    # local Redis service for BullMQ
├── .env.example                          # GEMINI_API_KEY, DATABASE_URL, SUPABASE_*, REDIS_URL, SESSION_SECRET
├── .gitignore
├── supabase/                             # Phase 1: DB schema, pgvector, materialized views, triggers, RLS, seeds
├── sandboxes/                            # Phase 2: Hardened SymPy & RDKit Docker images + TS container orchestrator
├── packages/
│   ├── shared/                           # Phase 3: Shared Zod contracts, syllabus constants, state-machine types
│   └── pipeline/                         # Phase 3: BullMQ async factory, Gemini/mock adapters, gates, repair loop
└── apps/
    ├── api/                              # Phase 4: Fastify BFF REST API (server-only DB access + grading + auth)
    └── web/                              # Phase 5: Vite + React + TanStack Query + KaTeX + SVG/RDKit UI
```

---

## Phase 1: Database Schema (`Supabase/Postgres`), `pgvector`, Materialized Views & State-Machine Triggers

### Exact Folder Structure & Files to Create

```text
JEELabv2/
├── package.json
├── tsconfig.base.json
├── vitest.workspace.ts
├── .env.example
├── .gitignore
└── supabase/
    ├── package.json
    ├── config.toml
    ├── migrations/
    │   ├── 0001_extensions_and_enums.sql
    │   ├── 0002_ideation_and_grounding_tables.sql
    │   ├── 0003_questions_and_validation_tables.sql
    │   ├── 0004_student_interactions_and_batches.sql
    │   ├── 0005_pgvector_indexes_and_rpcs.sql
    │   ├── 0006_state_machine_and_quarantine_triggers.sql
    │   ├── 0007_materialized_views.sql
    │   └── 0008_rls_policies_and_roles.sql
    ├── seed/
    │   ├── 01_atomic_concepts.sql
    │   ├── 02_pyq_blueprints.sql
    │   └── 03_inorganic_knowledge_base.sql
    └── tests/
        ├── vitest.config.ts
        ├── helpers/
        │   └── db.ts
        ├── schema.test.ts
        ├── pgvector.test.ts
        ├── state-machine.test.ts
        ├── auto-quarantine.test.ts
        ├── user-stats-view.test.ts
        └── rls-isolation.test.ts
```

### Tasks & Verification Commands

- [x] **Task 1.1: Initialize isolated repository, monorepo root, and Postgres extensions/enums**
  - Run `git init` inside `/Users/atharvmathur/Documents/JEELabv2` so `JEELabv2` is tracked independently of the parent directory.
  - Create `package.json` (npm workspaces: `supabase`, `sandboxes/orchestrator`, `packages/*`, `apps/*`; devDeps: `typescript`, `vitest`, `pg`, `@types/pg`, `dotenv`), `tsconfig.base.json`, `vitest.workspace.ts` (defining projects `supabase`, `sandbox-orchestrator`, `shared`, `pipeline`, `api`, `web`), `.gitignore`, `.env.example` (single `GEMINI_API_KEY`, `GEMINI_SOLVER_A_MODEL`, `GEMINI_SOLVER_B_MODEL`, `DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `REDIS_URL`, `SESSION_SECRET`), `supabase/package.json`, and `supabase/config.toml`.
  - Create `supabase/migrations/0001_extensions_and_enums.sql` enabling `vector` (`pgvector`) and `pgcrypto`, and creating enums: `question_status` (`draft`, `repairing`, `auto_validated`, `published`, `quarantined`, `fixed`, `retired`), `question_type` (`single_choice`, `multi_correct`, `numerical`, `match_list`, `paragraph`), `sub_branch` (`physics`, `math`, `physical_chem`, `organic_chem`, `inorganic_chem`), `verification_route` (`sympy`, `rdkit`, `rag`), `solver_agreement_type` (`unanimous`, `symbolic_tiebreak`), `flag_reason` (`wrong_answer`, `diagram_error`, `typo`, `ambiguous`), `flag_status` (`open`, `investigating`, `confirmed`, `dismissed`, `resolved`), `answer_mode` (`practice`, `test_session`), and `batch_status` (`running`, `completed`, `tripped`, `failed`).
  - **Verify:**
    ```bash
    supabase start && supabase db reset && npx vitest run supabase/tests/schema.test.ts -t "extensions and enums"
    ```

- [x] **Task 1.2: Create Ideation & Grounding Bank tables**
  - Create `supabase/migrations/0002_ideation_and_grounding_tables.sql`:
    - `atomic_concepts` (`id uuid PK`, `sub_branch`, `chapter`, `concept_name`, `concept_category` CHECK IN `('law','theorem','identity','apparatus','system','math_object','scaffold','reagent')`, `syllabus_year int`, `is_active boolean DEFAULT true`, `created_at`).
    - `pyq_blueprints` (`id uuid PK`, `subject`, `sub_branch`, `chapter`, `abstract_pattern text NOT NULL`, `usage_count int NOT NULL DEFAULT 0`, `created_at`).
    - `pyq_archive` (`id uuid PK`, `subject`, `year int`, `embedding vector(1536) NOT NULL`, `created_at`) — **Rule 1 compliance:** strictly no raw problem statement column exposed to generation pipelines.
    - `inorganic_knowledge_base` (`id uuid PK`, `chapter`, `source text CHECK (source IN ('NCERT', 'JD_Lee'))`, `fact_text text NOT NULL`, `embedding vector(1536) NOT NULL`, `created_at`).
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/schema.test.ts -t "ideation and grounding tables"
    ```

- [x] **Task 1.3: Create `questions`, `generation_batches`, `validation_gate_logs`, and `validation_disagreements`**
  - Create `supabase/migrations/0003_questions_and_validation_tables.sql`:
    - `generation_batches` (`id uuid PK`, `status batch_status`, `enqueued int`, `generated int`, `repaired int`, `published int`, `failed int`, `total_cost_usd numeric(10,6)`, `max_cost_usd numeric(10,6)`, `max_failure_rate numeric(4,3)`, `circuit_breaker_tripped boolean DEFAULT false`, `tripped_reason text`, `created_at`, `completed_at`).
    - `questions` with every Section 4A field: `id`, `batch_id` (FK -> `generation_batches`), `statement`, `options` (`jsonb`), `correct_answer` (`jsonb`), `numerical_tolerance` (`jsonb`), `question_type`, `solution`, `solution_steps` (`jsonb`), `diagram_source`, `diagram_url`, `vlm_verified` (`boolean DEFAULT false`), `verification_route`, `atomic_concepts` (`text[]`), `apparatus_or_object`, `blueprint_id` (FK -> `pyq_blueprints`), `verification_script`, `verification_output` (`jsonb`), `distractors_verified` (`boolean DEFAULT false`), `subject`, `sub_branch`, `chapter`, `topic`, `difficulty`, `estimated_solve_time`, `status` (`question_status DEFAULT 'draft'`), `solver_a_model`, `solver_b_model`, `solver_agreement_type`, `repair_attempts` (`int CHECK (repair_attempts BETWEEN 0 AND 3)`), `total_tokens_used`, `estimated_cost_usd`, `quality_score` (`numeric(3,1) CHECK (quality_score BETWEEN 1 AND 10)`), `syllabus_verified` (`boolean DEFAULT false`), `duplicate_similarity_score` (`numeric(5,4)`), `pyq_similarity_score` (`numeric(5,4)`), `embedding vector(1536)`, `created_at`, `updated_at`.
    - `validation_gate_logs` (`id uuid PK`, `question_id uuid FK`, `gate_name text`, `passed boolean`, `solver_a_assumptions text[]`, `solver_b_assumptions text[]`, `details jsonb`, `created_at`) — provides auditable proof checked by triggers (Rule 8).
    - `question_status_transitions` (`id uuid PK`, `question_id uuid FK`, `from_status question_status`, `to_status question_status`, `reason text`, `created_at`).
    - `validation_disagreements` (`id uuid PK`, `question_id uuid FK`, `batch_id uuid FK`, `failure_stage text`, `repair_attempts int`, `total_tokens_used int`, `estimated_cost_usd numeric(10,6)`, `traceback text`, `solver_logs jsonb`, `created_at`).
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/schema.test.ts -t "questions and validation tables"
    ```

- [x] **Task 1.4: Create student interaction, user profile, and flagging tables**
  - Create `supabase/migrations/0004_student_interactions_and_batches.sql`:
    - `app_users` (`id uuid PK`, `email text UNIQUE NOT NULL`, `password_hash text`, `oauth_provider text`, `oauth_subject text`, `display_name text`, `created_at`).
    - `student_answers` (`id uuid PK`, `user_id uuid FK -> app_users`, `question_id uuid FK -> questions`, `selected_answer jsonb NOT NULL`, `is_correct boolean NOT NULL`, `marks_awarded numeric(6,2) NOT NULL`, `time_spent_seconds int NOT NULL CHECK (time_spent_seconds >= 0)`, `mode answer_mode NOT NULL`, `created_at`).
    - `question_flags` (`id uuid PK`, `question_id uuid FK -> questions`, `user_id uuid FK -> app_users`, `reason flag_reason NOT NULL`, `details text`, `status flag_status NOT NULL DEFAULT 'open'`, `resolution_action text`, `created_at`, `updated_at`), plus a partial unique index `uq_active_flag_per_user` on `(question_id, user_id)` where `status IN ('open', 'investigating')` so one student cannot double-quarantine a single question.
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/schema.test.ts -t "student answers and flags"
    ```

- [ ] **Task 1.5: Set up `pgvector` HNSW indexes and similarity RPC functions**
  - Create `supabase/migrations/0005_pgvector_indexes_and_rpcs.sql`:
    - Create HNSW indexes (`USING hnsw (embedding vector_cosine_ops)`) on `questions`, `pyq_archive`, and `inorganic_knowledge_base`.
    - Create SQL RPC functions:
      - `match_similar_questions(query_embedding vector(1536), match_limit int)` returning `question_id`, `cosine_similarity` (`1 - (embedding <=> query_embedding)`) over `published`/`auto_validated` questions.
      - `max_pyq_similarity(query_embedding vector(1536))` returning highest `1 - (embedding <=> query_embedding)` across `pyq_archive`.
      - `match_inorganic_facts(target_chapter text, query_embedding vector(1536), match_limit int)` returning grounded NCERT/J.D. Lee chunks.
  - Write `supabase/tests/pgvector.test.ts` testing exact cosine ordering, `max_pyq_similarity > 0.78` detection, and 1536-dim vector dimension enforcement.
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/pgvector.test.ts
    ```

- [ ] **Task 1.6: Implement DB-enforced state-machine and auto-quarantine triggers**
  - Create `supabase/migrations/0006_state_machine_and_quarantine_triggers.sql`:
    - `enforce_question_state_machine()` (`BEFORE INSERT OR UPDATE` on `questions`):
      - Blocks illegal status jumps (only allows `draft → repairing|auto_validated|retired`, `repairing → repairing|auto_validated|retired`, `auto_validated → published|retired`, `published → quarantined|retired`, `quarantined → fixed|published|retired`, `fixed → auto_validated|published|retired`).
      - Before allowing `NEW.status IN ('auto_validated', 'published')`, requires: non-empty `verification_script`, `verification_output IS NOT NULL`, `distractors_verified = true` (when `verification_route = 'sympy'` or `question_type IN ('single_choice','multi_correct','match_list')`), `solver_a_model IS NOT NULL`, `solver_b_model IS NOT NULL`, `solver_agreement_type IS NOT NULL`, `syllabus_verified = true`, `quality_score IS NOT NULL`, `pyq_similarity_score IS NOT NULL AND pyq_similarity_score <= 0.78`, `vlm_verified = true` whenever `diagram_source IS NOT NULL OR diagram_url IS NOT NULL`, and verified gate rows present in `validation_gate_logs` (including non-empty `solver_a_assumptions` and `solver_b_assumptions`).
      - Logs every valid transition into `question_status_transitions`.
    - `auto_quarantine_flagged_question()` (`AFTER INSERT OR UPDATE` on `question_flags`): counts flags with `status IN ('open', 'investigating')` for `NEW.question_id`; when count `>= 2` and the question is `published`, updates `questions.status = 'quarantined'` immediately.
  - Write `supabase/tests/state-machine.test.ts` and `supabase/tests/auto-quarantine.test.ts` testing valid flows, illegal transition rejections (`draft → published`, `pyq_similarity_score = 0.79`, missing VLM verification, missing dual-solver assumptions), and 2-flag auto-quarantine.
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/state-machine.test.ts supabase/tests/auto-quarantine.test.ts
    ```

- [ ] **Task 1.7: Create `user_stats` materialized view and concurrent refresh helper**
  - Create `supabase/migrations/0007_materialized_views.sql`:
    - Materialized view `user_stats` computing per-user `user_id`, `display_name`, `total_solved`, `correct_count`, `xp` (derived from `marks_awarded`), `accuracy_pct`, and `global_rank` (`DENSE_RANK() OVER (ORDER BY xp DESC, accuracy_pct DESC)`).
    - Unique index `idx_user_stats_user_id` on `user_stats (user_id)` so `REFRESH MATERIALIZED VIEW CONCURRENTLY user_stats` succeeds without blocking reads, plus `refresh_user_stats()` SQL function.
  - Write `supabase/tests/user-stats-view.test.ts`.
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/user-stats-view.test.ts
    ```

- [ ] **Task 1.8: Configure strict RLS policies, DB roles, and seed data**
  - Create `supabase/migrations/0008_rls_policies_and_roles.sql`: enable RLS on all application tables, revoke `SELECT/INSERT/UPDATE/DELETE` from `anon` and `authenticated` roles (Rule 7: zero direct frontend DB queries), and grant controlled access to `service_role` / BFF / worker roles.
  - Create seed files (`supabase/seed/01_atomic_concepts.sql`, `02_pyq_blueprints.sql`, `03_inorganic_knowledge_base.sql`) locked to current official JEE Advanced syllabus.
  - Write `supabase/tests/rls-isolation.test.ts` verifying `anon` queries fail with permission denied while `service_role`/BFF queries succeed.
  - **Verify:**
    ```bash
    supabase db reset && npx vitest run supabase/tests/rls-isolation.test.ts
    ```

**Phase 1 Exit Gate:**
```bash
npx vitest run --project supabase
```

---

## Phase 2: Hardened Ephemeral Docker Sandboxes (`sympyWorker` & `rdkitWorker`)

### Exact Folder Structure & Files to Create

```text
JEELabv2/
└── sandboxes/
    ├── sympy/
    │   ├── Dockerfile
    │   ├── requirements.txt
    │   ├── runner.py
    │   ├── validators.py
    │   ├── diagram_svg.py
    │   └── tests/
    │       ├── conftest.py
    │       ├── test_sympy_runner.py
    │       ├── test_distractor_equivalence.py
    │       ├── test_constant_and_tolerance_checks.py
    │       └── test_svg_emitter.py
    ├── rdkit/
    │   ├── Dockerfile
    │   ├── requirements.txt
    │   ├── runner.py
    │   └── tests/
    │       ├── conftest.py
    │       ├── test_rdkit_runner.py
    │       ├── test_cip_recursion_cap.py
    │       └── test_svg_rendering.py
    └── orchestrator/
        ├── package.json
        ├── tsconfig.json
        ├── vitest.config.ts
        ├── src/
        │   ├── index.ts
        │   ├── schemas.ts
        │   ├── sandbox-policy.ts
        │   └── docker-executor.ts
        └── tests/
            ├── sympy-sandbox.integration.test.ts
            ├── rdkit-sandbox.integration.test.ts
            └── isolation-security.test.ts
```

### Tasks & Verification Commands

- [ ] **Task 2.1: Build hardened `sympyWorker` Docker image and isolated script runner**
  - Create `sandboxes/sympy/requirements.txt` (`sympy`, `numpy`, `scipy`, `pytest`), `sandboxes/sympy/Dockerfile` (`python:3.12-slim`, non-root user `sandbox`, no `curl`/`wget`/`git`, `PYTHONDONTWRITEBYTECODE=1`), and `sandboxes/sympy/runner.py`.
  - `runner.py` reads JSON from `stdin` (`{ script, question_type, declared_constants, numerical_tolerance, options, expected_sanity_checks }`), executes the LLM-generated SymPy script in a clean child process with restricted environment and internal signal timeout, captures exact tracebacks, and fails hard on any syntax/runtime error (Rule 2: never silent skip).
  - **Verify:**
    ```bash
    docker build -t jeelab-sympy-sandbox sandboxes/sympy && docker run --rm --network=none jeelab-sympy-sandbox pytest /app/tests/test_sympy_runner.py
    ```

- [ ] **Task 2.2: Implement programmatic distractor-equivalence, constant, and tolerance validators**
  - Create `sandboxes/sympy/validators.py` (Rule 2 & Rule 4):
    - Evaluates structured SymPy expressions produced by the verified script (never parses LaTeX with regex or `mathjs`).
    - Programmatically verifies `sympy.simplify(opt_expr - ans_expr) != 0` for every distractor AND pairwise `sympy.simplify(opt_i - opt_j) != 0` across options (rejects algebraic duplicates such as `1/sqrt(2)` vs `sqrt(2)/2`).
    - Asserts all physical constants used in numerical computation (`g`, `R`, `pi`, etc.) are present in `declared_constants`, validates `[min, max]` `numerical_tolerance` bounds (`min < max`, evaluated value inside `[min, max]`) for `numerical` questions, and checks domain sanity assertions (e.g., positive masses/times, `0 <= p <= 1`).
  - **Verify:**
    ```bash
    docker run --rm --network=none jeelab-sympy-sandbox pytest /app/tests/test_distractor_equivalence.py /app/tests/test_constant_and_tolerance_checks.py
    ```

- [ ] **Task 2.3: Add programmatic Physics/Math/Physical-Chem clean SVG diagram emitter**
  - Create `sandboxes/sympy/diagram_svg.py` accepting declarative geometry/plot/circuit primitives generated by Stage 2/3 Python models and emitting sanitized, standalone SVG markup with explicit `viewBox` and zero `<script>` or external URL references.
  - **Verify:**
    ```bash
    docker run --rm --network=none jeelab-sympy-sandbox pytest /app/tests/test_svg_emitter.py
    ```

- [ ] **Task 2.4: Build hardened `rdkitWorker` Docker image, capped CIP stereochemistry & 2D SVG renderer**
  - Create `sandboxes/rdkit/requirements.txt` (`rdkit`, `pytest`), `sandboxes/rdkit/Dockerfile` (non-root `sandbox`, read-only safe), and `sandboxes/rdkit/runner.py`:
    - Validates SMILES valency via `Chem.SanitizeMol` (hard failure on invalid valency).
    - Executes reaction steps via `AllChem.ReactionFromSmarts` / `RunReactants`.
    - Assigns R/S stereocenters using `Chem.AssignCIPLabels(mol, maxRecursiveIterations=100)` (strictly capped per Rule 3 to prevent CPU hangs on high-symmetry molecules).
    - Renders deterministic 2D molecular and reaction-scheme SVGs via `rdChemDraw.MolDraw2DSVG`.
  - **Verify:**
    ```bash
    docker build -t jeelab-rdkit-sandbox sandboxes/rdkit && docker run --rm --network=none jeelab-rdkit-sandbox pytest /app/tests/
    ```

- [ ] **Task 2.5: Implement TypeScript Docker container orchestrator (`sandboxes/orchestrator/`)**
  - Create `sandboxes/orchestrator/src/sandbox-policy.ts`, `schemas.ts`, `docker-executor.ts`, and `index.ts`.
  - Spawns ephemeral containers using explicit hardening flags (Rule 3):
    `docker run --rm -i --name <unique_id> --network=none --memory=256m --memory-swap=256m --cpus=0.5 --pids-limit=64 --read-only --tmpfs /tmp:rw,noexec,nosuid,size=32m --cap-drop=ALL --security-opt=no-new-privileges <image>`
  - Enforces a strict `10_000ms` execution timeout using `AbortController` + explicit `docker kill <unique_id>` cleanup in `finally` blocks.
  - **Verify:**
    ```bash
    npx vitest run sandboxes/orchestrator/tests/sympy-sandbox.integration.test.ts sandboxes/orchestrator/tests/rdkit-sandbox.integration.test.ts
    ```

- [ ] **Task 2.6: Write adversarial sandbox isolation & timeout security tests**
  - Create `sandboxes/orchestrator/tests/isolation-security.test.ts` verifying against real Docker containers:
    1. Outbound socket/DNS/HTTP attempts inside Python script fail immediately (`--network=none`).
    2. Infinite loops (`while True: pass`) are killed cleanly at `<= 10.5s` and leave zero running containers (`docker ps`).
    3. Memory exhaustion scripts (`bytearray(512 * 1024 * 1024)`) trigger container OOM kill (`256m` cap) without affecting host.
    4. Writes to `/app` or `/etc` fail (`--read-only`).
  - **Verify:**
    ```bash
    npx vitest run sandboxes/orchestrator/tests/isolation-security.test.ts
    ```

**Phase 2 Exit Gate:**
```bash
docker run --rm --network=none jeelab-sympy-sandbox pytest && docker run --rm --network=none jeelab-rdkit-sandbox pytest && npx vitest run --project sandbox-orchestrator
```

---

## Phase 3: BullMQ Async Pipeline, Sampler, Subject Router, Repair Loop & Circuit Breakers (`packages/shared/`, `packages/pipeline/`)

> **Development Rule:** Build and verify the entire Phase 3 pipeline using **deterministic mocked Gemini LLM/VLM/Embedding responses first** (`mock-providers.ts`), while wiring live `gemini-provider.ts` behind `@google/genai` + `GEMINI_API_KEY` for later live execution.

### Exact Folder Structure & Files to Create

```text
JEELabv2/
├── docker-compose.yml                    # Redis service for BullMQ
└── packages/
    ├── shared/
    │   ├── package.json
    │   ├── tsconfig.json
    │   ├── vitest.config.ts
    │   ├── src/
    │   │   ├── index.ts
    │   │   ├── constants/
    │   │   │   ├── syllabus.ts           # CURRENT_SYLLABUS_YEAR + banned out-of-syllabus topics
    │   │   │   └── state-machine.ts      # Allowed status transitions & JEE marking rules
    │   │   └── schemas/
    │   │       ├── question.ts
    │   │       ├── ideation.ts
    │   │       ├── validation.ts
    │   │       ├── api.ts
    │   │       └── telemetry.ts
    │   └── tests/
    │       └── schemas.test.ts
    └── pipeline/
        ├── package.json
        ├── tsconfig.json
        ├── vitest.config.ts
        ├── src/
        │   ├── index.ts
        │   ├── config/
        │   │   ├── env.ts
        │   │   └── queues.ts
        │   ├── llm/
        │   │   ├── provider.ts           # Generator, Solver, VLM, Judge, Embedder interfaces
        │   │   ├── gemini-provider.ts    # @google/genai single-key GEMINI_API_KEY + gemini-embedding-001 (1536)
        │   │   ├── mock-providers.ts     # Deterministic offline mocks for all Phase 3 tests
        │   │   └── cost-tracker.ts       # Token & USD cap enforcement per question
        │   ├── stage1/
        │   │   └── atomic-concept-sampler.ts
        │   ├── stage2/
        │   │   ├── subject-router.ts
        │   │   ├── sympy-worker.ts
        │   │   ├── rdkit-worker.ts
        │   │   └── rag-fact-worker.ts
        │   ├── stage3/
        │   │   ├── diagram-synthesizer.ts
        │   │   └── vlm-consistency-gate.ts
        │   ├── stage4/
        │   │   ├── dual-solver-gate.ts
        │   │   ├── repair-loop.ts
        │   │   ├── structural-validator.ts
        │   │   ├── similarity-gate.ts
        │   │   ├── syllabus-quality-gate.ts
        │   │   └── solution-consistency-gate.ts
        │   ├── stage5/
        │   │   ├── publisher.ts
        │   │   ├── batch-circuit-breaker.ts
        │   │   └── cron-scheduler.ts
        │   └── workers/
        │       ├── bullmq-workers.ts
        │       └── job-handlers.ts
        └── tests/                        # Strictly outside src/tests/ (Rule 10)
            ├── helpers/
            │   └── mock-factories.ts
            ├── queues-and-idempotency.test.ts
            ├── cost-tracker-and-providers.test.ts
            ├── atomic-concept-sampler.prop.test.ts
            ├── subject-router.test.ts
            ├── sympy-rdkit-rag-workers.test.ts
            ├── diagram-and-vlm.test.ts
            ├── dual-solver-gate.test.ts
            ├── structural-and-similarity-gates.test.ts
            ├── syllabus-and-consistency-gates.test.ts
            ├── repair-loop.test.ts
            ├── batch-circuit-breaker.test.ts
            └── pipeline-e2e.integration.test.ts
```

### Tasks & Verification Commands

- [ ] **Task 3.1: Create `packages/shared/` Zod contracts, JEE syllabus constants, and `src/tests/` prohibition guard**
  - Define shared schemas for questions (`single_choice`, `multi_correct`, `numerical`, `match_list`, `paragraph`), ideation inputs, solver assumption payloads, API DTOs, and batch telemetry.
  - Define `CURRENT_SYLLABUS_YEAR` and explicit `BANNED_OUT_OF_SYLLABUS_TOPICS` (e.g., elliptic integrals, PDEs, deleted chapters) in `syllabus.ts`.
  - Include a test in `packages/shared/tests/schemas.test.ts` asserting no `src/tests/` directory exists anywhere in the repo (Rule 10).
  - **Verify:**
    ```bash
    npx vitest run packages/shared/tests/schemas.test.ts
    ```

- [ ] **Task 3.2: Configure Redis + BullMQ queues, exponential backoff, and idempotent worker pools**
  - Create `docker-compose.yml` (Redis 7 service) and `packages/pipeline/src/config/queues.ts` + `workers/bullmq-workers.ts`.
  - Define separate worker queues (`ideation`, `generation`, `verification`, `diagram`, `validation`, `repair`, `publish`) with exponential backoff for Gemini API 429/5xx errors, deterministic idempotent `jobId` generation, and zero synchronous generation/verification `for` loops (Rule 6).
  - **Verify:**
    ```bash
    docker compose up -d redis && npx vitest run packages/pipeline/tests/queues-and-idempotency.test.ts
    ```

- [ ] **Task 3.3: Implement `@google/genai` single-key provider adapter, offline mocks, and per-question cost tracker**
  - Create `llm/provider.ts`, `llm/gemini-provider.ts` (exclusively using `@google/genai` + `GEMINI_API_KEY`, supporting independent Solver A / Solver B Gemini model configs, Gemini VLM, Gemini Judge, and `gemini-embedding-001` with `outputDimensionality: 1536`), `llm/mock-providers.ts` (deterministic fixtures), and `llm/cost-tracker.ts` (Rule 5 hard per-question token/USD cap).
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/cost-tracker-and-providers.test.ts
    ```

- [ ] **Task 3.4: Implement Stage 1 Syllabus-Locked Atomic Concept Sampler + `fast-check` property-based tests**
  - Create `stage1/atomic-concept-sampler.ts`:
    - Queries `atomic_concepts` strictly filtered by `syllabus_year = CURRENT_SYLLABUS_YEAR AND is_active = true`, plus 1 de-skinned blueprint from `pyq_blueprints`.
    - Enforces subject composition rules: Physics/Physical Chem (2–3 laws + 1 apparatus/system), Math (2–3 theorems/identities + 1 math object), Organic Chem (1 scaffold + 2–3 reaction steps/reagents), Inorganic Chem (2–3 NCERT/J.D. Lee chunks from `inorganic_knowledge_base`).
    - Never touches `pyq_archive` or raw PYQ prose (Rule 1).
  - Write `atomic-concept-sampler.prop.test.ts` using `fast-check` verifying invariants across 500+ randomized pools (cardinality, uniqueness, syllabus-year lock, zero raw PYQ injection).
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/atomic-concept-sampler.prop.test.ts
    ```

- [ ] **Task 3.5: Implement Stage 2 Subject Router and `sympyWorker`, `rdkitWorker`, and `ragFactWorker`**
  - Create `stage2/subject-router.ts` routing by `sub_branch` (`physics`/`math`/`physical_chem` → `sympyWorker`, `organic_chem` → `rdkitWorker`, `inorganic_chem` → `ragFactWorker`).
  - `sympy-worker.ts`: calls Phase 2 SymPy Docker sandbox first; only wraps problem statement/options/derivation prose if sandbox exits 0 with verified distractors, constants, and `numerical_tolerance` (Rule 2 & Rule 4).
  - `rdkit-worker.ts`: calls Phase 2 RDKit Docker sandbox for `SanitizeMol`, `ReactionFromSmarts`, and capped `AssignCIPLabels`.
  - `rag-fact-worker.ts`: bypasses Python sandbox, grounds synthesis in retrieved NCERT/J.D. Lee chunks, and invokes mocked Fact-Check Judge to reject hallucinated exceptions.
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/subject-router.test.ts packages/pipeline/tests/sympy-rdkit-rag-workers.test.ts
    ```

- [ ] **Task 3.6: Implement Stage 3 Programmatic Diagram Synthesis and VLM Consistency Gate**
  - Create `stage3/diagram-synthesizer.ts` (invoking `sandboxes/rdkit` `MolDraw2DSVG` for chemistry or `sandboxes/sympy` SVG emitter for physics/math) and `stage3/vlm-consistency-gate.ts` (passes rendered diagram + problem text to VLM provider to verify labels, angles, circuits, and stereocenters match without overlap; logs verdict to `validation_gate_logs`).
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/diagram-and-vlm.test.ts
    ```

- [ ] **Task 3.7: Implement Stage 4 Assumption-First Dual Solvers + Symbolic Tie-Breaker & Structural Validator**
  - Create `stage4/dual-solver-gate.ts`:
    - Runs two independent Gemini solver configurations (`GEMINI_SOLVER_A_MODEL`, `GEMINI_SOLVER_B_MODEL`) blind, each wired to Phase 2 Python REPL sandbox.
    - Enforces **Anti-"Wrong Physics" Rule**: rejects any solver output that writes code before listing explicit assumptions, boundary conditions, and conservation laws.
    - Handles unanimous match (`unanimous`), Solver A + Stage 2 agreement with ambiguity check (`symbolic_tiebreak` flagged Rank-Decider), or routes to repair loop when both disagree or problem is underspecified.
  - Create `stage4/structural-validator.ts`: stack/delimiter-based balanced LaTeX parser (never regex math evaluation), Zod schema verification, explicit physical constants check, options/`numerical_tolerance` completeness, and clean SVG validation.
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/dual-solver-gate.test.ts packages/pipeline/tests/structural-and-similarity-gates.test.ts -t "dual-solver|structural"
    ```

- [ ] **Task 3.8: Implement Stage 4 Semantic Similarity (`0.78` PYQ Ceiling), Syllabus/Quality Gate & Solution Consistency**
  - Create `stage4/similarity-gate.ts` computing `gemini-embedding-001` (`1536` dims) vectors, rejecting published internal duplicates and auto-rejecting any draft with `max_pyq_similarity > 0.78`.
  - Create `stage4/syllabus-quality-gate.ts` (1–10 quality score + hard rejection of out-of-syllabus / undergraduate theorems like elliptic integrals or PDEs) and `stage4/solution-consistency-gate.ts` (confirms step-by-step derivation reaches Stage 2 verified answer).
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/structural-and-similarity-gates.test.ts packages/pipeline/tests/syllabus-and-consistency-gates.test.ts
    ```

- [ ] **Task 3.9: Implement Cost-Bounded 3-Iteration Verifier-Guided Repair Loop**
  - Create `stage4/repair-loop.ts` transitioning `draft → repairing`, injecting exact SymPy/RDKit tracebacks, VLM critiques, or Dual-Solver discrepancies back into the generator up to `3` iterations while checking `cost-tracker.ts` before each LLM call.
  - Immediately halts and writes full logs/tracebacks to `validation_disagreements` on budget exhaustion or after 3 failed cycles.
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/repair-loop.test.ts
    ```

- [ ] **Task 3.10: Implement Stage 5 Auto-Publisher, Cron Scheduler, Batch Circuit Breaker & Mocked E2E Suite**
  - Create `stage5/publisher.ts` (writes complete gate proof logs to `validation_gate_logs`, transitions `auto_validated → published`), `stage5/batch-circuit-breaker.ts` (monitors `generation_batches` failure rate and spend, tripping `circuit_breaker_tripped = true` and pausing remaining batch jobs on breach), `stage5/cron-scheduler.ts`, and `workers/job-handlers.ts`.
  - Write `pipeline-e2e.integration.test.ts` running full BullMQ queue hops across all 5 stages with mocked Gemini providers + real Phase 1 Postgres + Phase 2 Docker sandboxes.
  - **Verify:**
    ```bash
    npx vitest run packages/pipeline/tests/batch-circuit-breaker.test.ts packages/pipeline/tests/pipeline-e2e.integration.test.ts
    ```

**Phase 3 Exit Gate:**
```bash
npx vitest run --project shared --project pipeline
```

---

## Phase 4: Backend-for-Frontend (`BFF`) REST API Layer (`apps/api/`)

> **Rule 7 Enforcement:** `apps/api` is the exclusive database gateway for the student experience. The frontend never queries Postgres/Supabase directly and receives zero DB/Supabase keys.

### Exact Folder Structure & Files to Create

```text
JEELabv2/
└── apps/
    └── api/
        ├── package.json
        ├── tsconfig.json
        ├── vitest.config.ts
        ├── src/
        │   ├── index.ts
        │   ├── app.ts
        │   ├── config/
        │   │   └── env.ts
        │   ├── db/
        │   │   └── pool.ts
        │   ├── plugins/
        │   │   ├── auth.ts
        │   │   ├── error-handler.ts
        │   │   └── rate-limit.ts
        │   ├── routes/
        │   │   ├── health.ts
        │   │   ├── auth.ts
        │   │   ├── questions.ts
        │   │   ├── submissions.ts
        │   │   ├── stats.ts
        │   │   └── flags.ts
        │   ├── services/
        │   │   ├── auth.service.ts
        │   │   ├── question.service.ts
        │   │   ├── grading.service.ts
        │   │   ├── stats.service.ts
        │   │   └── flag.service.ts
        │   └── jobs/
        │       └── stats-refresh.job.ts
        └── tests/
            ├── helpers/
            │   └── test-app.ts
            ├── health-and-bootstrap.test.ts
            ├── auth.test.ts
            ├── questions.test.ts
            ├── grading-and-submissions.test.ts
            ├── stats-and-leaderboard.test.ts
            ├── flags-and-quarantine.test.ts
            └── bff-boundary.test.ts
```

### Tasks & Verification Commands

- [ ] **Task 4.1: Bootstrap Fastify BFF server, DB pool, rate limiting, and `/health`**
  - Create `apps/api/package.json` (`fastify`, `@fastify/cookie`, `@fastify/cors`, `@fastify/rate-limit`, `pg`, `zod`), `src/app.ts`, `src/config/env.ts`, `src/db/pool.ts`, `src/plugins/error-handler.ts`, `src/plugins/rate-limit.ts`, and `src/routes/health.ts`.
  - **Verify:**
    ```bash
    npx vitest run apps/api/tests/health-and-bootstrap.test.ts
    ```

- [ ] **Task 4.2: Implement BFF Auth endpoints & HTTP-only cookie sessions**
  - Create `src/services/auth.service.ts`, `src/plugins/auth.ts`, and `src/routes/auth.ts`:
    - `POST /api/v1/auth/signup` (scrypt/argon2 password hashing into `app_users`)
    - `POST /api/v1/auth/login`
    - `POST /api/v1/auth/oauth` (OAuth token exchange / callback handler)
    - `POST /api/v1/auth/logout`
    - `GET /api/v1/auth/me`
  - Signs HTTP-only, `SameSite=Lax` session cookies with `SESSION_SECRET`.
  - **Verify:**
    ```bash
    npx vitest run apps/api/tests/auth.test.ts
    ```

- [ ] **Task 4.3: Implement published question listing, filtering, search, and solution-toggle endpoints**
  - Create `src/services/question.service.ts` and `src/routes/questions.ts`:
    - `GET /api/v1/questions`: paginated (`limit`, `cursor`/`page`), searchable (`q`), filterable (`subject`, `sub_branch`, `chapter`, `difficulty`, `question_type`), strictly querying `WHERE status = 'published'` (quarantined/draft/retired questions never leak).
    - `GET /api/v1/questions/:id`: returns `published` question payload without `correct_answer` or `solution` until submitted or explicitly requested via `GET /api/v1/questions/:id/solution`.
  - **Verify:**
    ```bash
    npx vitest run apps/api/tests/questions.test.ts
    ```

- [ ] **Task 4.4: Implement JEE Advanced grading engine & answer submission endpoint**
  - Create `src/services/grading.service.ts` and `src/routes/submissions.ts` (`POST /api/v1/questions/:id/submit`):
    - Pure deterministic grading for all 5 JEE Advanced formats:
      - `single_choice`: full marks / negative marking.
      - `multi_correct`: JEE Advanced partial marking (`+4` all correct, `+1` per correct subset option when zero incorrect selected, `-2` if any wrong option selected).
      - `numerical`: checks `numerical_tolerance.min <= submitted <= numerical_tolerance.max`.
      - `match_list` & `paragraph`: exact mapping / stem sub-part evaluation.
    - Persists `student_answers`, enqueues a debounced/scheduled background `user_stats` refresh job (`src/jobs/stats-refresh.job.ts`, running `REFRESH MATERIALIZED VIEW CONCURRENTLY user_stats` asynchronously outside the request path), and returns correctness, `marks_awarded`, `solution`, `solution_steps`, and distractor breakdown immediately without blocking `POST /api/v1/questions/:id/submit`.
  - **Verify:**
    ```bash
    npx vitest run apps/api/tests/grading-and-submissions.test.ts
    ```

- [ ] **Task 4.5: Implement materialized-view stats, leaderboard, flagging & BFF boundary audit**
  - Create `src/services/stats.service.ts`, `src/routes/stats.ts` (`GET /api/v1/stats/me`, `GET /api/v1/leaderboard` reading strictly from `user_stats`), `src/services/flag.service.ts`, and `src/routes/flags.ts` (`POST /api/v1/questions/:id/flag`).
  - Write `flags-and-quarantine.test.ts` (verifying 2nd flag triggers Phase 1 auto-quarantine and hides the question from `GET /api/v1/questions`) and `bff-boundary.test.ts` (verifying 401 on unauthenticated endpoints, zero internal/DB error leaks, and zero anon-key exposure).
  - **Verify:**
    ```bash
    npx vitest run apps/api/tests/stats-and-leaderboard.test.ts apps/api/tests/flags-and-quarantine.test.ts apps/api/tests/bff-boundary.test.ts
    ```

**Phase 4 Exit Gate:**
```bash
npx vitest run --project api
```

---

## Phase 5: Frontend Application (`apps/web/`)

> **Rules 7 & 9 Enforcement:** Zero direct Supabase/Postgres imports or anon keys in `apps/web`; zero raw `useEffect` data-fetching chains or client-side stats calculations. All server state flows through `@tanstack/react-query` against `apps/api`.

### Exact Folder Structure & Files to Create

```text
JEELabv2/
└── apps/
    └── web/
        ├── package.json
        ├── tsconfig.json
        ├── index.html
        ├── vite.config.ts
        ├── vitest.config.ts
        ├── src/
        │   ├── main.tsx
        │   ├── App.tsx
        │   ├── index.css
        │   ├── api/
        │   │   ├── client.ts
        │   │   └── hooks.ts
        │   ├── components/
        │   │   ├── layout/
        │   │   │   ├── AppShell.tsx
        │   │   │   └── AuthGuard.tsx
        │   │   ├── math/
        │   │   │   └── LatexRenderer.tsx
        │   │   ├── diagrams/
        │   │   │   └── DiagramViewer.tsx
        │   │   ├── dashboard/
        │   │   │   ├── StatsBanner.tsx
        │   │   │   └── QuestionFilters.tsx
        │   │   └── solver/
        │   │       ├── QuestionCard.tsx
        │   │       ├── SingleChoiceInput.tsx
        │   │       ├── MultiCorrectInput.tsx
        │   │       ├── NumericalInput.tsx
        │   │       ├── MatchListInput.tsx
        │   │       ├── ParagraphStemView.tsx
        │   │       ├── SolutionBreakdown.tsx
        │   │       └── FlagQuestionModal.tsx
        │   └── pages/
        │       ├── AuthPage.tsx
        │       ├── DashboardPage.tsx
        │       └── SolveQuestionPage.tsx
        └── tests/
            ├── setup.ts
            ├── no-direct-db-boundary.test.ts
            ├── react-query-hooks.test.tsx
            ├── dashboard-and-filters.test.tsx
            ├── latex-and-diagram.test.tsx
            ├── solving-formats.test.tsx
            └── flagging-flow.test.tsx
```

### Tasks & Verification Commands

- [ ] **Task 5.1: Scaffold Vite + React + TypeScript + TanStack Query + KaTeX & static boundary guard**
  - Create `apps/web/package.json` (`react`, `react-dom`, `react-router-dom`, `@tanstack/react-query`, `katex`, `dompurify`, `@testing-library/react`, `jsdom`, `msw`), `vite.config.ts`, `vitest.config.ts`, `index.html`, and `tests/setup.ts`.
  - Write `tests/no-direct-db-boundary.test.ts` statically scanning `apps/web/src` and `apps/web/package.json` to fail if `@supabase/supabase-js`, `pg`, `postgrest`, `SUPABASE_ANON_KEY`, or `useEffect` + `fetch(` patterns ever appear (Rule 7 & Rule 9).
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/no-direct-db-boundary.test.ts
    ```

- [ ] **Task 5.2: Implement typed BFF HTTP client and React Query hooks**
  - Create `src/api/client.ts` (`fetch` wrapper with `credentials: 'include'`) and `src/api/hooks.ts` (`useSession`, `useLogin`, `useSignup`, `useQuestions`, `useQuestion`, `useQuestionSolution`, `useSubmitAnswer`, `useUserStats`, `useFlagQuestion`) using `@tanstack/react-query` caching, query-key invalidation, and optimistic UI updates.
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/react-query-hooks.test.tsx
    ```

- [ ] **Task 5.3: Build Auth, AppShell, Materialized Stats Banner & Searchable Question Dashboard**
  - Create `pages/AuthPage.tsx` (email/password + OAuth flow via BFF), `components/layout/AppShell.tsx`, `AuthGuard.tsx`, `components/dashboard/StatsBanner.tsx` (displays XP, global rank, total solved, accuracy % from `GET /api/v1/stats/me`), `components/dashboard/QuestionFilters.tsx` (subject, chapter, difficulty, type, search query), and `pages/DashboardPage.tsx`.
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/dashboard-and-filters.test.tsx
    ```

- [ ] **Task 5.4: Implement client-side KaTeX math renderer and sanitized SVG / RDKit diagram viewer**
  - Create `components/math/LatexRenderer.tsx` (splits inline `$...$` / display `$$...$$` segments safely and renders via `katex.renderToString` with graceful fallback) and `components/diagrams/DiagramViewer.tsx` (sanitizes inline SVG / RDKit `MolDraw2DSVG` markup with `dompurify` SVG profile or renders verified `diagram_url`).
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/latex-and-diagram.test.tsx
    ```

- [ ] **Task 5.5: Build JEE Advanced Solving Interface for all 5 question types + Solution Toggle**
  - Create `pages/SolveQuestionPage.tsx`, `QuestionCard.tsx`, `SingleChoiceInput.tsx`, `MultiCorrectInput.tsx`, `NumericalInput.tsx`, `MatchListInput.tsx`, `ParagraphStemView.tsx`, and `SolutionBreakdown.tsx`.
  - Displays immediate submission feedback (`marks_awarded`, correctness) and a "Show Solution" toggle showing step-by-step derivations and distractor breakdowns.
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/solving-formats.test.tsx
    ```

- [ ] **Task 5.6: Build Student Flagging Modal & Auto-Quarantine UX**
  - Create `components/solver/FlagQuestionModal.tsx` supporting `wrong_answer`, `diagram_error`, `typo`, and `ambiguous` reports via `useFlagQuestion` mutation with optimistic feedback, invalidating the question list query so quarantined questions vanish immediately from the dashboard.
  - **Verify:**
    ```bash
    npx vitest run apps/web/tests/flagging-flow.test.tsx
    ```

**Phase 5 Exit Gate:**
```bash
npx vitest run --project web && npm --workspace apps/web run build
```

---

## Full End-to-End Workspace Verification (After Phase 5)

Once all 5 phases are checked off, run the complete verification suite across Python sandboxes, Postgres triggers/views, BullMQ mocked pipeline, BFF API, and React frontend:

```bash
docker run --rm --network=none jeelab-sympy-sandbox pytest && \
docker run --rm --network=none jeelab-rdkit-sandbox pytest && \
npx vitest run
```
