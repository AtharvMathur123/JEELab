-- Migration 0013: Timed JEE Advanced CBT Mock Test Layer
-- Creates public.mock_tests, public.mock_test_questions, public.mock_test_attempts,
-- and strict jeelab_bff RLS policies isolating student attempt access.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public'
      AND t.typname = 'mock_test_attempt_status'
  ) THEN
    CREATE TYPE public.mock_test_attempt_status AS ENUM (
      'in_progress',
      'submitted',
      'expired'
    );
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.mock_tests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  description text,
  duration_minutes integer NOT NULL CHECK (duration_minutes > 0),
  total_marks numeric(7,2) NOT NULL DEFAULT 0 CHECK (total_marks >= 0),
  is_published boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mock_tests_published_created
  ON public.mock_tests (is_published, created_at DESC);

CREATE TABLE IF NOT EXISTS public.mock_test_questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mock_test_id uuid NOT NULL REFERENCES public.mock_tests(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  section text NOT NULL CHECK (section IN ('Physics', 'Chemistry', 'Mathematics')),
  position integer NOT NULL CHECK (position > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mock_test_id, question_id),
  UNIQUE (mock_test_id, position)
);

CREATE INDEX IF NOT EXISTS idx_mock_test_questions_test_pos
  ON public.mock_test_questions (mock_test_id, position);

CREATE TABLE IF NOT EXISTS public.mock_test_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mock_test_id uuid NOT NULL REFERENCES public.mock_tests(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  started_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  submitted_at timestamptz,
  responses jsonb NOT NULL DEFAULT '{}'::jsonb,
  marked_for_review jsonb NOT NULL DEFAULT '{}'::jsonb,
  visited jsonb NOT NULL DEFAULT '{}'::jsonb,
  status public.mock_test_attempt_status NOT NULL DEFAULT 'in_progress',
  total_score numeric(8,2),
  max_score numeric(8,2),
  score_breakdown jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > started_at)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_mock_test_attempt_per_user
  ON public.mock_test_attempts (user_id, mock_test_id)
  WHERE status = 'in_progress';

CREATE INDEX IF NOT EXISTS idx_mock_test_attempts_user_test
  ON public.mock_test_attempts (user_id, mock_test_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_mock_test_attempts_status_expires
  ON public.mock_test_attempts (status, expires_at);

-- Enable Row Level Security and enforce Section 5 Rule 7 (zero anon/authenticated direct access)
ALTER TABLE public.mock_tests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mock_test_questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mock_test_attempts ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.mock_tests,
  public.mock_test_questions,
  public.mock_test_attempts
FROM PUBLIC, anon, authenticated;

-- service_role: full server administration & integration access
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.mock_tests,
  public.mock_test_questions,
  public.mock_test_attempts
TO service_role;

DROP POLICY IF EXISTS service_role_all_mock_tests ON public.mock_tests;
CREATE POLICY service_role_all_mock_tests
  ON public.mock_tests FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS service_role_all_mock_test_questions ON public.mock_test_questions;
CREATE POLICY service_role_all_mock_test_questions
  ON public.mock_test_questions FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS service_role_all_mock_test_attempts ON public.mock_test_attempts;
CREATE POLICY service_role_all_mock_test_attempts
  ON public.mock_test_attempts FOR ALL TO service_role USING (true) WITH CHECK (true);

-- jeelab_bff: least-privilege BFF access with strict per-student attempt isolation
GRANT SELECT ON TABLE
  public.mock_tests,
  public.mock_test_questions
TO jeelab_bff;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.mock_test_attempts
TO jeelab_bff;

DROP POLICY IF EXISTS bff_select_published_mock_tests ON public.mock_tests;
CREATE POLICY bff_select_published_mock_tests
  ON public.mock_tests FOR SELECT TO jeelab_bff
  USING (is_published = true);

DROP POLICY IF EXISTS bff_select_mock_test_questions ON public.mock_test_questions;
CREATE POLICY bff_select_mock_test_questions
  ON public.mock_test_questions FOR SELECT TO jeelab_bff
  USING (
    EXISTS (
      SELECT 1
      FROM public.mock_tests mt
      WHERE mt.id = mock_test_id
        AND mt.is_published = true
    )
  );

DROP POLICY IF EXISTS bff_select_own_mock_test_attempts ON public.mock_test_attempts;
CREATE POLICY bff_select_own_mock_test_attempts
  ON public.mock_test_attempts FOR SELECT TO jeelab_bff
  USING (
    user_id = NULLIF(current_setting('jeelab.current_user_id', true), '')::uuid
  );

DROP POLICY IF EXISTS bff_insert_own_mock_test_attempts ON public.mock_test_attempts;
CREATE POLICY bff_insert_own_mock_test_attempts
  ON public.mock_test_attempts FOR INSERT TO jeelab_bff
  WITH CHECK (
    user_id = NULLIF(current_setting('jeelab.current_user_id', true), '')::uuid
  );

DROP POLICY IF EXISTS bff_update_own_mock_test_attempts ON public.mock_test_attempts;
CREATE POLICY bff_update_own_mock_test_attempts
  ON public.mock_test_attempts FOR UPDATE TO jeelab_bff
  USING (
    user_id = NULLIF(current_setting('jeelab.current_user_id', true), '')::uuid
  )
  WITH CHECK (
    user_id = NULLIF(current_setting('jeelab.current_user_id', true), '')::uuid
  );
