-- Phase 1, Task 1.4: Student Interactions, User Profiles & Flagging Tables

CREATE TABLE public.app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE NOT NULL,
  password_hash text,
  oauth_provider text,
  oauth_subject text,
  display_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_app_users_oauth_identity
  ON public.app_users (oauth_provider, oauth_subject)
  WHERE oauth_provider IS NOT NULL AND oauth_subject IS NOT NULL;

CREATE TABLE public.student_answers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  selected_answer jsonb NOT NULL,
  is_correct boolean NOT NULL,
  marks_awarded numeric(6,2) NOT NULL,
  time_spent_seconds integer NOT NULL CHECK (time_spent_seconds >= 0),
  mode public.answer_mode NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_student_answers_user_created
  ON public.student_answers (user_id, created_at DESC);
CREATE INDEX idx_student_answers_question_id
  ON public.student_answers (question_id);

CREATE TABLE public.question_flags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id uuid NOT NULL REFERENCES public.questions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.app_users(id) ON DELETE CASCADE,
  reason public.flag_reason NOT NULL,
  details text,
  status public.flag_status NOT NULL DEFAULT 'open',
  resolution_action text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX uq_active_flag_per_user
  ON public.question_flags (question_id, user_id)
  WHERE status IN ('open', 'investigating');

CREATE INDEX idx_question_flags_question_status
  ON public.question_flags (question_id, status);
