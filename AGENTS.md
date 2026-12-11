# JEELab v2: Vision, Pipeline & Agent Specification (`agents.md`)

## 1. Core Problem & Project Vision
**Problem:** High-quality practice questions for IIT-JEE Advanced are scarce, expensive, and quickly exhausted. Standard LLMs prompted from topic lists suffer from mode collapse (repetitive textbook clichés), hallucinated math, trivial distractors, and an inability to produce visual physics/chemistry problems. Prompting directly from raw PYQs causes anchoring bias and recognizable reskins.

**Vision:** An autonomous, neuro-symbolic content factory that generates an infinite, zero-cost supply of genuine JEE Advanced-caliber questions across Physics, Mathematics, and Chemistry. v2 combines **Atomic Concept Composition** and **De-Skinned PYQ Blueprints** for novelty, **subject-routed verification engines** (SymPy, RDKit, and RAG), **programmatic diagram synthesis**, and a **cost-bounded, verifier-guided refinement loop**. The student experience remains a clean, gamified interface backed by a crowd-sourced flagging safety net.

---

## 2. The Autonomous Content Factory (v2 Pipeline)

The backend runs as an asynchronous, queue-driven pipeline (BullMQ / RabbitMQ / AWS SQS) with independent worker pools for Generation, Execution/Verification, Rendering, and Embedding.

### Stage 1: Novelty-First Ideation (Subject-Aware & Syllabus-Locked)
- **Syllabus-Locked Atomic Concept Composition (Primary Novelty Engine):** The `atomic_concepts` pool (150–300 granular theorems, laws, mechanisms, and reagents) is strictly restricted to the **current official JEE Advanced syllabus** (excluding deleted topics and undergraduate-only math). For each job, the sampler picks:
  - *Physics / Physical Chem:* 2–3 laws + 1 physical apparatus or chemical system.
  - *Mathematics:* 2–3 theorems/identities + 1 mathematical object (matrix, locus, conic, function family).
  - *Organic Chem:* 1 starting molecular scaffold + 2–3 reaction steps/reagents.
  - *Inorganic Chem:* 2–3 curated fact chunks retrieved from the NCERT / J.D. Lee knowledge base.
- **De-Skinned PYQ Blueprints (Difficulty Anchor):** Real JEE Advanced PYQs are preprocessed once to strip away all surface stories and store only their abstract reasoning pattern. One blueprint is sampled alongside the atomic concepts to calibrate cognitive depth without anchoring to an existing PYQ setup.
- **Misconception-Driven Distractors:** Incorrect options must correspond to specific, calculable student errors (e.g., dropping a factor of 2, ignoring pseudo-force, wrong stereochemical inversion, sign errors).

### Stage 2: Subject-Routed Construction & Verification
A single orchestrator routes each job to the appropriate isolated worker pool based on `subject`:

- **Route A — `sympyWorker` (Physics, Mathematics, Physical Chemistry):**
  - **Code-First Modeling:** Before writing prose, the generator writes a self-contained Python/SymPy script that models the system, checks boundary conditions, and verifies a unique, clean, closed-form (or exact numerical) answer.
  - **Parameter Tuning & Constant Declaration:** Constants are tuned so intermediate steps and final answers are clean and JEE-authentic. All numerical physical constants (e.g., $g = 9.8\text{ m/s}^2$ vs $10\text{ m/s}^2$, $R = 8.314$, $\pi = 3.14$) must be explicitly declared in the problem statement, and the script must output a `[min, max]` `numerical_tolerance` window for numerical-value questions.
  - **Distractor Equivalence & Sanity Verification:** The script must programmatically verify that `simplify(option_i - correct_answer) != 0` for every distractor (preventing accidental double-corrects like $\frac{1}{\sqrt{2}}$ vs $\frac{\sqrt{2}}{2}$) and assert physical/mathematical validity (e.g., no negative masses or probabilities greater than 1).
  - **Prose Wrapping:** Only after the sandbox exits cleanly does the LLM wrap the model into a JEE Advanced problem statement, options, and step-by-step derivation.
- **Route B — `rdkitWorker` (Organic Chemistry):**
  - **Cheminformatics Validation:** The generator outputs SMILES strings and reaction steps. A Python/RDKit sandbox validates valency (`SanitizeMol`), executes transformations (`ReactionFromSmarts`), and programmatically assigns exact R/S stereocenters (`AssignCIPLabels` with `maxRecursiveIterations` strictly capped to prevent hangs on symmetrical molecules).
- **Route C — `ragFactWorker` (Inorganic Chemistry):**
  - **Fact-Grounded Synthesis:** Skips the Python sandbox. Generates Multiple-Correct or Match-the-List questions strictly grounded in the retrieved NCERT / J.D. Lee chunks, with a Fact-Check Judge ensuring zero hallucinated exceptions.

### Stage 3: Programmatic Diagram Synthesis (When Applicable)
- **Visual Generation:**
  - *Physics / Math / Physical Chem:* TikZ or clean SVG (circuits, optics, pulleys, 2D/3D plots).
  - *Organic / Inorganic Chem:* RDKit 2D SVG (`MolDraw2DSVG`) for molecular structures and reaction schemes, or clean SVG for VSEPR/coordination geometries.
- **VLM Consistency Gate:** The rendered image is passed to a Vision-Language Model alongside the problem statement to verify that labels, angles, circuit elements, and stereocenters match the text without overlap or hallucination.

### Stage 4: Adversarial Validation & Cost-Bounded Refinement Loop
Every draft passes through a multi-gate verification suite:
1. **Assumption-First Dual Solvers + Symbolic Tie-Breaker:** Two independent Google Gemini model configurations (e.g., distinct Gemini model tiers/families such as Pro and Flash with independent solver prompts, authenticated via the single `GEMINI_API_KEY`) solve the question blind, each with access to a Python REPL sandbox.
   - **Anti-"Wrong Physics" Rule:** Both solvers must explicitly list all physical assumptions, boundary conditions, and conservation laws used *before* writing code, preventing silent agreement on flawed physical setups.
   - Both solvers agree with Stage 2 output → **Pass**.
   - Solver A + Stage 2 agree while Solver B gets tricked → **Pass (Flagged as High-Difficulty / Rank-Decider)** after an ambiguity check.
   - Both solvers disagree with Stage 2, or the problem is underspecified → **Route to Repair Loop**.
2. **Cost-Bounded Verifier-Guided Refinement Loop (Max 3 Iterations):** Exact SymPy/RDKit tracebacks, VLM visual critiques, or solver discrepancies are fed back to the generator to repair sign errors, unstated assumptions, or ambiguous wording.
   - Each question job carries a **hard per-question token/cost budget**; if the budget is exhausted or the draft still fails after 3 cycles, it is immediately halted and routed to `validation_disagreements`.
3. **Structural Validation:** Enforces balanced LaTeX, valid JSON schema, explicit physical constants, complete options/`numerical_tolerance`, and clean SVG/diagram assets.
4. **Semantic Duplicate & PYQ Similarity Ceiling:** Vector embeddings (`gemini-embedding-001` via `@google/genai` with `outputDimensionality: 1536`, authenticated via `GEMINI_API_KEY`) are checked against:
   - Published questions (blocks internal duplicates).
   - `pyq_archive` embeddings: any draft with `cosine_similarity > 0.78` against a real PYQ is auto-rejected.
5. **JEE Advanced Quality & Syllabus Gate:** An LLM judge scores the question (1–10) on multi-concept depth, distractor quality, and JEE Advanced rigor, and **explicitly rejects any solution requiring out-of-syllabus or undergraduate-only theorems** (e.g., elliptic integrals, PDEs).
6. **Solution Consistency:** Confirms the written derivation logically reaches the marked correct answer without skipping steps or contradicting Stage 2 output.

### Stage 5: Auto-Publishing & Circuit-Breaker Orchestration
- Questions passing all gates transition automatically to `published`.
- A scheduled cron daemon enqueues generation jobs to maintain target inventory across all subjects and chapters.
- **Batch Circuit Breaker:** If a `generation_batch` exceeds its failure-rate or cost threshold (e.g., more than 50% of jobs failing or hitting the per-question cost cap), the orchestrator halts the batch automatically to prevent runaway API spend.

---

## 3. The Student Experience (Frontend)
- **Onboarding & Auth:** Email/password or OAuth leading to the student dashboard.
- **Dashboard:**
  - Displays XP, global rank, total solved, and accuracy percentage (served from database materialized views via the BFF API).
  - Searchable, filterable (by subject, chapter, difficulty, question type) grid of published questions.
- **Solving Interface:**
  - Client-side LaTeX rendering (KaTeX/MathJax) and crisp SVG/RDKit diagram display.
  - Supports JEE Advanced formats: Single-Choice, Multiple-Correct (with partial marking), Numerical-Value (graded against `numerical_tolerance`), Match-the-List, and Paragraph/Stem.
  - Immediate submission feedback + "Show Solution" toggle with step-by-step reasoning and distractor breakdowns.
- **Crowd Safety Net (Flagging):**
  - Students can flag typos, diagram mismatches, or wrong answers.
  - Questions hitting the flag threshold (e.g., 2 flags) auto-quarantine immediately, hiding them from all users until resolved.

---

## 4. Data Models & Core State Machine

### A. Question (`questions`)
- **Core:** `id`, `statement`, `options` (JSONB), `correct_answer` (JSONB), `numerical_tolerance` (JSONB: `{ min, max }`), `question_type` (`single_choice`, `multi_correct`, `numerical`, `match_list`, `paragraph`), `solution`, `solution_steps`.
- **Visuals:** `diagram_source` (TikZ/SVG/SMILES), `diagram_url`, `vlm_verified` (boolean).
- **Ideation & Verification Provenance:** `verification_route` (`sympy`, `rdkit`, `rag`), `atomic_concepts` (text[]), `apparatus_or_object` (text), `blueprint_id` (uuid), `verification_script` (Python/SymPy/RDKit code or RAG chunk IDs), `verification_output`, `distractors_verified` (boolean).
- **Taxonomy:** `subject`, `sub_branch` (`physics`, `math`, `physical_chem`, `organic_chem`, `inorganic_chem`), `chapter`, `topic`, `difficulty`, `estimated_solve_time`.
- **State Machine (`status`):** `draft` → `repairing` → `auto_validated` → `published` ↔ `quarantined` → `fixed` / `retired`.
- **Validation Metadata:** `solver_a_model`, `solver_b_model`, `solver_agreement_type` (`unanimous`, `symbolic_tiebreak`), `repair_attempts`, `total_tokens_used`, `estimated_cost_usd`, `quality_score`, `syllabus_verified` (boolean), `duplicate_similarity_score`, `pyq_similarity_score`.
- **Vector Data:** `embedding` (pgvector).

### B. Ideation & Grounding Banks
- **`atomic_concepts`:** `id`, `sub_branch`, `chapter`, `concept_name`, `syllabus_year` (locked to current official JEE Advanced syllabus).
- **`pyq_blueprints`:** `id`, `subject`, `chapter`, `abstract_pattern`, `usage_count`.
- **`pyq_archive`:** `id`, `subject`, `year`, `embedding` (pgvector, used strictly for the `0.78` PYQ similarity ceiling).
- **`inorganic_knowledge_base`:** `id`, `chapter`, `source` (`NCERT`, `JD_Lee`), `fact_text`, `embedding`.

### C. Student Answer (`student_answers`)
- `user_id`, `question_id`, `selected_answer`, `is_correct`, `marks_awarded`, `time_spent_seconds`, `mode` (`practice`, `test_session`).

### D. Question Flag (`question_flags`)
- `question_id`, `user_id`, `reason` (`wrong_answer`, `diagram_error`, `typo`, `ambiguous`), `details`, `status` (`open` → `investigating` → `confirmed` | `dismissed` | `resolved`), `resolution_action`.

### E. Ancillary Models
- `user_stats` (materialized view for XP, accuracy, leaderboard).
- `generation_batches` (cron telemetry: `enqueued`, `generated`, `repaired`, `published`, `failed`, `total_cost_usd`, `circuit_breaker_tripped`).
- `validation_disagreements` (failed drafts after 3 repair loops or budget exhaustion + full tracebacks and solver logs).

---

## 5. Architecture & Engineering Standards (v2 Guardrails for Agents)

When writing or refactoring code in this repository, **strictly follow these architectural rules** (all LLM, VLM, Judge, and Embedding calls must route exclusively through `@google/genai` using a single `GEMINI_API_KEY`):

1. **No Raw PYQs in Generation Prompts:** Never pass raw PYQ problem statements to the generator LLM. Use only syllabus-locked Atomic Concept Composition and de-skinned blueprints from `pyq_blueprints`, and enforce the `0.78` cosine similarity ceiling against `pyq_archive`.
2. **No Regex Math Parsing:** Never parse LaTeX with regex or `mathjs`. All mathematical/chemical code verification must run in isolated Python/SymPy or Python/RDKit sandboxes. Unparseable or failing scripts are hard failures, never silent skips.
3. **Hardened Sandbox Execution Only:** Never execute LLM-generated Python directly on the host machine. Run `sympyWorker` and `rdkitWorker` inside ephemeral, network-isolated containers (Docker/gVisor or E2B) with strict memory caps, zero outbound network access, hard 10-second execution timeouts, and capped recursion limits (`maxRecursiveIterations` for RDKit).
4. **Verify Distractors & Constants in Code:** `sympyWorker` must assert that no distractor is algebraically equivalent to the correct answer (`simplify(opt - ans) != 0`), assert physical/mathematical validity, and output explicit `numerical_tolerance` bounds alongside declared physical constants.
5. **Cost Caps & Batch Circuit Breakers:** Every question job must enforce a hard token/cost budget across its 3-iteration repair loop, and `generation_batches` must trip a circuit breaker if batch failure rates or spend cross configured thresholds.
6. **Async Queue-Driven Workers:** Never run generation, verification, or embedding in synchronous `for` loops. Use a message queue (BullMQ / SQS) with separate worker pools, exponential backoff for LLM rate limits, and idempotent job handlers.
7. **Strict Backend-for-Frontend (BFF) Boundary:** The frontend must never query Supabase/Postgres tables directly using an anon key. All reads, writes, pagination, and stats must go through a dedicated REST or GraphQL API layer.
8. **Enforced State Machine:** Question status transitions must be enforced at the database level (triggers/constraints) or via a workflow engine (e.g., Temporal). A question cannot enter `published` without logged proof of passing its subject-routed verifier, Dual-Solver (with explicit assumptions), PYQ-similarity, syllabus check, and (if applicable) VLM gates.
9. **Frontend Data Fetching:** Do not use raw `useEffect` chains for data fetching or client-side stats aggregation. Use React Query (TanStack Query) or SWR for caching, deduplication, and optimistic UI updates.
10. **Automated Testing Required:** No ad-hoc scripts in `src/tests/`. All new pipeline modules require Jest/Vitest suites, including property-based tests for the atomic concept sampler and mocked unit/integration tests for the repair loop, cost circuit breaker, and solver gates.