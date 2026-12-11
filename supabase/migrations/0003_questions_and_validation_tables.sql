-- Phase 1, Task 1.3: Questions, Batches & Validation Tables

CREATE TABLE public.generation_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status public.batch_status NOT NULL DEFAULT 'running',
  enqueued integer NOT NULL DEFAULT 0 CHECK (enqueued >= 0),
  generated integer NOT NULL DEFAULT 0 CHECK (generated >= 0),
  repaired integer NOT NULL DEFAULT 0 CHECK (repaired >= 0),
  published integer NOT NULL DEFAULT 0 CHECK (published >= 0),
  failed integer NOT NULL DEFAULT 0 CHECK (failed >= 0),
  total_cost_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (total_cost_usd >= 0),
  max_cost_usd numeric(10,6) NOT NULL DEFAULT 10.000000 CHECK (max_cost_usd >= 0),
  max_failure_rate numeric(4,3) NOT NULL DEFAULT 0.500 CHECK (max_failure_rate >= 0 AND max_failure_rate <= 1),
  circuit_breaker_tripped boolean NOT NULL DEFAULT false,
  tripped_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX idx_generation_batches_status_created
  ON public.generation_batches (status, created_at DESC);

CREATE TABLE public.questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id uuid REFERENCES public.generation_batches(id) ON DELETE SET NULL,
  statement text NOT NULL,
  options jsonb,
  correct_answer jsonb,
  numerical_tolerance jsonb,
  question_type public.question_type NOT NULL,
  solution text,
  solution_steps jsonb,
  diagram_source text,
  diagram_url text,
  vlm_verified boolean NOT NULL DEFAULT false,
  verification_route public.verification_route NOT NULL,
  atomic_concepts text[] NOT NULL DEFAULT '{}'::text[],
  apparatus_or_object text,
  blueprint_id uuid REFERENCES public.pyq_blueprints(id) ON DELETE SET NULL,
  verification_script text,
  verification_output jsonb,
  distractors_verified boolean NOT NULL DEFAULT false,
  subject text NOT NULL,
  sub_branch public.sub_branch NOT NULL,
  chapter text NOT NULL,
  topic text,
  difficulty text,
  estimated_solve_time integer CHECK (estimated_solve_time IS NULL OR estimated_solve_time >= 0),
  status public.question_status NOT NULL DEFAULT 'draft',
  solver_a_model text,
  solver_b_model text,
  solver_agreement_type public.solver_agreement_type,
  repair_attempts integer NOT NULL DEFAULT 0 CHECK (repair_attempts BETWEEN 0 AND 3),
  total_tokens_used integer NOT NULL DEFAULT 0 CHECK (total_tokens_used >= 0),
  estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  quality_score numeric(3,1) CHECK (quality_score IS NULL OR quality_score BETWEEN 1 AND 10),
  syllabus_verified boolean NOT NULL DEFAULT false,
  duplicate_similarity_score numeric(5,4) CHECK (
    duplicate_similarity_score IS NULL OR duplicate_similarity_score BETWEEN -1 AND 1
  ),
  pyq_similarity_score numeric(5,4) CHECK (
    pyq_similarity_score IS NULL OR pyq_similarity_score BETWEEN -1 AND 1
  ),
  embedding public.vector(1536),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_questions_status ON public.questions (status);
CREATE INDEX idx_questions_batch_id ON public.questions (batch_id);
CREATE INDEX idx_questions_taxonomy
  ON public.questions (status, subject, sub_branch, chapter, difficulty, question_type);

CREATE TABLE public.validation_gate_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  gate_name text NOT NULL,
  passed boolean NOT NULL,
  solver_a_assumptions text[],
  solver_b_assumptions text[],
  details jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_validation_gate_logs_question_gate
  ON public.validation_gate_logs (question_id, gate_name, passed);

CREATE TABLE public.question_status_transitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  from_status public.question_status,
  to_status public.question_status NOT NULL,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_question_status_transitions_question_created
  ON public.question_status_transitions (question_id, created_at);

CREATE TABLE public.validation_disagreements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  batch_id uuid REFERENCES public.generation_batches(id) ON DELETE SET NULL,
  failure_stage text NOT NULL,
  repair_attempts integer NOT NULL DEFAULT 0 CHECK (repair_attempts BETWEEN 0 AND 3),
  total_tokens_used integer NOT NULL DEFAULT 0 CHECK (total_tokens_used >= 0),
  estimated_cost_usd numeric(10,6) NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
  traceback text,
  solver_logs jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_validation_disagreements_question_id
  ON public.validation_disagreements (question_id);
CREATE INDEX idx_validation_disagreements_batch_id
  ON public.validation_disagreements (batch_id);
