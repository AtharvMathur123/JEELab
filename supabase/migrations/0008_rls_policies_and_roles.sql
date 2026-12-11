-- Phase 1, Task 1.8: Strict RLS Policies, BFF/Worker Roles & Revoked Client Access (Section 5 Rule 7)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jeelab_bff') THEN
    CREATE ROLE jeelab_bff NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'jeelab_worker') THEN
    CREATE ROLE jeelab_worker NOLOGIN NOINHERIT;
  END IF;
END
$$;

GRANT jeelab_bff TO postgres;
GRANT jeelab_worker TO postgres;

-- Enable Row Level Security on every application table
ALTER TABLE public.atomic_concepts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pyq_blueprints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pyq_archive ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inorganic_knowledge_base ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.generation_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.questions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.validation_gate_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_status_transitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.validation_disagreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_flags ENABLE ROW LEVEL SECURITY;

-- Enforce Rule 7: zero direct database access from anon or authenticated client roles
REVOKE ALL ON TABLE
  public.atomic_concepts,
  public.pyq_blueprints,
  public.pyq_archive,
  public.inorganic_knowledge_base,
  public.generation_batches,
  public.questions,
  public.validation_gate_logs,
  public.question_status_transitions,
  public.validation_disagreements,
  public.app_users,
  public.student_answers,
  public.question_flags
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON TABLE public.user_stats
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public
FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.match_similar_questions(public.vector, integer)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.max_pyq_similarity(public.vector)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.match_inorganic_facts(text, public.vector, integer)
FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.refresh_user_stats()
FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated;

-- Schema access for server roles
GRANT USAGE ON SCHEMA public TO service_role, jeelab_bff, jeelab_worker;

-- ---------------------------------------------------------------------------
-- 1. service_role: full server administration & integration access
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  public.atomic_concepts,
  public.pyq_blueprints,
  public.pyq_archive,
  public.inorganic_knowledge_base,
  public.generation_batches,
  public.questions,
  public.validation_gate_logs,
  public.question_status_transitions,
  public.validation_disagreements,
  public.app_users,
  public.student_answers,
  public.question_flags
TO service_role;

GRANT SELECT ON TABLE public.user_stats TO service_role;

GRANT EXECUTE ON FUNCTION public.match_similar_questions(public.vector, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.max_pyq_similarity(public.vector) TO service_role;
GRANT EXECUTE ON FUNCTION public.match_inorganic_facts(text, public.vector, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.refresh_user_stats() TO service_role;

CREATE POLICY service_role_all_atomic_concepts
  ON public.atomic_concepts FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_pyq_blueprints
  ON public.pyq_blueprints FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_pyq_archive
  ON public.pyq_archive FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_inorganic_kb
  ON public.inorganic_knowledge_base FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_generation_batches
  ON public.generation_batches FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_questions
  ON public.questions FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_validation_gate_logs
  ON public.validation_gate_logs FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_question_status_transitions
  ON public.question_status_transitions FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_validation_disagreements
  ON public.validation_disagreements FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_app_users
  ON public.app_users FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_student_answers
  ON public.student_answers FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY service_role_all_question_flags
  ON public.question_flags FOR ALL TO service_role USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- 2. jeelab_bff: least-privilege Fastify BFF access (student UX & auto-quarantine)
-- ---------------------------------------------------------------------------
-- Run auto_quarantine_flagged_question() with owner privileges so BFF never needs direct UPDATE on questions
ALTER FUNCTION public.auto_quarantine_flagged_question() SECURITY DEFINER;

GRANT SELECT, INSERT, UPDATE ON TABLE public.app_users TO jeelab_bff;
GRANT SELECT ON TABLE public.questions TO jeelab_bff;
GRANT SELECT, INSERT ON TABLE public.student_answers TO jeelab_bff;
GRANT SELECT, INSERT, UPDATE ON TABLE public.question_flags TO jeelab_bff;
GRANT SELECT ON TABLE public.user_stats TO jeelab_bff;
GRANT EXECUTE ON FUNCTION public.refresh_user_stats() TO jeelab_bff;

CREATE POLICY bff_all_app_users
  ON public.app_users FOR ALL TO jeelab_bff USING (true) WITH CHECK (true);

CREATE POLICY bff_select_published_questions
  ON public.questions FOR SELECT TO jeelab_bff
  USING (status = 'published');

CREATE POLICY bff_select_student_answers
  ON public.student_answers FOR SELECT TO jeelab_bff USING (true);
CREATE POLICY bff_insert_student_answers
  ON public.student_answers FOR INSERT TO jeelab_bff WITH CHECK (true);

CREATE POLICY bff_select_question_flags
  ON public.question_flags FOR SELECT TO jeelab_bff USING (true);
CREATE POLICY bff_insert_question_flags
  ON public.question_flags FOR INSERT TO jeelab_bff WITH CHECK (true);
CREATE POLICY bff_update_question_flags
  ON public.question_flags FOR UPDATE TO jeelab_bff USING (true) WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- 3. jeelab_worker: least-privilege autonomous content factory worker access
-- ---------------------------------------------------------------------------
GRANT SELECT ON TABLE
  public.atomic_concepts,
  public.pyq_archive,
  public.inorganic_knowledge_base
TO jeelab_worker;

GRANT SELECT ON TABLE public.pyq_blueprints TO jeelab_worker;
GRANT UPDATE (usage_count) ON TABLE public.pyq_blueprints TO jeelab_worker;

GRANT SELECT, INSERT, UPDATE ON TABLE
  public.generation_batches,
  public.questions
TO jeelab_worker;

GRANT SELECT, INSERT ON TABLE
  public.validation_gate_logs,
  public.question_status_transitions,
  public.validation_disagreements
TO jeelab_worker;

GRANT EXECUTE ON FUNCTION public.match_similar_questions(public.vector, integer) TO jeelab_worker;
GRANT EXECUTE ON FUNCTION public.max_pyq_similarity(public.vector) TO jeelab_worker;
GRANT EXECUTE ON FUNCTION public.match_inorganic_facts(text, public.vector, integer) TO jeelab_worker;

CREATE POLICY worker_select_atomic_concepts
  ON public.atomic_concepts FOR SELECT TO jeelab_worker USING (true);

CREATE POLICY worker_select_pyq_blueprints
  ON public.pyq_blueprints FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_update_pyq_blueprints
  ON public.pyq_blueprints FOR UPDATE TO jeelab_worker USING (true) WITH CHECK (true);

CREATE POLICY worker_select_pyq_archive
  ON public.pyq_archive FOR SELECT TO jeelab_worker USING (true);

CREATE POLICY worker_select_inorganic_kb
  ON public.inorganic_knowledge_base FOR SELECT TO jeelab_worker USING (true);

CREATE POLICY worker_select_generation_batches
  ON public.generation_batches FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_insert_generation_batches
  ON public.generation_batches FOR INSERT TO jeelab_worker WITH CHECK (true);
CREATE POLICY worker_update_generation_batches
  ON public.generation_batches FOR UPDATE TO jeelab_worker USING (true) WITH CHECK (true);

CREATE POLICY worker_select_questions
  ON public.questions FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_insert_questions
  ON public.questions FOR INSERT TO jeelab_worker WITH CHECK (true);
CREATE POLICY worker_update_questions
  ON public.questions FOR UPDATE TO jeelab_worker USING (true) WITH CHECK (true);

CREATE POLICY worker_select_validation_gate_logs
  ON public.validation_gate_logs FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_insert_validation_gate_logs
  ON public.validation_gate_logs FOR INSERT TO jeelab_worker WITH CHECK (true);

CREATE POLICY worker_select_question_status_transitions
  ON public.question_status_transitions FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_insert_question_status_transitions
  ON public.question_status_transitions FOR INSERT TO jeelab_worker WITH CHECK (true);

CREATE POLICY worker_select_validation_disagreements
  ON public.validation_disagreements FOR SELECT TO jeelab_worker USING (true);
CREATE POLICY worker_insert_validation_disagreements
  ON public.validation_disagreements FOR INSERT TO jeelab_worker WITH CHECK (true);
